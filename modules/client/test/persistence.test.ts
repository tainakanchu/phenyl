/**
 * The persistence contract (ADR-0014): `toPersistedState` /
 * `restoreLocalState` (pure; durable vs per-process parts, validation,
 * never throwing) and `createPersistence` (throttled, serialized saves).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { update } from "sp2";
import {
  createClient,
  createInitialState,
  createInMemoryPersistenceAdapter,
  createLocalStore,
  createPersistence,
  PERSISTED_STATE_FORMAT,
  restoreLocalState,
  toPersistedState,
} from "../src";

const RUNS = Number(process.env.PHENYL_PROPERTY_RUNS ?? 200);
const SEED = process.env.PHENYL_PROPERTY_SEED
  ? Number(process.env.PHENYL_PROPERTY_SEED)
  : undefined;
const params = { numRuns: RUNS, ...(SEED !== undefined ? { seed: SEED } : {}) };

const opArb = fc.oneof(
  fc.integer({ min: -5, max: 5 }).map((k) => ({ $inc: { n: k } })),
  fc.string({ maxLength: 3 }).map((t) => ({ $push: { tags: t } })),
  fc.string({ maxLength: 3 }).map((t) => ({ $set: { label: t } }))
);

const infoArb = (id: string) =>
  fc
    .record({
      n: fc.integer({ min: -100, max: 100 }),
      versionId: fc.oneof(
        fc.string({ minLength: 1, maxLength: 8 }),
        fc.constant(null),
        fc.constant(undefined)
      ),
      commits: fc.array(opArb, { maxLength: 4 }),
      ids: fc.constantFrom("trusted", "legacy", "none"),
    })
    .map(({ n, versionId, commits, ids }) => {
      const origin = { id, n, tags: [] as string[] };
      const info: any = {
        origin,
        versionId,
        commits,
        head: commits.length > 0 ? update(origin, ...(commits as any[])) : null,
      };
      if (ids !== "none") {
        info.commitIds = commits.map(
          (_, i) => `${ids === "legacy" ? "legacy-" : ""}${id}-op${i}`
        );
      }
      return info;
    });

const localStateArb = fc
  .record({
    ids: fc.uniqueArray(fc.constantFrom("a", "b", "c", "d"), { maxLength: 4 }),
    other: fc.boolean(),
    requests: fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 }),
    isOnline: fc.boolean(),
    error: fc.boolean(),
    session: fc.constantFrom("none", "null", "set"),
  })
  .chain((shape) =>
    fc.tuple(...shape.ids.map((id) => infoArb(id))).map((infos) => {
      const memo: Record<string, any> = {};
      shape.ids.forEach((id, i) => {
        memo[id] = infos[i];
      });
      const state: any = {
        entities: { memo, ...(shape.other ? { other: {} } : {}) },
        unreachedCommits: shape.ids
          .filter((id) => memo[id].commits.length > 0)
          .map((id) => ({
            entityName: "memo",
            id,
            commitCount: memo[id].commits.length,
            ...(memo[id].commitIds ? { commitIds: memo[id].commitIds } : {}),
          })),
        network: { requests: shape.requests, isOnline: shape.isOnline },
      };
      if (shape.error) {
        state.error = {
          type: "NetworkFailed",
          at: "local",
          message: "lost",
          actionTag: "t1",
        };
      }
      if (shape.session === "null") state.session = null;
      if (shape.session === "set") {
        state.session = {
          id: "s1",
          entityName: "user",
          userId: "u1",
          expiredAt: "2030-01-01T00:00:00.000Z",
        };
      }
      return state;
    })
  );

/** The durable part of a state, as `restoreLocalState` must give it back. */
function durable(state: any, withSession: boolean) {
  const expected: any = {
    entities: state.entities,
    unreachedCommits: state.unreachedCommits,
    network: { requests: [], isOnline: true },
  };
  if (withSession && state.session !== undefined) {
    expected.session = state.session;
  }
  return expected;
}

/** Invariants every restored state satisfies. */
function expectWellFormed(state: any) {
  expect(state.network).toEqual({ requests: [], isOnline: true });
  expect(state).not.toHaveProperty("error");
  expect(Array.isArray(state.unreachedCommits)).toBe(true);
  for (const entityName of Object.keys(state.entities)) {
    for (const id of Object.keys(state.entities[entityName])) {
      const info = state.entities[entityName][id];
      expect(Array.isArray(info.commits)).toBe(true);
      // I1: head is recomputed.
      if (info.commits.length === 0) expect(info.head).toBeNull();
      else expect(info.head).toEqual(update(info.origin, ...info.commits));
      if (info.commitIds !== undefined) {
        expect(info.commitIds).toHaveLength(info.commits.length);
      }
    }
  }
}

describe("toPersistedState", () => {
  it("keeps the durable parts only, in a versioned envelope; the session only when asked", () => {
    const origin = { id: "m1", n: 0, tags: [] };
    const state: any = {
      entities: {
        memo: {
          m1: {
            origin,
            versionId: "v1",
            commits: [{ $inc: { n: 1 } }],
            commitIds: ["op1"],
            head: { id: "m1", n: 1, tags: [] },
          },
        },
      },
      unreachedCommits: [
        { entityName: "memo", id: "m1", commitCount: 1, commitIds: ["op1"] },
      ],
      network: { requests: ["tag-in-flight"], isOnline: false },
      error: {
        type: "NetworkFailed",
        at: "local",
        message: "x",
        actionTag: "t",
      },
      session: { id: "s1", entityName: "user", userId: "u1", expiredAt: "" },
    };
    const body = {
      entities: {
        memo: {
          m1: {
            origin,
            versionId: "v1",
            commits: [{ $inc: { n: 1 } }],
            commitIds: ["op1"],
          },
        },
      },
      unreachedCommits: state.unreachedCommits,
    };
    expect(toPersistedState(state, { session: false })).toEqual({
      format: PERSISTED_STATE_FORMAT,
      state: body,
    });
    expect(toPersistedState(state, { session: true })).toEqual({
      format: 1,
      state: { ...body, session: state.session },
    });
  });
});

describe("restoreLocalState", () => {
  it("no snapshot: the initial state, status empty", () => {
    for (const input of [null, undefined]) {
      expect(restoreLocalState(input)).toEqual({
        state: createInitialState(),
        report: {
          status: "empty",
          format: null,
          issues: [],
          commitsDropped: false,
        },
      });
    }
  });

  it("restore(toPersisted(s)) gives the durable parts of s and resets the per-process ones (also through JSON)", () => {
    fc.assert(
      fc.property(localStateArb, fc.boolean(), (state, withSession) => {
        const snapshot = toPersistedState(state, { session: withSession });
        for (const input of [snapshot, JSON.parse(JSON.stringify(snapshot))]) {
          const { state: restored, report } = restoreLocalState(input);
          expect(report).toEqual({
            status: "restored",
            format: 1,
            issues: [],
            commitsDropped: false,
          });
          expect(restored).toEqual(durable(state, withSession));
          expectWellFormed(restored);
        }
      }),
      params
    );
  });

  it("a whole LocalState without envelope (format 0, e.g. saved by redux-persist): the same, per-process parts reset", () => {
    fc.assert(
      fc.property(localStateArb, (state) => {
        const { state: restored, report } = restoreLocalState(
          JSON.parse(JSON.stringify(state))
        );
        expect(report).toEqual({
          status: "restored",
          format: 0,
          issues: [],
          commitsDropped: false,
        });
        expect(restored).toEqual(durable(state, true));
      }),
      params
    );
  });

  it("an entity followed without a versionId (JSON drops the undefined key) keeps its commits", async () => {
    const store = createLocalStore<any>();
    const client = createClient<any>({ transport: {} as any, store });
    await client.useEntities(["user"]);
    // e.g. setSession with a user before it kept the versionId
    await client.follow({
      entityName: "user",
      entity: { id: "u1", name: "a" },
      versionId: undefined as any,
    });
    await client.commit({
      entityName: "user",
      id: "u1",
      operation: { $set: { name: "b" } },
    });
    for (const input of [
      JSON.parse(JSON.stringify(store.getState())),
      JSON.parse(
        JSON.stringify(toPersistedState(store.getState(), { session: false }))
      ),
    ]) {
      const { state, report } = restoreLocalState<any>(input);
      expect(report.issues).toEqual([]);
      const info = state.entities.user.u1;
      expect(info.versionId).toBeUndefined();
      expect(info.commits).toEqual([{ $set: { name: "b" } }]);
      expect(info.head).toEqual({ id: "u1", name: "b" });
    }
  });

  it("restore({ session: false }) drops a saved session", () => {
    const state: any = {
      ...createInitialState(),
      session: { id: "s1", entityName: "user", userId: "u", expiredAt: "" },
    };
    const snapshot = toPersistedState(state, { session: true });
    expect(restoreLocalState(snapshot, { session: false }).state).toEqual(
      createInitialState()
    );
  });

  it("head is recomputed, not trusted", () => {
    const snapshot = {
      format: 1,
      state: {
        entities: {
          memo: {
            m1: {
              origin: { id: "m1", n: 0 },
              versionId: "v1",
              commits: [{ $inc: { n: 2 } }],
              head: { id: "m1", n: 999 },
            },
            m2: {
              origin: { id: "m2", n: 0 },
              versionId: "v1",
              commits: [],
              head: { id: "m2", n: 5 },
            },
          },
        },
        unreachedCommits: [],
      },
    };
    const { state } = restoreLocalState<any>(snapshot);
    expect(state.entities.memo.m1.head).toEqual({ id: "m1", n: 2 });
    expect(state.entities.memo.m2.head).toBeNull();
  });

  it("commits are kept exactly as saved (never rewritten: the server compares a resend with what it recorded)", () => {
    const op = { $set: { b: 1, a: 2 } };
    const snapshot = JSON.parse(
      JSON.stringify(
        toPersistedState(
          {
            ...createInitialState(),
            entities: {
              memo: {
                m1: {
                  origin: { id: "m1" },
                  versionId: "v1",
                  commits: [op],
                  commitIds: ["op1"],
                  head: { id: "m1", b: 1, a: 2 },
                },
              },
            },
          } as any,
          { session: false }
        )
      )
    );
    const { state } = restoreLocalState<any>(snapshot);
    expect(JSON.stringify(state.entities.memo.m1.commits)).toBe(
      JSON.stringify([op])
    );
    expect(state.entities.memo.m1.commitIds).toEqual(["op1"]);
  });

  it("misaligned, duplicate or non-string commitIds are dropped (legacy ids are assigned later), the commits are kept", () => {
    for (const commitIds of [
      ["op1"],
      ["op1", "op1"],
      ["op1", 2],
      "op1",
      [""],
    ]) {
      const commits =
        Array.isArray(commitIds) && commitIds.length === 1
          ? [{ $inc: { n: 1 } }]
          : [{ $inc: { n: 1 } }, { $inc: { n: 2 } }];
      const { state, report } = restoreLocalState<any>({
        format: 1,
        state: {
          entities: {
            memo: {
              m1: {
                origin: { id: "m1", n: 0 },
                versionId: "v",
                commits,
                commitIds,
              },
            },
          },
          unreachedCommits: [],
        },
      });
      if (
        Array.isArray(commitIds) &&
        commitIds.length === 1 &&
        commitIds[0] === "op1"
      ) {
        expect(report.status).toBe("restored");
        continue;
      }
      expect(report.status).toBe("repaired");
      expect(report.issues.map((i) => i.path)).toEqual([
        "state.entities.memo.m1.commitIds",
      ]);
      expect(state.entities.memo.m1).not.toHaveProperty("commitIds");
      expect(state.entities.memo.m1.commits).toEqual(commits);
    }
  });

  it("drops what it cannot use, reports it with the dropped value, keeps the rest", () => {
    const good = { origin: { id: "ok", n: 1 }, versionId: "v", commits: [] };
    const bad = {
      noOrigin: { versionId: "v", commits: [] },
      wrongId: { origin: { id: "other" }, versionId: "v", commits: [] },
      badVersion: { origin: { id: "badVersion" }, versionId: 3, commits: [] },
      badCommits: { origin: { id: "badCommits" }, versionId: "v", commits: 1 },
    };
    // A commit that cannot be applied drops itself and the following ones,
    // not the entity (the appliable prefix is kept).
    const unapplicable = {
      origin: { id: "unapplicable", n: 1 },
      versionId: "v",
      commits: [{ $push: { n: 1 } }],
    };
    const notOperation = {
      origin: { id: "notOperation" },
      versionId: "v",
      commits: [1],
    };
    const { state, report } = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: { ok: good, ...bad, unapplicable, notOperation },
          broken: 42,
        },
        unreachedCommits: [
          { entityName: "memo", id: "ok", commitCount: 0 },
          { entityName: "memo", id: "ok", commitCount: -1 },
          "x",
        ],
        session: { userId: "no id" },
      },
    });
    expect(report.status).toBe("repaired");
    expect(state.entities).toEqual({
      memo: {
        ok: { ...good, head: null },
        unapplicable: { ...unapplicable, commits: [], head: null },
        notOperation: { ...notOperation, commits: [], head: null },
      },
    });
    expect(state.unreachedCommits).toEqual([
      { entityName: "memo", id: "ok", commitCount: 0 },
    ]);
    expect(state).not.toHaveProperty("session");
    const dropped = Object.fromEntries(
      report.issues.map((i) => [i.path, i.dropped])
    );
    for (const [id, value] of Object.entries(bad)) {
      expect(dropped[`state.entities.memo.${id}`]).toEqual(value);
    }
    expect(dropped["state.entities.memo.unapplicable.commits"]).toEqual({
      commits: unapplicable.commits,
    });
    expect(dropped["state.entities.memo.notOperation.commits"]).toEqual({
      commits: [1],
    });
    expect(dropped["state.entities.broken"]).toBe(42);
    expect(dropped["state.unreachedCommits.1"]).toEqual({
      entityName: "memo",
      id: "ok",
      commitCount: -1,
    });
    expect(dropped["state.unreachedCommits.2"]).toBe("x");
    expect(dropped["state.session"]).toEqual({ userId: "no id" });
  });

  it("a commit that cannot be applied (e.g. a RegExp lost by JSON): the entity keeps the appliable prefix, the tail is reported with its ids", () => {
    const A = { $inc: { n: 1 } };
    const lost = { $pull: { tags: { $regex: {} } } }; // a RegExp after JSON
    const B = { $inc: { n: 10 } };
    const { state, report } = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: {
            m: {
              origin: { id: "m", n: 0, tags: ["a"] },
              versionId: "v",
              commits: [A, lost, B],
              commitIds: ["i0", "i1", "i2"],
            },
          },
        },
        unreachedCommits: [],
      },
    });
    expect(report.status).toBe("repaired");
    expect(report.commitsDropped).toBe(true);
    expect(state.entities.memo.m).toEqual({
      origin: { id: "m", n: 0, tags: ["a"] },
      versionId: "v",
      commits: [A],
      commitIds: ["i0"],
      head: { id: "m", n: 1, tags: ["a"] },
    });
    expect(report.issues).toEqual([
      {
        path: "state.entities.memo.m.commits",
        problem: expect.stringContaining("commit 1"),
        dropped: { commits: [lost, B], commitIds: ["i1", "i2"] },
        commitsDropped: true,
      },
    ]);
  });

  it("a commit whose result cannot be compared (an own valueOf / toString) is not appliable; an origin like that drops the entity", async () => {
    // sp2 and fast-deep-equal call `valueOf` / `toString` of the objects
    // they compare: a head with `valueOf: false` made every later commit
    // throw (PHENYL_PROPERTY_SEED=-1325478554).
    const A = { $inc: { n: 1 } };
    const bad = { valueOf: false };
    const B = { $set: { label: "x" } };
    const { state, report } = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: {
            m: {
              origin: { id: "m", n: 0, tags: [] },
              versionId: "v",
              commits: [A, bad, B],
              commitIds: ["i0", "i1", "i2"],
            },
            t: {
              origin: { id: "t", n: 0, tags: [] },
              commits: [{ $set: { "deep.toString": 1 } }],
            },
            o: { origin: { id: "o", sub: { valueOf: 3 } }, commits: [] },
          },
        },
        unreachedCommits: [],
      },
    });
    expect(report.status).toBe("repaired");
    expect(state.entities.memo.m).toEqual({
      origin: { id: "m", n: 0, tags: [] },
      versionId: "v",
      commits: [A],
      commitIds: ["i0"],
      head: { id: "m", n: 1, tags: [] },
    });
    expect(state.entities.memo.t.commits).toEqual([]);
    expect(state.entities.memo.o).toBeUndefined();
    expect(report.issues.map((i) => i.path)).toEqual([
      "state.entities.memo.m.commits",
      "state.entities.memo.t.commits",
      "state.entities.memo.o",
    ]);
    const client = createClient<any>({
      transport: {} as any,
      store: createLocalStore<any>(state),
    });
    for (const id of ["m", "t"]) {
      await client.commit({
        entityName: "memo",
        id,
        operation: { $set: { x: 1 } },
      });
    }
  });

  it("the comparison probe keeps Dates, $currentDate commits and null-prototype origins", async () => {
    const nullProto = Object.create(null);
    nullProto.id = "c";
    nullProto.n = 1;
    const { state, report } = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: {
            a: {
              origin: { id: "a" },
              commits: [{ $currentDate: { at: true } }],
            },
            b: { origin: { id: "b", d: new Date(0) }, commits: [] },
            c: { origin: nullProto, commits: [{ $set: { x: 1 } }] },
          },
        },
        unreachedCommits: [],
      },
    });
    expect(report.issues).toEqual([]);
    expect(Object.keys(state.entities.memo)).toEqual(["a", "b", "c"]);
    expect(state.entities.memo.a.commits).toHaveLength(1);
    expect(state.entities.memo.a.head.at).toBeInstanceOf(Date);
    expect(state.entities.memo.c.commits).toHaveLength(1);
  });

  it("commitsDropped is false when no commit was dropped", () => {
    const { report } = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: { m: { origin: { id: "m" }, versionId: 1, commits: [] } },
        },
        unreachedCommits: ["x"],
      },
    });
    expect(report.status).toBe("repaired");
    expect(report.commitsDropped).toBe(false);
    expect(report.issues.every((i) => i.commitsDropped !== true)).toBe(true);
    const dropped = restoreLocalState<any>({
      format: 1,
      state: {
        entities: {
          memo: {
            m: { origin: 1, versionId: "v", commits: [{ $set: { a: 1 } }] },
          },
        },
        unreachedCommits: [],
      },
    }).report;
    expect(dropped.commitsDropped).toBe(true);
    expect(dropped.issues[0].commitsDropped).toBe(true);
  });

  it("rejects what is not a snapshot of a known format (initial state)", () => {
    for (const input of [
      42,
      "x",
      [],
      { format: 2, state: { entities: {} } },
      { format: "1", state: { entities: {} } },
      { format: 1, state: null },
      { format: 1, state: { entities: [] } },
      { entities: 3 },
      { something: "else" },
    ]) {
      const { state, report } = restoreLocalState(input);
      expect(report.status).toBe("rejected");
      expect(state).toEqual(createInitialState());
    }
  });

  it("unknown keys are ignored (forward compatible within a format)", () => {
    const { state, report } = restoreLocalState<any>({
      format: 1,
      savedAt: 123,
      state: {
        entities: {
          memo: {
            m1: {
              origin: { id: "m1" },
              versionId: "v",
              commits: [],
              future: 1,
            },
          },
        },
        unreachedCommits: [],
        later: { x: 1 },
      },
    });
    expect(report).toEqual({
      status: "restored",
      format: 1,
      issues: [],
      commitsDropped: false,
    });
    expect(state).toEqual({
      ...createInitialState(),
      entities: {
        memo: {
          m1: { origin: { id: "m1" }, versionId: "v", commits: [], head: null },
        },
      },
    });
  });

  it("own __proto__ / constructor keys (from JSON) stay plain data", () => {
    const input = JSON.parse(
      '{"format":1,"state":{"entities":{"__proto__":{"constructor":{"origin":{},"versionId":"v","commits":[]}}},"unreachedCommits":[]}}'
    );
    const { state } = restoreLocalState<any>(input);
    expect(
      Object.prototype.hasOwnProperty.call(state.entities, "__proto__")
    ).toBe(true);
    expect(({} as any).constructor).toBe(Object);
    expect(Object.getPrototypeOf(state.entities)).toBe(Object.prototype);
  });

  it("never throws on garbage, and is idempotent", () => {
    fc.assert(
      fc.property(fc.anything({ withNullPrototype: true }), (input) => {
        const first = restoreLocalState<any>(input);
        expectWellFormed(first.state);
        const again = restoreLocalState<any>(
          toPersistedState(first.state, { session: true })
        );
        expect(again.state).toEqual(first.state);
        expect(restoreLocalState<any>(first.state).state).toEqual(first.state);
      }),
      params
    );
  });

  it("never throws on a corrupted valid snapshot (one value replaced), is idempotent, and the state is usable", async () => {
    await fc.assert(
      fc.asyncProperty(corruptedSnapshotArb(), restoredAndUsable),
      {
        ...params,
        numRuns: Math.max(20, Math.floor(RUNS / 2)),
        // PHENYL_PROPERTY_SEED=-1325478554 (shrunk): a commit `{ valueOf: false }`.
        examples: [[VALUE_OF_COUNTEREXAMPLE]],
      }
    );
  });

  it("regression: PHENYL_PROPERTY_SEED=-1325478554 of the corrupted-snapshot property", async () => {
    await fc.assert(
      fc.asyncProperty(corruptedSnapshotArb(), restoredAndUsable),
      {
        seed: -1325478554,
        numRuns: 60,
      }
    );
  });
});

/** A valid snapshot with one value (at any path) replaced by anything. */
function corruptedSnapshotArb() {
  return localStateArb.chain((state) => {
    const snapshot = JSON.parse(
      JSON.stringify(toPersistedState(state, { session: true }))
    );
    const paths = pathsOf(snapshot);
    return fc
      .tuple(
        fc.constantFrom(...paths),
        fc.anything({ maxDepth: 2, withNullPrototype: true })
      )
      .map(([path, value]) => setAt(snapshot, path, value));
  });
}

/** Restores `input`: well formed, idempotent, and usable by a client. */
async function restoredAndUsable(input: unknown): Promise<void> {
  const first = restoreLocalState<any>(input);
  expectWellFormed(first.state);
  expect(
    restoreLocalState<any>(toPersistedState(first.state, { session: true }))
      .state
  ).toEqual(first.state);
  // Usable: a client over it can commit, push and resume.
  const failing = () => Promise.reject(networkError());
  const client = createClient<any>({
    transport: {
      push: failing,
      pull: failing,
      login: failing,
      logout: failing,
      delete: failing,
    } as any,
    store: createLocalStore<any>(first.state),
  });
  for (const entityName of Object.keys(first.state.entities)) {
    for (const id of Object.keys(first.state.entities[entityName])) {
      await client.commit({ entityName, id, operation: { $set: { x: 1 } } });
    }
  }
  await client.resume();
  await client.repush();
}

/** The counterexample of PHENYL_PROPERTY_SEED=-1325478554 (shrunk). */
const VALUE_OF_COUNTEREXAMPLE: unknown = {
  format: 1,
  state: {
    entities: {
      memo: {
        a: { origin: { id: "a", n: -3, tags: [] }, commits: [], commitIds: [] },
        b: {
          origin: { id: "b", n: -81, tags: [] },
          versionId: "V/:",
          commits: [
            { $set: { label: "#1U" } },
            { $inc: { n: -5 } },
            { valueOf: false },
          ],
        },
        c: { origin: { id: "c", n: 95, tags: [] }, commits: [] },
        d: {
          origin: { id: "d", n: -1, tags: [] },
          versionId: "PNzDQ",
          commits: [{ $push: { tags: "^" } }, { $set: { label: "" } }],
        },
      },
      other: {},
    },
    unreachedCommits: [
      { entityName: "memo", id: "b", commitCount: 3 },
      { entityName: "memo", id: "d", commitCount: 2 },
    ],
    session: {
      id: "s1",
      entityName: "user",
      userId: "u1",
      expiredAt: "2030-01-01T00:00:00.000Z",
    },
  },
};

function networkError() {
  const e: any = new Error("offline");
  e.type = "NetworkFailed";
  e.at = "local";
  return e;
}

/** Every path (array of keys) of a JSON value, the root included. */
function pathsOf(value: unknown, prefix: string[] = []): string[][] {
  const paths = [prefix];
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      paths.push(...pathsOf((value as any)[key], [...prefix, key]));
    }
  }
  return paths;
}

function setAt(root: unknown, path: string[], value: unknown): unknown {
  if (path.length === 0) return value;
  const copy = JSON.parse(JSON.stringify(root));
  let target = copy;
  for (const key of path.slice(0, -1)) target = target[key];
  target[path[path.length - 1]] = value;
  return copy;
}

describe("createPersistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setup(
    adapterOverride?: Partial<
      ReturnType<typeof createInMemoryPersistenceAdapter>
    >,
    session = false
  ) {
    const adapter = Object.assign(
      createInMemoryPersistenceAdapter(),
      adapterOverride
    );
    const store = createLocalStore<any>();
    const errors: unknown[] = [];
    const persistence = createPersistence<any>({
      adapter,
      store,
      session,
      throttleMs: 100,
      onError: (e) => errors.push(e),
    });
    store.apply([{ $set: { "entities.memo": {} } }]);
    return { adapter, store, persistence, errors };
  }

  const follow = (store: any, id: string, n = 0) =>
    store.apply([
      {
        $set: {
          [`entities.memo.${id}`]: {
            origin: { id, n },
            versionId: "v",
            commits: [],
            head: null,
          },
        },
      },
    ]);

  it("saves the latest state once per throttle window; network-only changes are not saved", async () => {
    const { adapter, store } = await setup();
    follow(store, "a");
    follow(store, "b");
    expect(adapter.saves).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.saves).toBe(1);
    expect(
      restoreLocalState<any>(await adapter.load()).state.entities.memo
    ).toHaveProperty("b");
    store.apply([{ $push: { "network.requests": "t1" } }]);
    store.apply([{ $set: { "network.isOnline": false } }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(adapter.saves).toBe(1);
  });

  it("the session is saved only with session: true", async () => {
    for (const session of [false, true]) {
      const { adapter, store, persistence } = await setup(undefined, session);
      store.apply([
        {
          $set: {
            session: {
              id: "s1",
              entityName: "user",
              userId: "u",
              expiredAt: "",
            },
          },
        },
      ]);
      await persistence.flush();
      const saved = JSON.parse(adapter.saved!);
      expect("session" in saved.state).toBe(session);
    }
  });

  it("one save at a time; changes during a save are saved after it (last write wins)", async () => {
    let release: () => void = () => {};
    const snapshots: any[] = [];
    let calls = 0;
    const { store, persistence } = await setup({
      save: (snapshot: any) => {
        calls++;
        snapshots.push(JSON.parse(JSON.stringify(snapshot)));
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    follow(store, "a");
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);
    follow(store, "b");
    follow(store, "c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1); // waiting for the first save
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(Object.keys(snapshots[1].state.entities.memo)).toEqual([
      "a",
      "b",
      "c",
    ]);
    release();
    expect(await persistence.flush()).toBe(true);
    expect(calls).toBe(2);
  });

  it("flush() saves now, after the save in progress", async () => {
    const { adapter, store, persistence } = await setup();
    follow(store, "a");
    expect(await persistence.flush()).toBe(true);
    expect(adapter.saves).toBe(1);
    expect(await persistence.flush()).toBe(true);
    expect(adapter.saves).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.saves).toBe(1);
  });

  it("adapter errors go to onError, never to the writer; a failed save is retried at flush()", async () => {
    let fail = true;
    const { adapter, store, persistence, errors } = await setup();
    const save = adapter.save.bind(adapter);
    adapter.save = (s: any) =>
      fail ? Promise.reject(new Error("disk full")) : save(s);
    expect(() => follow(store, "a")).not.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    expect(errors).toEqual([new Error("disk full")]);
    fail = false;
    expect(await persistence.flush()).toBe(true);
    expect(JSON.parse(adapter.saved!).state.entities.memo).toHaveProperty("a");
  });

  it("a failed save is retried on a timer with a bounded backoff while there are unsaved changes", async () => {
    let fail = true;
    const { adapter, store, errors } = await setup();
    const save = adapter.save.bind(adapter);
    const attempts: number[] = [];
    adapter.save = (s: any) => {
      attempts.push(Date.now());
      return fail ? Promise.reject(new Error("disk full")) : save(s);
    };
    const start = Date.now();
    follow(store, "a");
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toHaveLength(1);
    // 1 s, 2 s, 4 s, ... after each failure, at most 60 s.
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
    expect(Math.max(...gaps)).toBe(60_000);
    expect(errors.length).toBe(attempts.length);
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(JSON.parse(adapter.saved!).state.entities.memo).toHaveProperty("a");
    const count = attempts.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(attempts).toHaveLength(count); // saved: no more retries
    // The backoff starts again after a success.
    fail = true;
    follow(store, "b");
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toHaveLength(count + 2);
    expect(start).toBeLessThan(Date.now());
  });

  it("clear() resolves true / false; a failed clear is not retried (nor the state it cleared saved)", async () => {
    const { adapter, store, persistence, errors } = await setup();
    follow(store, "a");
    expect(await persistence.flush()).toBe(true);
    expect(await persistence.clear()).toBe(true);
    expect(adapter.saved).toBeNull();
    follow(store, "b");
    expect(await persistence.flush()).toBe(true);
    const saves = adapter.saves;
    adapter.clear = () => Promise.reject(new Error("locked"));
    expect(await persistence.clear()).toBe(false);
    expect(errors).toEqual([new Error("locked")]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(adapter.saves).toBe(saves);
  });

  it("a change during a slow clear() is saved after it", async () => {
    const { adapter, store, persistence } = await setup();
    follow(store, "a");
    await persistence.flush();
    let finish!: () => void;
    const clear = adapter.clear!.bind(adapter);
    adapter.clear = () =>
      new Promise<void>((resolve) => {
        finish = () => clear!().then(resolve);
      });
    const cleared = persistence.clear();
    await vi.advanceTimersByTimeAsync(0);
    follow(store, "b");
    await vi.advanceTimersByTimeAsync(100);
    finish();
    expect(await cleared).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.parse(adapter.saved!).state.entities.memo).toHaveProperty("b");
  });

  it("stop() resolves after the save in progress; flush() / clear() after stop() write nothing and resolve false", async () => {
    const { adapter, store, persistence } = await setup();
    let finish!: () => void;
    const save = adapter.save.bind(adapter);
    adapter.save = (s: any) =>
      new Promise<void>((resolve) => {
        finish = () => save(s).then(resolve);
      });
    follow(store, "a");
    await vi.advanceTimersByTimeAsync(100);
    let stopped = false;
    const stopping = persistence.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(adapter.saves).toBe(1);
    const saved = adapter.saved;
    follow(store, "b");
    adapter.save = save;
    let clears = 0;
    adapter.clear = async () => {
      clears++;
    };
    expect(await persistence.flush()).toBe(false);
    expect(await persistence.clear()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.saved).toBe(saved);
    expect(clears).toBe(0);
  });

  it("a save that throws synchronously is reported too", async () => {
    const { store, persistence, errors } = await setup({
      save: () => {
        throw new Error("sync");
      },
    });
    follow(store, "a");
    expect(await persistence.flush()).toBe(false);
    expect(errors).toEqual([new Error("sync")]);
  });

  it("an onError that throws does not reach the writer", async () => {
    const adapter = createInMemoryPersistenceAdapter();
    adapter.save = () => Promise.reject(new Error("x"));
    const store = createLocalStore<any>();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const persistence = createPersistence<any>({
      adapter,
      store,
      session: false,
      throttleMs: 0,
      onError: () => {
        throw new Error("handler");
      },
    });
    store.apply([{ $set: { "entities.memo": {} } }]);
    expect(await persistence.flush()).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("flush() and clear() waiting behind a save never write concurrently (logout leaves nothing)", async () => {
    const log: string[] = [];
    let active = 0;
    let maxActive = 0;
    const gates: Array<() => void> = [];
    const inner = createInMemoryPersistenceAdapter();
    const step = async (name: string, write: () => Promise<void>) => {
      log.push(`${name}:start`);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      await write();
      active--;
      log.push(`${name}:end`);
    };
    const { store, persistence } = await setup({
      save: (snapshot: any) => step("save", () => inner.save(snapshot)),
      clear: () => step("clear", () => inner.clear!()),
    });
    follow(store, "m1");
    const first = persistence.flush(); // a save in flight
    await vi.advanceTimersByTimeAsync(0);
    follow(store, "m2");
    const flushed = persistence.flush();
    const cleared = persistence.clear();
    // Release every write as it starts, the clear before the save if both
    // were running.
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(0);
      const release = gates.pop();
      if (release) release();
    }
    expect(await first).toBe(true);
    expect(await flushed).toBe(true);
    expect(await cleared).toBe(true);
    expect(maxActive).toBe(1);
    expect(log).toEqual([
      "save:start",
      "save:end",
      "save:start",
      "save:end",
      "clear:start",
      "clear:end",
    ]);
    expect(await inner.load()).toBeNull();
    await persistence.stop();
  });

  it("clear() removes the snapshot; stop() stops saving", async () => {
    const { adapter, store, persistence } = await setup();
    follow(store, "a");
    await persistence.flush();
    await persistence.clear();
    expect(adapter.saved).toBeNull();
    follow(store, "b");
    await persistence.flush();
    expect(adapter.saved).not.toBeNull();
    await persistence.stop();
    follow(store, "c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(adapter.saved!).state.entities.memo).not.toHaveProperty(
      "c"
    );
  });

  it("clear() without adapter.clear saves the initial state", async () => {
    const { adapter, store, persistence } = await setup({ clear: undefined });
    follow(store, "a");
    await persistence.flush();
    await persistence.clear();
    expect(restoreLocalState(await adapter.load()).state).toEqual(
      createInitialState()
    );
  });

  it("a save after a reset (logout) never lands before an older one", async () => {
    const order: string[] = [];
    const releases: Array<() => void> = [];
    const { store, persistence } = await setup({
      save: (snapshot: any) => {
        order.push(Object.keys(snapshot.state.entities).join(",") || "empty");
        return new Promise<void>((resolve) => releases.push(resolve));
      },
    });
    follow(store, "a");
    await vi.advanceTimersByTimeAsync(100);
    store.reset();
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(["memo"]);
    releases.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(["memo", "empty"]);
    releases.shift()!();
    expect(await persistence.flush()).toBe(true);
  });

  it("rejects an invalid throttleMs", () => {
    for (const throttleMs of [-1, Number.NaN, Infinity]) {
      expect(() =>
        createPersistence<any>({
          adapter: createInMemoryPersistenceAdapter(),
          store: createLocalStore<any>(),
          session: false,
          throttleMs,
        })
      ).toThrow(TypeError);
    }
  });
});
