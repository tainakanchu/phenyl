/**
 * Property-based differential test over random operation sequences, at the
 * middleware level (a real in-memory server and the controllable transport
 * of `../../../client/test/sync-env`).
 *
 * A sequence mixes, on two entities of one server: commit / push /
 * commitAndPush / pushAndCommit / pull / repush, re-follow with a snapshot
 * the server had, unfollow, patch with a VersionDiff the server produced,
 * foreign updates on the server, and the network: a pending request is
 * delivered, executed on the server with its response kept in the network
 * (delivered later, in any order), or failed with NetworkFailed.
 *
 * (a) Front-ends: the sequence runs through Redux, `createClient` and
 *     `createReduxPhenylClient` (with the client's own tags); the LocalState
 *     after every step, how each operation settled, the server state and the
 *     requests must be the same (modulo generated ids / versionIds / tags).
 * (b) Invariants against the server, after every step:
 *     - origin is the server's snapshot at versionId;
 *     - head == update(origin, ...commits);
 *     - no double application: a commit's token is at most once on the
 *       server, and at most once in head;
 *     - no lost commit: every committed token is on the server or still in
 *       the local commits (tokens discarded by a re-follow / unfollow, and
 *       commits made while the entity was not followed, are exempt);
 *     and after draining the network, a repush, a push and a pull of each
 *     followed entity: no local commits, origin / versionId equal the
 *     server's, and every non-exempt token is on the server exactly once.
 *
 * (c) Legacy: the same sequences run through the frozen v4.2.0 middleware
 *     (./legacy/legacy-middleware.ts) in lockstep with the fixed one. A full
 *     behavioural comparison is not meaningful (v4.2.0 has known bugs, and
 *     once two runs differ, everything after differs), so only the first
 *     step where the projections (entities' origin / versionId / commits,
 *     server entities, requests in the network) differ is classified: the
 *     precondition of a known bug class (`LEGACY_BUG_CLASSES`, read from the
 *     run itself) must have been met by then; otherwise the divergence is
 *     "unexpected" and the test fails. Sequences meeting no precondition
 *     must agree at every step (about two thirds of them). The classes are
 *     preconditions, not diagnoses: "H3/H4/H11" is any overlap of requests
 *     on one entity (including the §7 change that a queued push reads the
 *     commits when it starts), and H6 includes the generation rule ([A]).
 *     H1' / H5 need a full-entity response, which the server sends only for
 *     pushes / pulls this generator does not make (e.g. a null versionId,
 *     `lenientPush`): their preconditions are tracked but not reached here
 *     (see legacy-vs-core.test.ts for them at the pure level).
 *
 * A push is failed only before it reached the server: a push applied on the
 * server whose response is lost is H7 (a protocol limit, docs/
 * synchronization.md §6), which breaks "exactly once" by design. A pull may
 * be executed on the server and then lost.
 *
 * Runtime: PHENYL_PROPERTY_RUNS (default 100) runs, from the seed
 * PHENYL_PROPERTY_SEED (default: random, logged). A nightly-style run:
 * `PHENYL_PROPERTY_RUNS=2000 pnpm vitest run test/differential`.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { update } from "sp2";
import {
  PendingCall,
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
  normalizeForComparison,
} from "../../../client/test/sync-env";
import { applyMiddleware, combineReducers, createStore } from "redux";
import { ActionCreator, createRedux, LocalStateFinder } from "../../src";
import { createFrontEnd, FrontEnd } from "../sync-helper";
import { createMiddleware as createLegacyMiddleware } from "./legacy/legacy-middleware";

const NUM_RUNS = Number(process.env.PHENYL_PROPERTY_RUNS ?? 100);
const SEED = Number(
  process.env.PHENYL_PROPERTY_SEED ?? Math.floor(Math.random() * 2 ** 31)
);
const TIMEOUT = Math.max(60_000, NUM_RUNS * 2_000);

type E = 0 | 1;
export type Command =
  | { t: "commit"; e: E }
  | { t: "push"; e: E }
  | { t: "commitAndPush"; e: E }
  | { t: "pushAndCommit"; e: E }
  | { t: "pull"; e: E }
  | { t: "repush" }
  | { t: "follow"; e: E; k: number }
  | { t: "unfollow"; e: E }
  | { t: "patch"; e: E; k: number }
  | { t: "foreign"; e: E }
  | { t: "deliver"; k: number }
  | { t: "execute"; k: number }
  | { t: "fail"; k: number };

const e = fc.constantFrom<E>(0, 1);
const k = fc.nat(7);
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant("commit" as const), e }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("push" as const), e }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("commitAndPush" as const), e }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("pushAndCommit" as const), e }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("pull" as const), e }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("repush" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("follow" as const), e, k }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("unfollow" as const), e }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant("patch" as const), e, k }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("foreign" as const), e }),
  },
  {
    weight: 6,
    arbitrary: fc.record({ t: fc.constant("deliver" as const), k }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("execute" as const), k }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("fail" as const), k }) }
);
// size: "max" — without it fast-check caps the length by its default size
// (measured max 12, mean ~6), leaving most sequences without concurrency.
const sequenceArb = fc.array(commandArb, {
  minLength: 1,
  maxLength: 40,
  size: "max",
});

type Doc = { id: string; n: number; tags: string[] };
type Snapshot = { versionId: string; entity: Doc };

/** What one run of a sequence left behind (compared across front-ends). */
type RunOutcome = {
  steps: unknown[];
  settled: string[];
  final: unknown;
  server: unknown;
  requests: unknown;
  /**
   * Per step (and a last entry after draining): the entities' origin /
   * versionId / commits, the server's entities and the requests in the
   * network (compared with the legacy middleware).
   */
  projections: unknown[];
  /**
   * Per step (and after draining): the preconditions of the known legacy
   * bug classes met so far (see `LEGACY_BUG_CLASSES`).
   */
  preconditions: string[][];
};

/** A front-end, or the frozen v4.2.0 middleware ("legacy"). */
type Leg = FrontEnd | "legacy";

/**
 * The known bug classes of the v4.2.0 middleware (docs/synchronization.md
 * §4), each with the precondition under which the fixed middleware may
 * behave differently, read from the run of the sequence itself.
 */
const LEGACY_BUG_CLASSES = {
  "H1'": "a push answered with the full entity",
  H2: "a patch of a followed entity",
  "H3/H4/H11":
    "a push / pull of an entity dispatched while a request of that entity is in the network (the fixed middleware serializes them: the later one waits, and reads the commits when it starts)",
  H5: "a pull answered with the full entity while the entity has local commits",
  H6: "a re-follow / unfollow while a request of that entity is in the network (generation rule, [A])",
  H8: "a repush, or a push / pull, while unreachedCommits is not empty",
  H9: "a commit while a pushAndCommit of that entity has not settled",
} as const;
type LegacyBugClass = keyof typeof LEGACY_BUG_CLASSES;

/** Branches reached, summed over the runs (non-vacuity). */
const reached: Record<string, number> = {};
const count = (branch: string) => {
  reached[branch] = (reached[branch] ?? 0) + 1;
};

const tokenOf = (i: number) => `c${i}`;
const foreignTokenOf = (i: number) => `f${i}`;
const occurrences = (tags: string[], token: string) =>
  tags.filter((t) => t === token).length;

/**
 * Runs `commands` through `frontEnd` on a fresh server, checking the
 * invariants after every step (`check: true`), and returns its outcome.
 */
export async function runSequence(
  frontEnd: Leg,
  commands: Command[],
  check = true
): Promise<RunOutcome> {
  const base = await createSyncServer();
  const { server, controllable } = base;
  const second = await server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const ids = [base.id, second.entity.id as string];
  const built =
    frontEnd === "legacy"
      ? createLegacyStore(controllable.client)
      : createFrontEnd(frontEnd, controllable.client);
  const { store } = built;
  const actions = new ActionCreator<any>();

  /** Per entity: every (versionId, entity) the server had, in order. */
  const snapshots: Snapshot[][] = [
    [{ versionId: base.inserted.versionId, entity: base.inserted.entity }],
    [{ versionId: second.versionId, entity: second.entity }],
  ];
  /** Per entity: VersionDiffs of the foreign updates (with their operation). */
  const diffs: any[][] = [[], []];
  /** Per token: its entity, and whether it is exempt from "not lost". */
  const tokens = new Map<string, { e: E; armed: boolean; exempt: boolean }>();
  const inflight: PendingCall[] = [];
  /**
   * The checks of the pushAndCommits that have settled (see the
   * "pushAndCommit" step), awaited at the end of each step.
   */
  const pendingArms: Promise<void>[] = [];
  const settled: string[] = [];
  const steps: unknown[] = [];
  const projections: unknown[] = [];
  const preconditions: string[][] = [];
  const met = new Set<LegacyBugClass>();
  /** Entities with a pushAndCommit that has not settled (H9). */
  const pushAndCommitting = new Map<E, number>();

  const state = () => store.getState().phenyl;
  const infoOf = (en: E) => state().entities[ENTITY]?.[ids[en]];
  const serverDoc = async (
    en: E
  ): Promise<{ versionId: string; entity: Doc }> =>
    server.get({ entityName: ENTITY, id: ids[en] });
  const recordSnapshot = async (en: E) => {
    const { versionId, entity } = await serverDoc(en);
    if (!snapshots[en].some((s) => s.versionId === versionId)) {
      snapshots[en].push({ versionId, entity });
    }
  };
  const entityOfCall = (call: PendingCall): E =>
    call.payload?.id === ids[1] ? 1 : 0;

  const track = (i: number, run: () => any) => {
    settled[i] = "pending";
    let returned: any;
    try {
      returned = run();
    } catch (error: any) {
      settled[i] = `threw: ${error?.message}`;
      return;
    }
    Promise.resolve(returned).then(
      () => {
        settled[i] = "resolved";
      },
      (error: any) => {
        settled[i] = `rejected: ${error?.message}`;
      }
    );
    return returned;
  };
  const takeRequests = () => {
    inflight.push(...controllable.pending.splice(0));
  };
  const noteConcurrentRequests = () => {
    for (const en of [0, 1] as E[]) {
      if (inflight.filter((c) => entityOfCall(c) === en).length > 1) {
        met.add("H3/H4/H11");
      }
    }
  };
  const markDiscarded = (en: E) => {
    const commits = infoOf(en)?.commits ?? [];
    for (const [token, t] of tokens) {
      if (
        t.e === en &&
        commits.some((c: any) => tokenOfOperation(c) === token)
      ) {
        t.exempt = true;
      }
      // A pushAndCommit not yet committed may commit into the new lineage
      // or not at all.
      if (t.e === en && !t.armed) t.exempt = true;
    }
  };
  const settle = async (
    call: PendingCall,
    how: "deliver" | "execute" | "fail"
  ) => {
    const en = entityOfCall(call);
    if (how === "fail") {
      if (call.method === "push" && call.executed) {
        throw new Error("a push applied on the server is not failed (H7)");
      }
      count(
        call.executed ? `lost ${call.method} response` : `failed ${call.method}`
      );
      inflight.splice(inflight.indexOf(call), 1);
      call.fail(networkFailed());
      return;
    }
    if (!call.executed) {
      await call.executeOnServer();
      if (call.method === "push") await recordSnapshot(en);
    }
    if (how === "deliver") {
      count(`delivered ${call.method}`);
      const result = call.serverResult;
      if (call.method === "push" && result?.hasEntity) {
        count("full-entity push response");
        met.add("H1'");
      }
      if (call.method === "pull" && result && !result.pulled) {
        count("full-entity pull response");
      }
      if (
        call.method === "pull" &&
        result &&
        !result.pulled &&
        (infoOf(en)?.commits.length ?? 0) > 0
      ) {
        met.add("H5");
      }
      inflight.splice(inflight.indexOf(call), 1);
      call.release();
    } else {
      count(`held ${call.method}`);
    }
  };
  const pick = (
    n: number,
    filter: (c: PendingCall) => boolean = () => true
  ) => {
    const candidates = inflight.filter(filter);
    return candidates.length === 0
      ? undefined
      : candidates[n % candidates.length];
  };

  const commitToken = (i: number, en: E, armed: boolean) => {
    const followed = infoOf(en) !== undefined;
    tokens.set(tokenOf(i), { e: en, armed, exempt: !followed });
    return { $push: { tags: tokenOf(i) } };
  };

  const step = async (i: number, command: Command) => {
    if (
      ["repush", "push", "pull", "commitAndPush", "pushAndCommit"].includes(
        command.t
      )
    ) {
      if (state().unreachedCommits.length > 0) met.add("H8");
      const busy =
        "e" in command
          ? inflight.some((c) => entityOfCall(c) === command.e)
          : inflight.length > 0;
      if (busy) met.add("H3/H4/H11");
    }
    const where = (en: E) => ({ entityName: ENTITY, id: ids[en] });
    switch (command.t) {
      case "commit": {
        if (pushAndCommitting.get(command.e)) met.add("H9");
        const operation = commitToken(i, command.e, true);
        track(i, () =>
          store.dispatch(actions.commit({ ...where(command.e), operation }))
        );
        break;
      }
      case "push":
        track(i, () => store.dispatch(actions.push(where(command.e))));
        break;
      case "commitAndPush": {
        if (pushAndCommitting.get(command.e)) met.add("H9");
        const operation = commitToken(i, command.e, true);
        track(i, () =>
          store.dispatch(
            actions.commitAndPush({ ...where(command.e), operation })
          )
        );
        break;
      }
      case "pushAndCommit": {
        const operation = commitToken(i, command.e, false);
        const token = tokens.get(tokenOf(i))!;
        const p = track(i, () =>
          store.dispatch(
            actions.pushAndCommit({ ...where(command.e), operation })
          )
        );
        // The operation is committed only with a successful push ("if push
        // failed, the commit is not applied"): when it has settled, it is on
        // the server or local, or it was dropped with its push.
        const arm = async () => {
          const { entity: onServer } = await serverDoc(command.e);
          const local = (infoOf(command.e)?.commits ?? []).some(
            (c: any) => tokenOfOperation(c) === tokenOf(i)
          );
          if (!local && !onServer.tags.includes(tokenOf(i))) {
            token.exempt = true;
            count("pushAndCommit dropped with its push");
          }
          token.armed = true;
        };
        pushAndCommitting.set(
          command.e,
          (pushAndCommitting.get(command.e) ?? 0) + 1
        );
        const onSettled = () => {
          pushAndCommitting.set(
            command.e,
            pushAndCommitting.get(command.e)! - 1
          );
          pendingArms.push(arm());
        };
        Promise.resolve(p).then(onSettled, onSettled);
        break;
      }
      case "pull":
        track(i, () => store.dispatch(actions.pull(where(command.e))));
        break;
      case "repush":
        track(i, () => store.dispatch(actions.repush()));
        break;
      case "follow": {
        const list = snapshots[command.e];
        const snapshot = list[command.k % list.length];
        count(
          snapshot === list[list.length - 1] ? "follow latest" : "follow older"
        );
        if (inflight.some((c) => entityOfCall(c) === command.e)) met.add("H6");
        markDiscarded(command.e);
        track(i, () =>
          store.dispatch(
            actions.follow(ENTITY, snapshot.entity as any, snapshot.versionId)
          )
        );
        break;
      }
      case "unfollow":
        if (inflight.some((c) => entityOfCall(c) === command.e)) met.add("H6");
        markDiscarded(command.e);
        track(i, () =>
          store.dispatch(actions.unfollow(ENTITY, ids[command.e]))
        );
        break;
      case "patch": {
        const list = diffs[command.e];
        if (list.length === 0) {
          settled[i] = "skipped";
          break;
        }
        const diff = list[command.k % list.length];
        if (infoOf(command.e)) met.add("H2");
        const before = infoOf(command.e)?.versionId;
        track(i, () => store.dispatch(actions.patch(diff)));
        await flush();
        if (
          before !== undefined &&
          infoOf(command.e)?.versionId === diff.versionId &&
          before !== diff.versionId
        ) {
          count("patch applied");
        }
        break;
      }
      case "foreign": {
        const operation = { $push: { tags: foreignTokenOf(i) } };
        const result = await server.updateById({
          entityName: ENTITY,
          id: ids[command.e],
          operation,
        });
        diffs[command.e].push({
          entityName: ENTITY,
          id: ids[command.e],
          versionId: result.versionId,
          prevVersionId: result.prevVersionId,
          operation,
        });
        await recordSnapshot(command.e);
        settled[i] = "server";
        count("foreign update");
        break;
      }
      case "deliver":
      case "execute":
      case "fail": {
        const call =
          command.t === "fail"
            ? pick(command.k, (c) => !(c.method === "push" && c.executed))
            : command.t === "execute"
            ? pick(command.k, (c) => !c.executed)
            : pick(command.k);
        if (!call) {
          settled[i] = "skipped";
          break;
        }
        settled[i] = call.method;
        await settle(call, command.t);
        break;
      }
    }
    await flush();
    await Promise.all(pendingArms.splice(0));
    takeRequests();
    noteConcurrentRequests();
  };

  const observe = async () => {
    const entityProjection = (en: E) => {
      const info = infoOf(en);
      return info
        ? {
            origin: info.origin,
            versionId: info.versionId,
            commits: info.commits,
          }
        : null;
    };
    projections.push({
      entities: [entityProjection(0), entityProjection(1)],
      server: [(await serverDoc(0)).entity, (await serverDoc(1)).entity],
      network: inflight.map((c) => ({
        method: c.method,
        payload: c.payload,
        executed: c.executed,
      })),
    });
    preconditions.push([...met].sort());
  };

  const checkInvariants = async (label: string) => {
    if (!check) return;
    const local = state();
    for (const en of [0, 1] as E[]) {
      const info = infoOf(en);
      const { entity: onServer } = await serverDoc(en);
      for (const token of new Set(onServer.tags)) {
        expect(
          occurrences(onServer.tags, token),
          `${label}: ${token} applied twice on the server`
        ).toBe(1);
      }
      if (!info) continue;
      const snapshot = snapshots[en].find(
        (s) => s.versionId === info.versionId
      );
      expect(
        snapshot,
        `${label}: entity ${en} has a versionId the server never had`
      ).toBeDefined();
      expect(
        info.origin,
        `${label}: entity ${en} origin != server snapshot at versionId`
      ).toEqual(snapshot!.entity);
      const head = LocalStateFinder.getHeadEntity(local, {
        entityName: ENTITY,
        id: ids[en],
      } as any) as Doc;
      const expectedHead =
        info.commits.length === 0
          ? info.origin
          : update(info.origin, ...info.commits);
      expect(
        head,
        `${label}: entity ${en} head != update(origin, ...commits)`
      ).toEqual(expectedHead);
      for (const token of new Set(head.tags)) {
        expect(
          occurrences(head.tags, token),
          `${label}: ${token} twice in head of entity ${en}`
        ).toBe(1);
      }
    }
    for (const [token, t] of tokens) {
      if (t.exempt || !t.armed) continue;
      const { entity: onServer } = await serverDoc(t.e);
      const local = (infoOf(t.e)?.commits ?? []).some(
        (c: any) => tokenOfOperation(c) === token
      );
      expect(
        local || onServer.tags.includes(token),
        `${label}: commit ${token} lost (neither on the server nor local)`
      ).toBe(true);
    }
  };

  await store.dispatch(actions.useEntities([ENTITY]));
  for (const en of [0, 1] as E[]) {
    const { versionId, entity } = snapshots[en][0];
    await store.dispatch(actions.follow(ENTITY, entity as any, versionId));
  }
  await flush();

  for (let i = 0; i < commands.length; i++) {
    await step(i, commands[i]);
    await checkInvariants(`after step ${i} (${JSON.stringify(commands[i])})`);
    steps.push(structuredClone(state()));
    await observe();
  }

  // Drain: answer everything, then repush, push and pull each entity.
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      await flush();
      takeRequests();
      noteConcurrentRequests();
      if (inflight.length === 0) return;
      await settle(inflight[0], "deliver");
    }
    throw new Error("the network did not drain");
  };
  await drain();
  if (state().unreachedCommits.length > 0) met.add("H8");
  track(commands.length, () => store.dispatch(actions.repush()));
  await drain();
  for (const en of [0, 1] as E[]) {
    if (!infoOf(en)) continue;
    track(commands.length + 1 + en * 2, () =>
      store.dispatch(actions.push({ entityName: ENTITY, id: ids[en] }))
    );
    await drain();
    track(commands.length + 2 + en * 2, () =>
      store.dispatch(actions.pull({ entityName: ENTITY, id: ids[en] }))
    );
    await drain();
  }
  await flush();
  await observe();
  await checkInvariants("after draining");
  if (check) {
    for (const en of [0, 1] as E[]) {
      const info = infoOf(en);
      if (!info) continue;
      const doc = await serverDoc(en);
      expect(info.commits, `entity ${en}: commits left after draining`).toEqual(
        []
      );
      expect(info.versionId, `entity ${en}: versionId after draining`).toBe(
        doc.versionId
      );
      expect(info.origin, `entity ${en}: origin after draining`).toEqual(
        doc.entity
      );
    }
    for (const [token, t] of tokens) {
      if (t.exempt) continue;
      const { entity: onServer } = await serverDoc(t.e);
      expect(
        occurrences(onServer.tags, token),
        `commit ${token} not on the server exactly once after draining`
      ).toBe(1);
    }
  }

  const outcome: RunOutcome = {
    steps,
    settled: [...settled],
    final: structuredClone(state()),
    server: structuredClone(base.dbClient.entityState),
    requests: controllable.all.map((c) => ({ method: c.method, args: c.args })),
    projections: structuredClone(projections),
    preconditions,
  };
  return built.translateOutcome
    ? (built.translateOutcome(outcome as any) as any)
    : outcome;
}

/**
 * A Redux store with the frozen v4.2.0 middleware (and the current reducer,
 * which handles the same `phenyl/assign` / `phenyl/reset` actions).
 */
function createLegacyStore(transport: any): {
  store: any;
  translateOutcome?: undefined;
} {
  const { reducer } = createRedux<any>({ client: transport });
  const store = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(createLegacyMiddleware<any>({ client: transport }))
  );
  return { store };
}

/** The token of a commit (`{ $push: { tags: token } }`). */
function tokenOfOperation(operation: any): string | undefined {
  return operation?.$push?.tags;
}

const DIFFERENTIAL_FRONT_ENDS: FrontEnd[] = [
  "redux",
  "client",
  "reduxClientOwnTags",
];

async function checkSequence(commands: Command[]) {
  const outcomes: RunOutcome[] = [];
  for (const frontEnd of DIFFERENTIAL_FRONT_ENDS) {
    try {
      outcomes.push(await runSequence(frontEnd, commands));
    } catch (error: any) {
      if (error && typeof error.message === "string") {
        error.message = `[${frontEnd} front-end] ${error.message}`;
      }
      throw error;
    }
  }
  const reference = normalizeForComparison(outcomes.slice(0, 1) as any);
  outcomes.slice(1).forEach((outcome, i) => {
    expect(
      normalizeForComparison([outcome] as any),
      `${DIFFERENTIAL_FRONT_ENDS[i + 1]} front-end vs redux front-end`
    ).toEqual(reference);
  });
}

/**
 * Runs `commands` through the fixed middleware (Redux) and the frozen v4.2.0
 * middleware in lockstep, and returns the bug classes whose precondition was
 * met when their projections (entities, server, network) first differed;
 * `[]` when they never differ. Throws ("unexpected") when they differ with
 * no precondition met.
 */
async function classifyAgainstLegacy(
  commands: Command[],
  onPreconditionFree?: () => void
): Promise<string[]> {
  const fixed = await runSequence("redux", commands);
  const legacy = await runSequence("legacy", commands, false);
  const a = normalizeForComparison(fixed.projections as any) as unknown[];
  const b = normalizeForComparison(legacy.projections as any) as unknown[];
  const last = fixed.preconditions.length - 1;
  if (
    fixed.preconditions[last].length === 0 &&
    legacy.preconditions[last].length === 0
  ) {
    // No precondition met at all: must agree at every step (checked below).
    onPreconditionFree?.();
  }
  const first = a.findIndex(
    (p, i) => JSON.stringify(p) !== JSON.stringify(b[i])
  );
  if (first < 0) return [];
  const classes = [
    ...new Set([...fixed.preconditions[first], ...legacy.preconditions[first]]),
  ].sort();
  if (classes.length === 0) {
    const at = first < commands.length ? `step ${first}` : "draining";
    expect(
      b[first],
      `unexpected divergence from the v4.2.0 middleware at ${at} (no known bug class's precondition met): legacy vs fixed`
    ).toEqual(a[first]);
  }
  return classes;
}

describe("random operation sequences: the v4.2.0 middleware differs only in known bug classes", () => {
  it("hand-written sequences: agreement, and divergences with their class", async () => {
    // No precondition: the same entities, server and network at every step.
    expect(
      await classifyAgainstLegacy([
        { t: "commit", e: 0 },
        { t: "push", e: 0 },
        { t: "deliver", k: 0 },
        { t: "foreign", e: 1 },
        { t: "pull", e: 1 },
        { t: "deliver", k: 0 },
        { t: "commitAndPush", e: 1 },
        { t: "fail", k: 0 },
      ])
    ).toEqual([]);
    // A push queued behind a pull reads the commits made meanwhile.
    expect(
      await classifyAgainstLegacy([
        { t: "pull", e: 0 },
        { t: "push", e: 0 },
        { t: "commit", e: 0 },
        { t: "deliver", k: 0 },
      ])
    ).toEqual(["H3/H4/H11"]);
    // H2: legacy patch moves the versionId only.
    expect(
      await classifyAgainstLegacy([
        { t: "foreign", e: 0 },
        { t: "patch", e: 0, k: 0 },
      ])
    ).toEqual(["H2"]);
  });

  it(
    `random sequences (${NUM_RUNS} runs)`,
    async () => {
      const histogram: Record<string, number> = {};
      let preconditionFree = 0;
      await fc.assert(
        fc.asyncProperty(sequenceArb, async (commands) => {
          const classes = await classifyAgainstLegacy(commands, () => {
            preconditionFree += 1;
          });
          const key = classes.length === 0 ? "agree" : classes.join("+");
          histogram[key] = (histogram[key] ?? 0) + 1;
        }),
        { numRuns: NUM_RUNS, seed: SEED }
      );
      // eslint-disable-next-line no-console
      console.log(
        `legacy (seed ${SEED}): ${preconditionFree} of ${NUM_RUNS} sequences met no precondition (and agreed at every step); first divergences: ${JSON.stringify(
          histogram
        )}`
      );
      expect(preconditionFree).toBeGreaterThan(0);
    },
    TIMEOUT
  );
});

describe("random operation sequences: front-ends agree and the invariants hold", () => {
  it("hand-written sequences reach every branch", async () => {
    for (const branch of Object.keys(reached)) delete reached[branch];
    const examples: Command[][] = [
      // A commit while its push is held on the server; a foreign update; then answers.
      [
        { t: "commit", e: 0 },
        { t: "push", e: 0 },
        { t: "execute", k: 0 },
        { t: "commit", e: 0 },
        { t: "foreign", e: 0 },
        { t: "pull", e: 0 },
        { t: "deliver", k: 0 },
        { t: "deliver", k: 0 },
        { t: "follow", e: 1, k: 0 },
      ],
      // A failed push, repush; a pull executed on the server, then lost.
      [
        { t: "commitAndPush", e: 1 },
        { t: "fail", k: 0 },
        { t: "repush" },
        { t: "pull", e: 0 },
        { t: "execute", k: 1 },
        { t: "fail", k: 1 },
        { t: "deliver", k: 0 },
      ],
      // Patch with the server's VersionDiff; re-follow older; unfollow.
      [
        { t: "foreign", e: 0 },
        { t: "patch", e: 0, k: 0 },
        { t: "commit", e: 0 },
        { t: "pushAndCommit", e: 0 },
        { t: "follow", e: 0, k: 0 },
        { t: "deliver", k: 0 },
        { t: "unfollow", e: 1 },
        { t: "commit", e: 1 },
      ],
      // A push made stale by a patch while in flight (found by mutating
      // sync-core's stale-push check).
      [
        { t: "foreign", e: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "patch", e: 0, k: 0 },
        { t: "deliver", k: 0 },
      ],
      // A pull made stale by a patch while in flight (found by mutating
      // sync-core's stale-pull check).
      [
        { t: "foreign", e: 1 },
        { t: "pull", e: 1 },
        { t: "patch", e: 1, k: 0 },
        { t: "commit", e: 0 },
      ],
    ];
    for (const commands of examples) await checkSequence(commands);
    for (const branch of [
      "delivered push",
      "delivered pull",
      "held push",
      "failed push",
      "lost pull response",
      "foreign update",
      "patch applied",
      "follow older",
      "follow latest",
    ]) {
      expect(
        reached[branch] ?? 0,
        `branch "${branch}" never reached`
      ).toBeGreaterThan(0);
    }
  });

  it(
    `random sequences (${NUM_RUNS} runs)`,
    async () => {
      // eslint-disable-next-line no-console
      console.log(
        `random-operation-sequences: seed ${SEED}, ${NUM_RUNS} runs (PHENYL_PROPERTY_SEED / PHENYL_PROPERTY_RUNS)`
      );
      await fc.assert(fc.asyncProperty(sequenceArb, checkSequence), {
        numRuns: NUM_RUNS,
        seed: SEED,
      });
      // eslint-disable-next-line no-console
      console.log(`branches reached: ${JSON.stringify(reached)}`);
    },
    TIMEOUT
  );
});
