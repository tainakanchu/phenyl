/**
 * The server's `detail.writeResult` mark, the verification of an unknown
 * push / delete by a pull, and `resolveUnknown` (ADR-0009), over the real
 * in-memory server (`./sync-env`) with a controllable transport.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  createInitialState,
  createLocalStore,
  isDeleteResultUnknownError,
  isNotAppliedError,
  isPushResultUnknownError,
  isServerError,
} from "../src";
import { createServerError, markWriteResult } from "@phenylene/utils";
import { createSyncServer, ENTITY, flush, networkFailed } from "./sync-env";

const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };
const TIMEOUT = 1000;

class DriverError extends Error {}

async function createEnv(
  options: Parameters<typeof createSyncServer>[0] & {
    requestTimeoutMs?: number;
    operationIdDedup?: "auto" | "off";
  } = {}
) {
  const { requestTimeoutMs, operationIdDedup, ...serverOptions } = options;
  const base = await createSyncServer(serverOptions);
  const client = createClient<any>({
    transport: base.controllable.client,
    requestTimeoutMs,
    operationIdDedup,
  });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const sent = (method: string) =>
    base.controllable.all.filter((c) => c.method === method).length;
  const pending = (method: string) =>
    base.controllable.pending.filter((c) => c.method === method).length;
  /** Delivers every pending call of `method` (in order) to the real server. */
  const deliverAll = async (method: string) => {
    while (pending(method) > 0) {
      await base.take(method).deliver();
      await flush();
    }
  };
  return { ...base, client, counter, sent, pending, deliverAll };
}

/** An unmarked InternalServer error (an older server). */
const internal = () => createServerError("Internal failure", "InternalServer");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the server's mark", () => {
  it("a single-op push whose write is refused by the database: failed, pushable again (n = 1)", async () => {
    const env = await createEnv();
    const db = env.dbClient.dbClient;
    const original = db.updateAndGet.bind(db);
    let thrown = false;
    db.updateAndGet = (async (command: any) => {
      if (!thrown) {
        thrown = true;
        // As @phenylene/mongodb marks an error with which the server answers.
        throw markWriteResult(new DriverError("refused"), "notApplied");
      }
      return original(command);
    }) as any;
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    expect((await outcome).status).toBe("failed");
    const { error } = env.client.getState();
    expect(isServerError(error)).toBe(true);
    expect(isNotAppliedError((await outcome).error)).toBe(true);
    expect(isPushResultUnknownError(error)).toBe(false);
    expect(env.sent("pull")).toBe(0);

    const retry = env.counter.push();
    await env.take("push").deliver();
    await retry;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("a single-op push whose write throws an unmarked driver error: unknown to the server, and verified by a pull", async () => {
    const env = await createEnv();
    vi.spyOn(env.dbClient.dbClient, "updateAndGet").mockRejectedValueOnce(
      new DriverError("connection reset")
    );
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    await flush();
    expect(env.sent("pull")).toBe(1);
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("failed");

    const retry = env.counter.push();
    await env.take("push").deliver();
    await retry;
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("authorize throwing a TypeError: failed, pushable again", async () => {
    let calls = 0;
    const env = await createEnv({
      definition: {
        authorize: (reqData: any) => {
          if (reqData.method === "push" && calls++ === 0) {
            throw new TypeError("cannot read properties of undefined");
          }
          return true;
        },
      },
    });
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    expect((await outcome).status).toBe("failed");
    expect(env.client.getState().error).toMatchObject({
      type: "InternalServer",
    });
    const retry = env.counter.push();
    await env.take("push").deliver();
    await retry;
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("a plain Error thrown by wrapExecution after the execution: unknown (not a not-applied BadRequest), blocked", async () => {
    let calls = 0;
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          const res = await execute(reqData, session);
          if (reqData.method === "push" && calls++ === 0) {
            throw new Error("after execution");
          }
          return res;
        },
      },
    });
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    const result = await outcome;
    expect(result.status).toBe("unknown");
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("a push that stops halfway and cannot be undone (no transactions): unknown, blocked (the pull finds another versionId)", async () => {
    const env = await createEnv();
    const db = env.dbClient.dbClient;
    (db as { attemptTransaction?: unknown }).attemptTransaction = undefined;
    const updateAndGet = db.updateAndGet.bind(db);
    let calls = 0;
    db.updateAndGet = (async (command: any) => {
      if (++calls > 1) throw new DriverError("write failed");
      return updateAndGet(command);
    }) as any;
    env.counter.commit(A);
    env.counter.commit(B);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("unknown");
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
  });
});

describe("an unmarked InternalServer (older server): verified by a pull", () => {
  for (const requestTimeoutMs of [TIMEOUT, undefined]) {
    it(`the pull finds the push's base versionId: not applied, unblocked, failed (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      env.counter.commit(A);
      const outcome = env.client.pushWithOutcome({
        entityName: ENTITY,
        id: env.id,
      });
      await flush();
      const [tag] = env.client.getState().network.requests;
      env.take("push").fail(internal());
      await flush();
      expect(env.pending("pull")).toBe(1);
      const pull = env.take("pull");
      expect(pull.payload.versionId).toBe(env.inserted.versionId);
      await pull.deliver();
      const result = await outcome;
      expect(result.status).toBe("failed");
      // Proved not applied by the pull: reported as such.
      expect(isNotAppliedError(result.error)).toBe(true);
      expect(result.error).toMatchObject({
        type: "InternalServer",
        at: "server",
      });
      expect(env.client.getState().error).toMatchObject({
        type: "InternalServer",
        actionTag: tag,
      });
      expect(env.client.getState().network.requests).toEqual([]);
      const retry = env.counter.push();
      await env.take("push").deliver();
      await retry;
      expect((await env.serverEntity()).n).toBe(1);
    });
  }

  it("the pull finds another versionId: stays unknown", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    const push = env.take("push");
    await push.executeOnServer();
    push.fail(internal());
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("unknown");
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("the verifying pull fails: stays unknown; a later pull of the entity verifies it", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    env.take("push").fail(internal());
    await flush();
    env.take("pull").fail(networkFailed());
    expect((await outcome).status).toBe("unknown");
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);

    const pull = env.counter.pull();
    await env.take("pull").deliver();
    await pull;
    expect(env.client.getState().error).toBeUndefined();
    const retry = env.counter.push();
    await env.take("push").deliver();
    await retry;
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("a timed-out push whose response is still outstanding is not unblocked by a pull", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    const pull = env.counter.pull();
    await env.take("pull").deliver();
    await pull;
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    // Its late InternalServer answer: verified by a pull.
    late.fail(internal());
    await flush();
    await env.deliverAll("pull");
    expect(env.client.getState().error).toMatchObject({
      type: "InternalServer",
    });
    const retry = env.counter.push();
    await env.take("push").deliver();
    await retry;
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("a malformed push response blocks (and is verified by a pull)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    const push = env.take("push");
    await push.executeOnServer();
    push.respondWith({ unexpected: true });
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("unknown");
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("an unknown delete", () => {
  it("verified by a pull: NotFound means deleted (unfollowed, confirmed)", async () => {
    const env = await createEnv();
    const outcome = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    const del = env.take("delete");
    await del.executeOnServer();
    del.fail(internal());
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("confirmed");
    expect(env.counter.info()).toBeUndefined();
    expect(env.client.getState().error).toBeUndefined();
  });

  it("verified by a pull: the entity with the same versionId means not deleted (failed, pushable)", async () => {
    const env = await createEnv();
    const outcome = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    env.take("delete").fail(internal());
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("failed");
    expect(isNotAppliedError((await outcome).error)).toBe(true);
    expect(env.counter.info()).toBeDefined();
    env.counter.commit(A);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("a later pull answering NotFound unfollows the entity", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    await flush();
    const call = env.take("delete");
    await call.executeOnServer();
    call.fail(internal());
    await flush();
    env.take("pull").fail(networkFailed());
    await del;
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    const pull = env.counter.pull();
    await env.take("pull").deliver();
    await pull;
    expect(env.counter.info()).toBeUndefined();
    expect(env.client.getState().error).toBeUndefined();
  });

  it("a later pull answering NotFound does not unfollow an entity followed again since the delete", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    await flush();
    const call = env.take("delete");
    await call.executeOnServer();
    call.fail(internal());
    await flush();
    env.take("pull").fail(networkFailed());
    await del;
    // Followed again (e.g. from a cached copy): a new lineage.
    await env.counter.follow(env.inserted.entity, env.inserted.versionId);
    env.counter.commit(A);
    const pull = env.counter.pull().then(
      () => "resolved",
      (e) => e
    );
    await env.take("pull").deliver();
    expect(await pull).toMatchObject({ type: "NotFound" });
    expect(env.counter.info()!.commits).toEqual([A]);
  });
});

/** Another client writes first: the client is behind the server. */
async function writeElsewhere(env: Awaited<ReturnType<typeof createEnv>>) {
  await env.server.push({
    entityName: ENTITY,
    id: env.id,
    operations: [{ $inc: { n: 100 } }],
    versionId: env.inserted.versionId,
  });
}

const forbidden = () => createServerError("Forbidden.", "Forbidden");

describe("wrapExecution failing without a write, the client behind the server: failed, not blocked", () => {
  it("Forbidden before the execution of the push: failed, pushable again", async () => {
    let forbid = false;
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          if (forbid && reqData.method === "push") {
            forbid = false;
            throw forbidden();
          }
          return execute(reqData, session);
        },
      },
    });
    await writeElsewhere(env);
    forbid = true;
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    await env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    const result = await outcome;
    expect(result.status).toBe("failed");
    expect(isNotAppliedError(result.error)).toBe(true);
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(false);
    const retry = env.counter.push();
    await flush();
    await env.deliverAll("push");
    await env.deliverAll("pull");
    await retry;
    expect((await env.serverEntity()).n).toBe(101);
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("Forbidden for the push and for every pull too: failed, pushable again", async () => {
    let forbidPush = false;
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          if (reqData.method === "pull") throw forbidden();
          if (forbidPush && reqData.method === "push") {
            forbidPush = false;
            throw forbidden();
          }
          return execute(reqData, session);
        },
      },
    });
    await writeElsewhere(env);
    forbidPush = true;
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    await env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("failed");
    const retry = env.counter.push();
    await flush();
    await env.deliverAll("push");
    await env.deliverAll("pull");
    await retry;
    expect((await env.serverEntity()).n).toBe(101);
  });

  it("a new Error re-thrown around a push that was not applied (notApplied): failed, pushable again", async () => {
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          try {
            return await execute(reqData, session);
          } catch (e: any) {
            throw new Error(`wrapped: ${e.message}`);
          }
        },
      },
    });
    await writeElsewhere(env);
    const db = env.dbClient.dbClient;
    const original = db.updateAndGet.bind(db);
    let thrown = false;
    db.updateAndGet = (async (command: any) => {
      if (!thrown) {
        thrown = true;
        // As @phenylene/mongodb marks an error with which the server answers.
        throw markWriteResult(new DriverError("refused"), "notApplied");
      }
      return original(command);
    }) as any;
    env.counter.commit(A);
    const outcome = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    await env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    const result = await outcome;
    expect(result.status).toBe("failed");
    expect(isNotAppliedError(result.error)).toBe(true);
    const retry = env.counter.push();
    await flush();
    await env.deliverAll("push");
    await env.deliverAll("pull");
    await retry;
    expect((await env.serverEntity()).n).toBe(101);
  });

  it("a forbidden delete: failed, the entity can be pushed", async () => {
    let forbid = false;
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          if (forbid && reqData.method === "delete") throw forbidden();
          return execute(reqData, session);
        },
      },
    });
    await writeElsewhere(env);
    forbid = true;
    const outcome = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    await env.take("delete").deliver();
    await flush();
    await env.deliverAll("pull");
    expect((await outcome).status).toBe("failed");
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(false);
    env.counter.commit(A);
    const push = env.counter.push();
    await flush();
    await env.deliverAll("push");
    await env.deliverAll("pull");
    await push;
    expect((await env.serverEntity()).n).toBe(101);
  });

  it("an unknown delete of a client behind: a pull finding the entity (another versionId) proves it not deleted", async () => {
    const env = await createEnv();
    await writeElsewhere(env);
    const outcome = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    env.take("delete").fail(internal());
    await flush();
    await env.deliverAll("pull");
    const result = await outcome;
    expect(result.status).toBe("failed");
    expect(isNotAppliedError(result.error)).toBe(true);
    expect(env.counter.info()).toBeDefined();
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(false);
  });

  it("an unknown delete: a malformed pull response proves nothing (stays unknown)", async () => {
    const env = await createEnv();
    const outcome = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await flush();
    env.take("delete").fail(internal());
    await flush();
    env.take("pull").respondWith({ unexpected: true });
    expect((await outcome).status).toBe("unknown");
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
  });

  it("wrapExecution failing while the push is still being written: not verified before the write, applied once (n = 1)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const env = await createEnv({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          if (first && reqData.method === "push") {
            first = false;
            // E.g. a timeout of the wrapper: it answers without waiting.
            void execute(reqData, session);
            throw createServerError("Timed out.", "InternalServer");
          }
          return execute(reqData, session);
        },
      },
    });
    const db = env.dbClient.dbClient;
    const original = db.updateAndGet.bind(db);
    let gated = true;
    db.updateAndGet = (async (command: any) => {
      // The lock of the first push waits for the gate.
      if (command.filter != null && gated) {
        gated = false;
        await gate;
      }
      return original(command);
    }) as any;
    env.counter.commit(A);
    const push = env.counter.push();
    await flush();
    const delivered = env.take("push").deliver();
    await flush();
    await env.deliverAll("pull");
    release();
    await delivered;
    await flush();
    await env.deliverAll("pull");
    await push;
    const again = env.counter.push();
    await flush();
    await env.deliverAll("push");
    await env.deliverAll("pull");
    await again;
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("resolveUnknown", () => {
  async function blocked(options: { operationIdDedup?: "auto" | "off" } = {}) {
    const env = await createEnv(options);
    env.counter.commit(A);
    const push = env.counter.push();
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(internal());
    await flush();
    await env.deliverAll("pull");
    await push;
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    return env;
  }

  it('"retry" without operation ids on the wire: the block and its error are cleared, the commits can be pushed again', async () => {
    // operationIdDedup "off": the behaviour before ADR-0012.
    const env = await blocked({ operationIdDedup: "off" });
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    expect(env.client.getState().error).toBeUndefined();
    expect(env.counter.info()!.commits).toEqual([A]);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    // The application accepted the risk: applied twice.
    expect((await env.serverEntity()).n).toBe(2);
  });

  it('"retry" with operation ids on the wire (ADR-0012): the commits pushed again are deduplicated by the server', async () => {
    const env = await blocked();
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    expect(env.client.getState().error).toBeUndefined();
    expect(env.counter.info()!.commits).toEqual([A]);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 1 });
  });

  it('"discard": the sent commits are dropped and the entity is pulled', async () => {
    const env = await blocked();
    env.counter.commit(B);
    const resolve = env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "discard"
    );
    await flush();
    await env.take("pull").deliver();
    await resolve;
    expect(env.client.getState().error).toBeUndefined();
    expect(env.counter.info()!.commits).toEqual([B]);
    expect(env.counter.get()!.n).toBe(11);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    expect((await env.serverEntity()).n).toBe(11);
  });

  it("a late success after resolveUnknown does not apply the commits twice", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    await late.deliver();
    await flush();
    await env.deliverAll("pull");
    // The late success confirmed the commit: it is not sent again (the
    // push removes it and pulls).
    const again = env.counter.push();
    await flush();
    await env.deliverAll("pull");
    await again;
    expect(env.sent("push")).toBe(1);
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()!.n).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it('"discard" with a late success still outstanding: the commit is applied once, not sent again', async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    const resolve = env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "discard"
    );
    await flush();
    await env.take("pull").deliver();
    await resolve;
    expect(env.counter.info()!.commits).toEqual([]);
    // The server applies it now: its late success is caught up by a pull.
    await late.deliver();
    await flush();
    await env.deliverAll("pull");
    expect(env.counter.get()!.n).toBe(1);
    expect(env.counter.info()!.commits).toEqual([]);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it('an unknown delete: "retry" unblocks the pushes', async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    env.take("delete");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await del;
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    expect(env.client.getState().error).toBeUndefined();
    env.counter.commit(A);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("resolveUnknown: legacy ids, nothing unknown", () => {
  it('"discard" removes every sent commit when legacy and trusted ids are mixed', async () => {
    const base = await createSyncServer();
    const store = createLocalStore<any>({
      ...createInitialState<any>(),
      entities: {
        [ENTITY]: {
          [base.id]: {
            origin: base.inserted.entity,
            versionId: base.inserted.versionId,
            commits: [A],
            head: { ...base.inserted.entity, n: 1 },
          },
        },
      },
    } as any);
    const client = createClient<any>({
      transport: base.controllable.client,
      store,
      requestTimeoutMs: TIMEOUT,
    });
    const counter = client.entity(ENTITY, base.id);
    // The persisted commit gets a legacy id, the new one a trusted id.
    counter.commit(B);
    expect(counter.info()!.commitIds![0]).toMatch(/^legacy-/);
    const push = counter.push();
    base.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    expect(isPushResultUnknownError(client.getState().error)).toBe(true);
    const resolve = client.resolveUnknown(
      { entityName: ENTITY, id: base.id },
      "discard"
    );
    await flush();
    await base.take("pull").deliver();
    await resolve;
    expect(counter.info()!.commits).toEqual([]);
  });

  it("with nothing unknown, the lineage is not renewed", async () => {
    const env = await createEnv();
    const engine = (env.client as any).engine;
    const before = engine.lineages.generationOf(ENTITY, env.id);
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    const discard = env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "discard"
    );
    await flush();
    expect(env.pending("pull")).toBe(0);
    await discard;
    expect(engine.lineages.generationOf(ENTITY, env.id)).toBe(before);
  });
});

describe("follow", () => {
  it("following the entity again clears its result-unknown error", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    env.counter.commit(A);
    const push = env.counter.push();
    env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    await env.counter.follow(fresh.entity, fresh.versionId);
    expect(env.client.getState().error).toBeUndefined();
  });

  it("followAll too", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    env.counter.commit(A);
    const push = env.counter.push();
    env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    await push;
    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    await env.client.followAll({
      entityName: ENTITY,
      entities: [fresh.entity],
      versionsById: { [env.id]: fresh.versionId },
    });
    expect(env.client.getState().error).toBeUndefined();
  });
});
