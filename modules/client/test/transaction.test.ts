/**
 * Local transactions (ADR-0020): `PhenylClient.transaction` and
 * `SyncEngine.commitBatch`. Interleavings with the network are in
 * `transaction.property.test.ts`.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import {
  createClient,
  createInMemoryPersistenceAdapter,
  createLocalStore,
  createPersistence,
  DevtoolsEvent,
  isTransactionAbortedError,
  isTransactionWriteError,
  LocalStore,
  SyncTransport,
  toPersistedState,
  Transaction,
  TransactionAbortedError,
  TransactionResult,
  TransactionWriteError,
} from "../src";
import { createSyncServer, ENTITY, flush } from "./sync-env";

type List = { id: string; items: string[] };
type Note = { id: string; body: string; n: number };

interface TM extends GeneralTypeMap {
  entities: {
    list: { type: List };
    note: { type: Note };
  };
  customQueries: {};
  customCommands: {};
  auths: {};
}

const transport = {
  push: async () => {
    throw new Error("not used");
  },
  pull: async () => ({ pulled: 0 }),
  login: async () => {
    throw new Error("not used");
  },
  logout: async () => {},
  delete: async () => ({ n: 1 }),
} as unknown as SyncTransport<TM>;

function idGenerator(prefix = "op") {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

/** A store that counts its notifications and writes. */
function countingStore(initial?: LocalStateOf<TM>) {
  const inner = createLocalStore<TM>(initial);
  const counts = { applies: 0, notifications: 0 };
  inner.subscribe(() => counts.notifications++);
  const store: LocalStore<TM> = {
    getState: () => inner.getState(),
    subscribe: (l) => inner.subscribe(l),
    apply: (ops) => {
      counts.applies++;
      return inner.apply(ops);
    },
    reset: () => inner.reset(),
  };
  return { store, counts };
}

async function setUp(options: { store?: LocalStore<TM> } = {}) {
  const client = createClient<TM>({
    transport,
    store: options.store,
    createOperationId: idGenerator(),
  });
  await client.useEntities(["list", "note"]);
  await client.follow({
    entityName: "list",
    entity: { id: "a", items: ["x"] },
    versionId: "va",
  });
  await client.follow({
    entityName: "list",
    entity: { id: "b", items: [] },
    versionId: "vb",
  });
  await client.follow({
    entityName: "note",
    entity: { id: "n", body: "", n: 0 },
    versionId: "vn",
  });
  return client;
}

const move = (tx: Transaction<TM>) => {
  tx.commit({
    entityName: "list",
    id: "a",
    operation: { $pull: { items: { $eq: "x" } } },
  });
  tx.commit({
    entityName: "list",
    id: "b",
    operation: { $push: { items: "x" } },
  });
  tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
  tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 2 } } });
};

describe("transaction", () => {
  it("applies every commit in one write and one notification, as the same commits made one by one", async () => {
    const { store, counts } = countingStore();
    const client = await setUp({ store });
    const before = { ...counts };
    const result = await client.transaction((tx) => {
      move(tx);
      return "done";
    });
    expect(counts.applies - before.applies).toBe(1);
    expect(counts.notifications - before.notifications).toBe(1);
    expect(result.value).toBe("done");
    expect(result.commits).toEqual([
      { entityName: "list", id: "a", operationId: "op-1" },
      { entityName: "list", id: "b", operationId: "op-2" },
      { entityName: "note", id: "n", operationId: "op-3" },
      { entityName: "note", id: "n", operationId: "op-4" },
    ]);
    expect(result.entities).toEqual([
      { entityName: "list", id: "a" },
      { entityName: "list", id: "b" },
      { entityName: "note", id: "n" },
    ]);

    // The oracle: the same commits, one by one, with the same ids.
    const reference = await setUp();
    await reference.commit({
      entityName: "list",
      id: "a",
      operation: { $pull: { items: { $eq: "x" } } },
    });
    await reference.commit({
      entityName: "list",
      id: "b",
      operation: { $push: { items: "x" } },
    });
    await reference.commit({
      entityName: "note",
      id: "n",
      operation: { $inc: { n: 1 } },
    });
    await reference.commit({
      entityName: "note",
      id: "n",
      operation: { $inc: { n: 2 } },
    });
    expect(client.getState()).toEqual(reference.getState());
    expect(client.entity("note", "n").get()).toEqual({
      id: "n",
      body: "",
      n: 3,
    });
  });

  it("applies a synchronous callback before returning", async () => {
    const client = await setUp();
    const pending = client.transaction(move);
    expect(client.entity("list", "b").get()!.items).toEqual(["x"]);
    await pending;
  });

  it("reads the in-transaction view with tx.get", async () => {
    const client = await setUp();
    await client.transaction((tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 5 } } });
      expect(tx.get("note", "n")).toEqual({ id: "n", body: "", n: 5 });
      // Not applied yet.
      expect(client.entity("note", "n").get()!.n).toBe(0);
      expect(tx.get("note", "missing")).toBeUndefined();
    });
  });

  it("applies nothing when the callback throws or rejects", async () => {
    const { store, counts } = countingStore();
    const client = await setUp({ store });
    const state = client.getState();
    const before = counts.notifications;
    const error = new Error("boom");
    await expect(
      client.transaction((tx) => {
        move(tx);
        throw error;
      })
    ).rejects.toBe(error);
    await expect(
      client.transaction(async (tx) => {
        move(tx);
        await flush(1);
        throw error;
      })
    ).rejects.toBe(error);
    expect(client.getState()).toBe(state);
    expect(counts.notifications).toBe(before);
  });

  it("a failing tx.commit records nothing; caught, the others are applied", async () => {
    const client = await setUp();
    const state = client.getState();
    await expect(
      client.transaction((tx) => {
        tx.commit({
          entityName: "list",
          id: "b",
          operation: { $push: { items: "y" } },
        });
        tx.commit({
          entityName: "list",
          id: "zz",
          operation: { $set: { items: [] } },
        });
      })
    ).rejects.toThrow(/No entity found/);
    expect(client.getState()).toBe(state);

    const result = await client.transaction((tx) => {
      tx.commit({
        entityName: "list",
        id: "b",
        operation: { $push: { items: "y" } },
      });
      expect(() =>
        tx.commit({
          entityName: "list",
          id: "zz",
          operation: { $set: { items: [] } },
        })
      ).toThrow(/No entity found/);
    });
    expect(result.commits).toHaveLength(1);
    expect(client.entity("list", "b").get()!.items).toEqual(["y"]);
  });

  it("closes tx once the callback has settled", async () => {
    const client = await setUp();
    let leaked: Transaction<TM> | undefined;
    await client.transaction((tx) => {
      leaked = tx;
    });
    expect(() =>
      leaked!.commit({
        entityName: "note",
        id: "n",
        operation: { $inc: { n: 1 } },
      })
    ).toThrow(/closed/);
    expect(() => leaked!.get("note", "n")).toThrow(/closed/);
  });

  it("SyncEngine.commitBatch with no commits writes nothing", async () => {
    const { store, counts } = countingStore();
    const client = await setUp({ store });
    const before = { ...counts };
    await (client as any).engine.commitBatch({ commits: [] });
    expect(counts).toEqual(before);
  });

  it("writes nothing for an empty transaction", async () => {
    const { store, counts } = countingStore();
    const client = await setUp({ store });
    const before = { ...counts };
    const result = await client.transaction(() => 1);
    expect(result).toEqual({ value: 1, commits: [], entities: [] });
    expect(counts).toEqual(before);
  });

  it("rejects the reserved push values before running the callback", async () => {
    const client = await setUp();
    let ran = false;
    for (const push of ["atomic", "perEntity", 1]) {
      await expect(
        client.transaction(
          () => {
            ran = true;
          },
          { push } as any
        )
      ).rejects.toThrow(RangeError);
    }
    expect(ran).toBe(false);
    await expect(
      client.transaction(() => undefined, { push: "none" })
    ).resolves.toBeDefined();
  });

  it("is refused (lineage) after a reset during an async callback", async () => {
    const { store, counts } = countingStore();
    const client = await setUp({ store });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pending = client.transaction(async (tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
      await gate;
    });
    client.reset();
    // Followed again with the same data: still another lineage.
    await client.useEntities(["note"]);
    await client.follow({
      entityName: "note",
      entity: { id: "n", body: "", n: 0 },
      versionId: "vn",
    });
    const state = client.getState();
    const notifications = counts.notifications;
    release();
    const error = await pending.catch((e) => e);
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect(error.reason).toBe("lineage");
    expect(isTransactionAbortedError(error)).toBe(true);
    expect(client.getState()).toBe(state);
    expect(counts.notifications).toBe(notifications);
  });

  it("tx throws the lineage abort once the lineage has changed (not a misleading error)", async () => {
    const client = await setUp();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let thrown: unknown;
    const pending = client.transaction(async (tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
      await gate;
      try {
        // The entity is gone after the reset.
        tx.commit({
          entityName: "note",
          id: "n",
          operation: { $inc: { n: 1 } },
        });
      } catch (e) {
        thrown = e;
        throw e;
      }
    });
    client.reset();
    release();
    await expect(pending).rejects.toBeInstanceOf(TransactionAbortedError);
    expect(thrown).toMatchObject({ reason: "lineage" });
  });

  it("is refused (lineage) when its first touch comes after a reset (the session check)", async () => {
    const client = await setUp();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pending = client.transaction(async (tx) => {
      // Nothing touched before the await: only the session tells.
      await gate;
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
    });
    client.reset();
    await client.useEntities(["note"]);
    await client.follow({
      entityName: "note",
      entity: { id: "n", body: "", n: 0 },
      versionId: "vn",
    });
    const state = client.getState();
    release();
    await expect(pending).rejects.toMatchObject({ reason: "lineage" });
    expect(client.getState()).toBe(state);
  });

  it("is refused (lineage) when a touched entity is followed again, not for an untouched one", async () => {
    const client = await setUp();
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    let pending = client.transaction(async (tx) => {
      tx.get("list", "a");
      await gate;
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
    });
    await client.follow({
      entityName: "list",
      entity: { id: "a", items: [] },
      versionId: "va2",
    });
    release();
    await expect(pending).rejects.toMatchObject({ reason: "lineage" });
    expect(client.entity("note", "n").get()!.n).toBe(0);

    gate = new Promise<void>((r) => (release = r));
    pending = client.transaction(async (tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
      await gate;
    });
    await client.follow({
      entityName: "list",
      entity: { id: "a", items: [] },
      versionId: "va3",
    });
    release();
    await pending;
    expect(client.entity("note", "n").get()!.n).toBe(1);
  });

  it("re-plans on the state at the end: a commit made meanwhile is kept", async () => {
    const client = await setUp();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pending = client.transaction(async (tx) => {
      tx.commit({
        entityName: "note",
        id: "n",
        operation: { $inc: { n: 10 } },
      });
      await gate;
    });
    await client.commit({
      entityName: "note",
      id: "n",
      operation: { $set: { body: "meanwhile" } },
    });
    release();
    await pending;
    const info = client.entity("note", "n").info()!;
    expect(info.head).toEqual({ id: "n", body: "meanwhile", n: 10 });
    expect(info.commits).toEqual([
      { $set: { body: "meanwhile" } },
      { $inc: { n: 10 } },
    ]);
    expect(info.commitIds).toEqual(["op-2", "op-1"]);
  });

  it("transactions are not nested: an inner one is independent", async () => {
    const client = await setUp();
    let inner: Promise<unknown> | undefined;
    await client.transaction((tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
      inner = client.transaction((tx2) => {
        tx2.commit({
          entityName: "note",
          id: "n",
          operation: { $set: { n: 10 } },
        });
      });
      // Applied already: the outer one is not.
      expect(client.entity("note", "n").get()!.n).toBe(10);
    });
    await inner;
    expect(client.entity("note", "n").get()!.n).toBe(11);
  });

  it("tells whether the batch landed when the writer throws", async () => {
    const inner = createLocalStore<TM>();
    let mode: "after" | "before" | undefined;
    const store: LocalStore<TM> = {
      getState: () => inner.getState(),
      subscribe: (l) => inner.subscribe(l),
      apply: (ops) => {
        if (mode === "before") throw new Error("before");
        const s = inner.apply(ops);
        if (mode === "after") throw new Error("after");
        return s;
      },
      reset: () => inner.reset(),
    };
    const client = await setUp({ store });
    mode = "after";
    const applied = await client.transaction(move).catch((e) => e);
    expect(applied).toBeInstanceOf(TransactionWriteError);
    expect(isTransactionWriteError(applied)).toBe(true);
    expect(applied.applied).toBe(true);
    expect(applied.cause).toEqual(new Error("after"));
    expect(client.entity("note", "n").get()!.n).toBe(3);

    // The landed batch is reported to the devtools as applied.
    const events: DevtoolsEvent[] = [];
    client.onDevtoolsEvent((e) => events.push(e));
    await client.transaction(move).catch(() => {});
    await flush();
    expect(
      events.filter((e) => e.type === "transaction").map((e: any) => e.phase)
    ).toEqual(["applied"]);
    events.length = 0;

    mode = "before";
    const notApplied = await client.transaction(move).catch((e) => e);
    expect(notApplied).toBeInstanceOf(TransactionWriteError);
    expect(notApplied.applied).toBe(false);
    expect(client.entity("note", "n").get()!.n).toBe(6);
    await flush();
    expect(events.filter((e) => e.type === "transaction")).toEqual([]);
  });

  it("saves one snapshot that holds the whole batch", async () => {
    const { store } = countingStore();
    const client = await setUp({ store });
    const seen: unknown[] = [];
    // A "crash" at any listener call sees what a saver would save.
    store.subscribe(() =>
      seen.push(toPersistedState(store.getState(), { session: false }))
    );
    const adapter = createInMemoryPersistenceAdapter();
    let saves = 0;
    const save = adapter.save.bind(adapter);
    adapter.save = async (snapshot) => {
      saves++;
      return save(snapshot);
    };
    const persistence = createPersistence<TM>({
      adapter,
      store: client.store,
      session: false,
      throttleMs: 0,
    });
    await client.transaction(move);
    await flush();
    await persistence.flush();
    expect(seen).toHaveLength(1);
    const saved = (await adapter.load()) as any;
    expect(saved.state.entities.note.n.commits).toHaveLength(2);
    expect(saved.state.entities.list.b.commits).toHaveLength(1);
    expect(saves).toBe(1);
    await persistence.stop();
  });

  it("emits one devtools event per batch, with the operations only under data", async () => {
    const client = await setUp();
    const events: DevtoolsEvent[] = [];
    client.onDevtoolsEvent((e) => events.push(e));
    await client.transaction(move);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const aborted = client.transaction(async (tx) => {
      tx.commit({ entityName: "note", id: "n", operation: { $inc: { n: 1 } } });
      await gate;
    });
    client.reset();
    release();
    await aborted.catch(() => {});
    await flush();
    const transactions = events.filter((e) => e.type === "transaction");
    expect(transactions).toEqual([
      {
        type: "transaction",
        phase: "applied",
        commits: [
          { entityName: "list", id: "a", operationId: "op-1" },
          { entityName: "list", id: "b", operationId: "op-2" },
          { entityName: "note", id: "n", operationId: "op-3" },
          { entityName: "note", id: "n", operationId: "op-4" },
        ],
        data: [
          { $pull: { items: { $eq: "x" } } },
          { $push: { items: "x" } },
          { $inc: { n: 1 } },
          { $inc: { n: 2 } },
        ],
      },
      expect.objectContaining({
        type: "transaction",
        phase: "aborted",
        reason: "lineage",
        commits: [{ entityName: "note", id: "n", operationId: "op-5" }],
      }),
    ]);
  });

  it("types tx with the TypeMap", async () => {
    const client = await setUp();
    const result = await client.transaction(async (tx) => {
      expectTypeOf(tx.get("note", "n")).toEqualTypeOf<Note | undefined>();
      expectTypeOf(
        tx.commit({ entityName: "note", id: "n", operation: {} })
      ).toEqualTypeOf<string>();
      const badName = "nope" as const;
      // @ts-expect-error: not an entity name of the TypeMap
      expect(tx.get(badName, "n")).toBeUndefined();
      const badCommit = { entityName: badName, id: "n", operation: {} };
      // @ts-expect-error: not an entity name of the TypeMap
      expect(() => tx.commit(badCommit)).toThrow();
      return 42 as const;
    });
    expectTypeOf(result).toEqualTypeOf<TransactionResult<TM, 42>>();
    expectTypeOf(result.commits[0].entityName).toEqualTypeOf<"list" | "note">();
  });
});

describe("SyncEngine.commitBatch (the data-level primitive)", () => {
  it("refuses an unfollowed entity or a repeated / present operation id (invalid), writing nothing", async () => {
    const client = await setUp();
    const engine = (client as any).engine;
    const state = client.getState();
    for (const commits of [
      [
        { entityName: "note", id: "n", operation: { $inc: { n: 1 } } },
        { entityName: "note", id: "gone", operation: { $inc: { n: 1 } } },
      ],
      [
        {
          entityName: "note",
          id: "n",
          operation: { $inc: { n: 1 } },
          operationId: "x",
        },
        {
          entityName: "list",
          id: "a",
          operation: { $set: { items: [] } },
          operationId: "x",
        },
      ],
      [{ entityName: "note", id: "n", operation: {}, operationId: "" }],
    ]) {
      const error = await engine
        .commitBatch({ commits })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TransactionAbortedError);
      expect(error.reason).toBe("invalid");
      expect(client.getState()).toBe(state);
    }
    await engine.commitBatch({
      commits: [
        { entityName: "note", id: "n", operation: {}, operationId: "y" },
      ],
    });
    await expect(
      engine.commitBatch({
        commits: [
          { entityName: "note", id: "n", operation: {}, operationId: "y" },
        ],
      })
    ).rejects.toMatchObject({ reason: "invalid" });
  });
});

describe("commitBatch: operation ids the server already applied", () => {
  it("refuses a caller-supplied id found in the confirmed-ids registry", async () => {
    const env = await createSyncServer({ respondWithOperationIds: true });
    const client = createClient<any>({ transport: env.controllable.client });
    await client.useEntities([ENTITY]);
    await client.follow({
      entityName: ENTITY,
      entity: env.inserted.entity,
      versionId: env.inserted.versionId,
    });
    const engine = (client as any).engine;
    const operationId = "caller-supplied-id-0000000000000000";
    await engine.commitBatch({
      commits: [
        {
          entityName: ENTITY,
          id: env.id,
          operation: { $inc: { n: 1 } },
          operationId,
        },
      ],
    });
    const pushed = client.push({ entityName: ENTITY, id: env.id });
    await flush();
    await env.take("push").deliver();
    await pushed;
    expect(client.getState().entities[ENTITY][env.id].commitIds).toEqual([]);
    const state = client.getState();
    const error = await engine
      .commitBatch({
        commits: [
          {
            entityName: ENTITY,
            id: env.id,
            operation: { $inc: { n: 1 } },
            operationId,
          },
        ],
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect(error.reason).toBe("invalid");
    expect(String(error.message)).toMatch(/already applied by the server/);
    expect(client.getState()).toBe(state);
  });
});

describe("transaction with a push in flight (real in-memory server)", () => {
  it("commits behind the sent commits; the push response keeps them", async () => {
    const env = await createSyncServer({ respondWithOperationIds: true });
    const client = createClient<any>({ transport: env.controllable.client });
    await client.useEntities([ENTITY]);
    await client.follow({
      entityName: ENTITY,
      entity: env.inserted.entity,
      versionId: env.inserted.versionId,
    });
    await client.commit({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 1 } },
    });
    const pushed = client.push({ entityName: ENTITY, id: env.id });
    await flush();
    const result = await client.transaction((tx: any) => {
      tx.commit({
        entityName: ENTITY,
        id: env.id,
        operation: { $inc: { n: 10 } },
      });
      tx.commit({
        entityName: ENTITY,
        id: env.id,
        operation: { $push: { tags: "t" } },
      });
    });
    await env.take("push").deliver();
    await pushed;
    const info = client.getState().entities[ENTITY][env.id];
    expect(info.commitIds).toEqual(result.commits.map((c) => c.operationId));
    expect(info.origin.n).toBe(1);
    expect(info.head).toMatchObject({ n: 11, tags: ["t"] });

    const pushedAgain = client.push({ entityName: ENTITY, id: env.id });
    await flush();
    await env.take("push").deliver();
    await pushedAgain;
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["t"] });
    expect(client.getState().entities[ENTITY][env.id].commits).toEqual([]);
  });
});
