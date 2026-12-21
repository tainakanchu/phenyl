/**
 * `createSyncRecorder` over the real in-memory server
 * (`../../client/test/sync-env`), through `createClient` and the
 * Redux-backed client (`createReduxPhenylClient`): the sequences recorded
 * for push / pull / conflict / timeout / dedup / persistence, the
 * sanitization, the ring buffer and the export format.
 */
import { describe, expect, it } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
} from "redux";
import { createServerError } from "@phenylene/utils";
import {
  createClient,
  createInMemoryPersistenceAdapter,
  createPersistedClient,
  createPersistence,
} from "@phenylene/sync-client";
import { createRedux, createReduxPhenylClient } from "@phenylene/redux";
import {
  createSyncServer,
  ENTITY,
  flush,
  SyncEnvOptions,
} from "../../client/test/sync-env";
import { createSyncRecorder, SyncRecorderOptions, TimelineEntry } from "../src";

type FrontEnd = "client" | "reduxClient";
const FRONT_ENDS: FrontEnd[] = ["client", "reduxClient"];

async function createEnv(
  frontEnd: FrontEnd,
  options: SyncEnvOptions & {
    requestTimeoutMs?: number;
    recorder?: SyncRecorderOptions;
  } = {}
) {
  const base = await createSyncServer(options);
  const transport = base.controllable.client;
  let tags = 0;
  const createTag = () => `tag-${++tags}`;
  let client: any;
  if (frontEnd === "client") {
    client = createClient<any>({
      transport,
      requestTimeoutMs: options.requestTimeoutMs,
      createTag,
    });
  } else {
    const phenylRedux = createRedux<any>({
      client: transport,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    const store = createStore(
      combineReducers({
        phenyl: (state: any, action: AnyAction) =>
          phenylRedux.reducer(state, action as any),
      }),
      applyMiddleware(phenylRedux.middleware)
    );
    client = createReduxPhenylClient(store);
  }
  let clock = 1000;
  const recorder = createSyncRecorder(client, {
    now: () => clock,
    ...options.recorder,
  });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const ref = { entityName: ENTITY, id: base.id };
  const otherPush = async (operation: object) => {
    await base.server.push({
      ...ref,
      versionId: await base.serverVersionId(),
      operations: [operation],
    });
  };
  const tick = (ms: number) => {
    clock += ms;
  };
  return { ...base, client, counter, recorder, ref, otherPush, tick };
}

/** `[type, phase / change / kind]` of each entry, for comparing sequences. */
function shape(events: readonly TimelineEntry[]): string[] {
  return events.map((e) => {
    const detail =
      e.type === "operation"
        ? `${e.operation}:${e.phase}`
        : e.type === "request"
          ? `${e.method}:${e.phase}`
          : e.type === "unknownBlock"
            ? e.change
            : e.type === "sync"
              ? e.event.kind
              : e.type === "outcome"
                ? e.status
                : e.type === "persistence"
                  ? `${e.action}:${e.phase}`
                  : e.type === "transaction"
                    ? e.phase
                    : "";
    return detail ? `${e.type} ${detail}` : e.type;
  });
}

const A = { $inc: { n: 1 } };

/** Delivers every request until `op` settles. */
async function drain(
  env: { controllable: { pending: any[] }; take: any },
  op: Promise<unknown>
) {
  let done = false;
  const settled = op.finally(() => {
    done = true;
  });
  for (let i = 0; i < 20 && !done; i++) {
    await flush();
    if (env.controllable.pending.length > 0) await env.take().deliver();
  }
  await settled;
  await flush();
}

describe.each(FRONT_ENDS)("createSyncRecorder (%s)", (frontEnd) => {
  it("follow, then a push confirmed by the server", async () => {
    const env = await createEnv(frontEnd, { respondWithOperationIds: true });
    await env.counter.commit(A);
    const pushing = env.client.pushWithOutcome(env.ref);
    await flush();
    env.tick(5);
    await env.take("push").deliver();
    const outcome = await pushing;
    await flush();
    const events = env.recorder.getEvents();
    expect(shape(events)).toEqual([
      "lineage",
      "operation push:start",
      "operation push:run",
      "request push:sent",
      "request push:settled",
      "outcome confirmed",
      "registry",
      "operation push:end",
    ]);
    const sent = events[3] as any;
    const settled = events[4] as any;
    expect(sent).toMatchObject({
      entityName: ENTITY,
      id: env.id,
      tag: outcome.tag,
      operationCount: 1,
      operationIdsSent: true,
      baseVersionId: env.inserted.versionId,
    });
    expect(sent).not.toHaveProperty("data");
    expect(settled).toMatchObject({
      requestId: sent.requestId,
      ok: true,
      durationMs: 5,
      result: {
        appliedOperationIds: sent.operationIds,
        duplicateOperationIds: [],
      },
    });
    expect(settled).not.toHaveProperty("data");
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(env.recorder.getEntities()).toEqual([
      {
        entityName: ENTITY,
        id: env.id,
        versionId: await env.serverVersionId(),
        commitCount: 0,
        commitIds: [],
        unreachedCommitCounts: [],
        inFlight: false,
        unknownBlocks: [],
        conflicts: [],
      },
    ]);
  });

  it("a pull queued behind a push waits for it", async () => {
    const env = await createEnv(frontEnd);
    await env.counter.commit(A);
    const pushing = env.counter.push();
    const pulling = env.counter.pull();
    await flush();
    env.tick(7);
    await env.take("push").deliver();
    await flush();
    await env.take("pull").deliver();
    await Promise.all([pushing, pulling]);
    await flush();
    const events = env.recorder
      .getEvents()
      .filter((e) => e.type === "operation" || e.type === "request");
    expect(shape(events)).toEqual([
      "operation push:start",
      "operation push:run",
      "request push:sent",
      "operation pull:start",
      "request push:settled",
      "operation push:end",
      "operation pull:run",
      "request pull:sent",
      "request pull:settled",
      "operation pull:end",
    ]);
    const pullStart = events[3] as any;
    const pullRun = events[6] as any;
    expect(pullStart.queued).toBe(true);
    expect(pullRun.waitedMs).toBe(7);
    expect((events[0] as any).queued).toBe(false);
  });

  it("a push over another client's change of the same path: samePath, in order with the requests", async () => {
    const env = await createEnv(frontEnd);
    await env.otherPush({ $set: { n: 5 } });
    await env.counter.commit({ $set: { n: 7 } });
    const pushing = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await pushing;
    await flush();
    const events = env.recorder.getEvents();
    const types = shape(events);
    const settled = types.indexOf("request push:settled");
    const conflict = types.indexOf("sync samePath");
    expect(settled).toBeGreaterThan(-1);
    expect(conflict).toBeGreaterThan(settled);
    expect(conflict).toBeLessThan(types.indexOf("operation push:end"));
    expect((events[conflict] as any).event).toMatchObject({
      kind: "samePath",
      source: "push",
      paths: ["n"],
    });
    expect(env.recorder.getEntities()[0].conflicts).toEqual(["samePath"]);
  });

  it("a push that times out: timeout, unknown block, then the late response clears it", async () => {
    const env = await createEnv(frontEnd, { requestTimeoutMs: 20 });
    await env.counter.commit(A);
    const pushing = env.counter.push();
    await flush();
    const call = env.take("push");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await pushing;
    await flush();
    expect(env.recorder.getEntities()[0].unknownBlocks).toMatchObject([
      { kind: "push", answered: false, sentCommitCount: 1 },
    ]);
    await call.deliver();
    await flush();
    const types = shape(env.recorder.getEvents());
    expect(types).toEqual(
      expect.arrayContaining([
        "request push:timeout",
        "unknownBlock set",
        "sync unknown",
        "request push:settled",
        "unknownBlock cleared",
      ])
    );
    expect(types.indexOf("request push:timeout")).toBeLessThan(
      types.indexOf("unknownBlock set")
    );
    expect(types.indexOf("request push:settled")).toBeGreaterThan(
      types.indexOf("operation push:end")
    );
    expect(types.indexOf("unknownBlock cleared")).toBeGreaterThan(
      types.indexOf("request push:settled")
    );
    const timeout = env.recorder
      .getEvents()
      .find((e) => e.type === "request" && e.phase === "timeout") as any;
    expect(timeout.timeoutMs).toBe(20);
    expect(env.recorder.getEntities()[0].unknownBlocks).toEqual([]);
    // The library's own errors keep their classification, not their text.
    const unknownEvent = env.recorder
      .getEvents()
      .find((e) => e.type === "sync" && e.event.kind === "unknown") as any;
    expect(unknownEvent.event.error).toMatchObject({
      kind: "pushResultUnknown",
    });
    expect(unknownEvent.event.error).not.toHaveProperty("message");
  });

  it("deduplication: a push of unknown result resent and reported as duplicate", async () => {
    const env = await createEnv(frontEnd, { respondWithOperationIds: true });
    // A first push proves that the server deduplicates (ADR-0012).
    await env.counter.commit(A);
    const first = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await first;
    // The second is applied, but its result is unknown.
    await env.counter.commit(A);
    const second = env.counter.push();
    await flush();
    const lost = env.take("push");
    await lost.executeOnServer();
    lost.fail(createServerError("lost", "InternalServer"));
    await drain(env, second);
    const ids = env.client.getState().entities[ENTITY][env.id].commitIds;
    expect(env.recorder.getEntities()[0].unknownBlocks).toMatchObject([
      { kind: "push", answered: true, operationIds: ids },
    ]);
    env.recorder.clear();
    await drain(env, env.counter.push());
    const events = env.recorder.getEvents();
    const settled = events.find(
      (e) => e.type === "request" && e.phase === "settled"
    ) as any;
    expect(settled.result).toMatchObject({
      appliedOperationIds: [],
      duplicateOperationIds: ids,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "unknownBlock",
        change: "cleared",
        resolvedByResend: true,
        operationIds: ids,
      })
    );
    expect(env.recorder.getEntities()[0].unknownBlocks).toEqual([]);
    expect((await env.serverEntity()).n).toBe(2);
  });

  it("a failed push: the error is summarized with its writeResult mark, no detail", async () => {
    const env = await createEnv(frontEnd);
    await env.counter.commit(A);
    const pushing = env.counter.push();
    await flush();
    const error: any = createServerError("forbidden here", "Forbidden");
    error.detail = { secret: "canary-detail" };
    env.take("push").fail(error);
    await pushing;
    await flush();
    const settled = env.recorder
      .getEvents()
      .find((e) => e.type === "request" && e.phase === "settled") as any;
    expect(settled).toMatchObject({
      ok: false,
      error: { type: "Forbidden", at: "server" },
    });
    expect(JSON.stringify(env.recorder.export())).not.toContain("canary");
    // The server's message text only with includeData (request, outcome,
    // sync event, state.error).
    expect(JSON.stringify(env.recorder.export())).not.toContain(
      "forbidden here"
    );
    expect(shape(env.recorder.getEvents())).toContain("sync unauthorized");
    expect(env.recorder.getState().error).toEqual({
      type: "Forbidden",
      at: "server",
      actionTag: expect.any(String),
    });
  });

  it("a failed push with includeData: the message is kept", async () => {
    const env = await createEnv(frontEnd, { recorder: { includeData: true } });
    await env.counter.commit(A);
    const pushing = env.counter.push();
    await flush();
    env.take("push").fail(createServerError("forbidden here", "Forbidden"));
    await pushing;
    await flush();
    const settled = env.recorder
      .getEvents()
      .find((e) => e.type === "request" && e.phase === "settled") as any;
    expect(settled.error).toMatchObject({ message: "forbidden here" });
    expect(env.recorder.getState().error).toMatchObject({
      message: "forbidden here",
    });
  });
});

describe("createSyncRecorder: sanitization", () => {
  it.each(FRONT_ENDS)(
    "%s: no session id, credentials or entity data by default; only data with includeData",
    async (frontEnd) => {
      for (const includeData of [false, true]) {
        const env = await createEnv(frontEnd, {
          recorder: { includeData },
        });
        const loggingIn = env.client.login({
          entityName: "user",
          credentials: { email: "canary-credential" },
        });
        await flush();
        env.take("login").respondWith({
          ok: 1,
          session: { id: "canary-session", entityName: "user", userId: "u" },
          user: undefined,
          versionId: null,
        });
        await loggingIn;
        await env.counter.commit({ $set: { tags: ["canary-body"] } });
        const pushing = env.counter.push();
        await flush();
        await env.take("push").deliver();
        await pushing;
        await flush();
        expect(env.client.getState().session.id).toBe("canary-session");
        const exported = JSON.stringify(env.recorder.export());
        expect(exported).not.toContain("canary-session");
        expect(exported).not.toContain("canary-credential");
        if (includeData) expect(exported).toContain("canary-body");
        else expect(exported).not.toContain("canary-body");
        expect(env.recorder.getState().hasSession).toBe(true);
      }
    }
  );

  it.each(FRONT_ENDS)(
    "%s: a local transaction is one event; its operations only with includeData (ADR-0020)",
    async (frontEnd) => {
      for (const includeData of [false, true]) {
        const env = await createEnv(frontEnd, { recorder: { includeData } });
        const result = await env.client.transaction((tx: any) => {
          tx.commit({
            ...env.ref,
            operation: { $set: { tags: ["canary-tx"] } },
          });
          tx.commit({ ...env.ref, operation: A });
        });
        await flush();
        const entries = env.recorder
          .getEvents()
          .filter((e) => e.type === "transaction");
        expect(entries).toEqual([
          expect.objectContaining({
            type: "transaction",
            phase: "applied",
            commits: result.commits,
          }),
        ]);
        const exported = JSON.stringify(env.recorder.export());
        if (includeData) expect(exported).toContain("canary-tx");
        else expect(exported).not.toContain("canary-tx");
      }
    }
  );

  it("recorded data is a copy: later changes do not reach the timeline", async () => {
    const env = await createEnv("client", { recorder: { includeData: true } });
    await env.counter.commit(A);
    const pushing = env.counter.push();
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.release();
    await pushing;
    await flush();
    const sent = env.recorder
      .getEvents()
      .find((e) => e.type === "request" && e.phase === "sent") as any;
    expect(sent.data).toEqual({ operations: [{ $inc: { n: 1 } }] });
    call.payload.operations[0].$inc.n = 999;
    expect(sent.data).toEqual({ operations: [{ $inc: { n: 1 } }] });
  });
});

describe("createSyncRecorder: ring buffer, snapshots, export", () => {
  it("keeps the last `limit` entries and counts the dropped ones", async () => {
    const env = await createEnv("client", { recorder: { limit: 3 } });
    for (let i = 0; i < 3; i++) {
      const pulling = env.counter.pull();
      await flush();
      await env.take("pull").deliver();
      await pulling;
      await flush();
    }
    const events = env.recorder.getEvents();
    expect(events).toHaveLength(3);
    // follow (1) + 3 pulls x 5 events
    expect(events.map((e) => e.seq)).toEqual([14, 15, 16]);
    expect(env.recorder.export().droppedCount).toBe(13);
  });

  it("getEvents / getEntities return the same frozen array until a change", async () => {
    const env = await createEnv("client");
    const events = env.recorder.getEvents();
    const entities = env.recorder.getEntities();
    expect(Object.isFrozen(events)).toBe(true);
    expect(env.recorder.getEvents()).toBe(events);
    expect(env.recorder.getEntities()).toBe(entities);
    await env.counter.commit(A);
    expect(env.recorder.getEvents()).toBe(events);
    expect(env.recorder.getEntities()).not.toBe(entities);
    expect(env.recorder.getEntities()[0].commitCount).toBe(1);
    const pulling = env.counter.pull();
    await flush();
    expect(env.recorder.getEvents()).not.toBe(events);
    await env.take("pull").deliver();
    await pulling;
  });

  it("subscribe, clear (sequence numbers go on), dispose", async () => {
    const env = await createEnv("client");
    let calls = 0;
    const unsubscribe = env.recorder.subscribe(() => calls++);
    env.recorder.clear();
    expect(env.recorder.getEvents()).toEqual([]);
    expect(calls).toBe(1);
    const pulling = env.counter.pull();
    await flush();
    await env.take("pull").deliver();
    await pulling;
    await flush();
    expect(env.recorder.getEvents()[0].seq).toBe(2);
    expect(calls).toBeGreaterThan(1);
    unsubscribe();
    env.recorder.dispose();
    const before = env.recorder.getEvents();
    const again = env.counter.pull();
    await flush();
    await env.take("pull").deliver();
    await again;
    await flush();
    expect(env.recorder.getEvents()).toBe(before);
  });

  it("export: format 1, JSON round trip", async () => {
    const env = await createEnv("client");
    await env.counter.commit(A);
    const exported = env.recorder.export();
    expect(exported).toMatchObject({
      format: 1,
      exportedAt: new Date(1000).toISOString(),
      limit: 500,
      includeData: false,
      droppedCount: 0,
      state: {
        entities: { [ENTITY]: { [env.id]: { commitCount: 1 } } },
        unreachedCommits: [],
        network: { requests: 0, isOnline: true },
        hasSession: false,
      },
      snapshot: { unknownBlocks: [], inFlight: [], serverDeduplicates: false },
    });
    expect(Object.keys(exported).sort()).toEqual(
      [
        "droppedCount",
        "entities",
        "events",
        "exportedAt",
        "format",
        "includeData",
        "limit",
        "snapshot",
        "state",
      ].sort()
    );
    expect(JSON.parse(JSON.stringify(exported))).toEqual(exported);
  });

  it("rejects a limit that is not a positive integer", () => {
    const client = createClient<any>({ transport: {} as any });
    expect(() => createSyncRecorder(client, { limit: 0 })).toThrow(RangeError);
    expect(() => createSyncRecorder(client, { limit: 1.5 })).toThrow(
      RangeError
    );
  });

  it("an older client without onDevtoolsEvent: only its sync events", () => {
    const listeners: ((event: any) => void)[] = [];
    const recorder = createSyncRecorder({
      getState: () => ({
        entities: {},
        unreachedCommits: [],
        network: { requests: [], isOnline: true },
      }),
      subscribe: () => () => {},
      onSyncEvent: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    });
    listeners[0]({
      kind: "deleted",
      entityName: "e",
      id: "1",
      source: "pull",
      resolutions: [],
    });
    expect(shape(recorder.getEvents())).toEqual(["sync deleted"]);
  });
});

describe("createSyncRecorder: persistence", () => {
  it("records saves and the restore report (without the dropped values)", async () => {
    const env = await createSyncServer();
    const adapter = createInMemoryPersistenceAdapter({
      format: 1,
      state: {
        entities: {
          [ENTITY]: { bad: { origin: "canary-dropped", versionId: 42 } },
        },
        unreachedCommits: [],
      },
    });
    const { client, persistence, report } = await createPersistedClient<any>({
      transport: env.controllable.client,
      persistence: { adapter, session: false, throttleMs: 0 },
    });
    expect(report.status).toBe("repaired");
    const recorder = createSyncRecorder(client, {
      persistence,
      restoreReport: report,
      now: () => 0,
    });
    await client.useEntities([ENTITY]);
    await client.follow({
      entityName: ENTITY,
      entity: env.inserted.entity,
      versionId: env.inserted.versionId,
    } as any);
    await persistence.flush();
    await flush();
    const types = shape(recorder.getEvents());
    expect(types[0]).toBe("restore");
    expect(types).toEqual(
      expect.arrayContaining([
        "persistence save:start",
        "persistence save:done",
      ])
    );
    const restore = recorder.getEvents()[0] as any;
    expect(restore).toMatchObject({ status: "repaired", format: 1 });
    expect(restore.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(recorder.export())).not.toContain("canary-dropped");
    await persistence.stop();
  });

  it("a failed save", async () => {
    const env = await createSyncServer();
    const client = createClient<any>({ transport: env.controllable.client });
    const adapter = createInMemoryPersistenceAdapter();
    adapter.save = async () => {
      throw new Error("quota exceeded");
    };
    const persistence = createPersistence<any>({
      adapter,
      store: client.store,
      session: false,
      throttleMs: 0,
      onError: () => {},
    });
    const recorder = createSyncRecorder(client, { persistence });
    await client.useEntities([ENTITY]);
    await persistence.flush();
    await flush();
    expect(recorder.getEvents()).toContainEqual(
      expect.objectContaining({
        type: "persistence",
        action: "save",
        phase: "failed",
        error: {},
      })
    );
    expect(JSON.stringify(recorder.export())).not.toContain("quota exceeded");
    await persistence.stop();
  });
});
