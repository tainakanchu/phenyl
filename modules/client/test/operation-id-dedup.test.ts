/**
 * Operation ids on the wire (ADR-0012): `@phenylene/sync-client` sends the trusted
 * operation ids of a push as `PushCommand.operationIds`, and, once the
 * server has proven that it deduplicates (`appliedOperationIds` in a push
 * result), resends a push of unknown result instead of blocking the entity.
 * Over the real in-memory server (`./sync-env`) with a controllable
 * transport; "old server": the same server behind a transport that drops
 * `operationIds` (a server that ignores the field).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  createLocalStore,
  PUSH_RESULT_UNKNOWN_ERROR_PREFIX,
  isNotAppliedError,
} from "../src";
import { createServerError, markWriteResult } from "@phenylene/utils";
import PhenylRestApi from "@phenylene/rest-api";
import {
  createControllableClient,
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
} from "./sync-env";

const TIMEOUT = 1000;
const A = { $inc: { n: 1 }, $push: { tags: "a" } };
const B = { $inc: { n: 10 }, $push: { tags: "b" } };
const C = { $inc: { n: 100 }, $push: { tags: "c" } };

/** A server that does not know `operationIds` (it never sees them). */
function oldServer(server: any) {
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "push") {
        return (command: any) => {
          const withoutIds = { ...command };
          delete withoutIds.operationIds;
          return target.push(withoutIds);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function createEnv(
  options: {
    old?: boolean;
    requestTimeoutMs?: number;
    operationIdDedup?: "auto" | "off" | "on";
    createOperationId?: () => string;
    respondWithOperationIds?: boolean;
  } = {}
) {
  const base = await createSyncServer({
    respondWithOperationIds: options.respondWithOperationIds,
  });
  const controllable = options.old
    ? createControllableClient(oldServer(base.server))
    : base.controllable;
  const client = createClient<any>({
    transport: controllable.client,
    requestTimeoutMs: options.requestTimeoutMs,
    operationIdDedup: options.operationIdDedup,
    createOperationId: options.createOperationId,
  });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const pushes = () =>
    controllable.all.filter((c) => c.method === "push").map((c) => c.payload);
  const ref = { entityName: ENTITY, id: base.id };
  return {
    ...base,
    controllable,
    take: controllable.take,
    client,
    counter,
    pushes,
    ref,
  };
}

type Env = Awaited<ReturnType<typeof createEnv>>;

/** A push the client sends and the server answers (proves dedup when it does). */
async function pushDelivered(env: Env, op: object) {
  const push = env.client.commitAndPush({ ...env.ref, operation: op });
  await flush();
  await env.take("push").deliver();
  await push;
}

async function timeOut() {
  vi.advanceTimersByTime(TIMEOUT);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("which pushes carry operationIds", () => {
  it("a push of commits with trusted ids sends them, in order", async () => {
    const env = await createEnv();
    await env.counter.commit(A);
    await env.counter.commit(B);
    const ids = env.counter.info()!.commitIds;
    const push = env.counter.push();
    await flush();
    expect(env.pushes()[0].operationIds).toEqual(ids);
    await env.take("push").deliver();
    await push;
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
  });

  it("pushAndCommit: the extra operation has its own id", async () => {
    const env = await createEnv();
    await env.counter.commit(A);
    const [commitId] = env.counter.info()!.commitIds!;
    const push = env.client.pushAndCommit({ ...env.ref, operation: B });
    await flush();
    const { operationIds, operations } = env.pushes()[0];
    expect(operations).toEqual([A, B]);
    expect(operationIds).toHaveLength(2);
    expect(operationIds[0]).toBe(commitId);
    expect(operationIds[1]).not.toBe(commitId);
    expect(typeof operationIds[1]).toBe("string");
    await env.take("push").deliver();
    await push;
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 11 });
  });

  it("no ids when a commit has a legacy id (all or nothing)", async () => {
    const base = await createSyncServer();
    const store = createLocalStore<any>({
      entities: {
        [ENTITY]: {
          [base.id]: {
            origin: base.inserted.entity,
            versionId: base.inserted.versionId,
            commits: [A],
            head: { ...base.inserted.entity, n: 1, tags: ["a"] },
          },
        },
      },
      network: { requests: [], isOnline: true },
      unreachedCommits: [],
    } as any);
    const client = createClient<any>({
      transport: base.controllable.client,
      store,
    });
    const counter = client.entity(ENTITY, base.id);
    await counter.commit(B);
    expect(counter.info()!.commitIds![0].startsWith("legacy-")).toBe(true);
    const push = counter.push();
    await flush();
    expect(base.controllable.all[0].payload).not.toHaveProperty("operationIds");
    await base.take("push").deliver();
    await push;
  });

  it('operationIdDedup "off": no ids', async () => {
    const env = await createEnv({ operationIdDedup: "off" });
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    expect(env.pushes()[0]).not.toHaveProperty("operationIds");
    await env.take("push").deliver();
    await push;
  });

  it('a custom createOperationId: no ids unless operationIdDedup is "on"', async () => {
    let n = 0;
    const auto = await createEnv({ createOperationId: () => `op${++n}` });
    const p1 = auto.client.commitAndPush({ ...auto.ref, operation: A });
    await flush();
    expect(auto.pushes()[0]).not.toHaveProperty("operationIds");
    await auto.take("push").deliver();
    await p1;
    const on = await createEnv({
      createOperationId: () => `op${++n}`,
      operationIdDedup: "on",
    });
    const p2 = on.client.commitAndPush({ ...on.ref, operation: A });
    await flush();
    expect(on.pushes()[0].operationIds).toEqual([`op${n}`]);
    await on.take("push").deliver();
    await p2;
  });

  it("no Web Crypto (only the Math.random fallback): no ids", async () => {
    vi.stubGlobal("crypto", undefined);
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    expect(env.counter.info()!.commitIds).toHaveLength(1);
    expect(env.pushes()[0]).not.toHaveProperty("operationIds");
    await env.take("push").deliver();
    await push;
  });

  it('ids made by the Math.random fallback are not sent later by an engine with Web Crypto ("auto"); "on" sends them', async () => {
    vi.stubGlobal("crypto", undefined);
    const env = await createEnv();
    await env.counter.commit(A);
    const [weakId] = env.counter.info()!.commitIds!;
    vi.unstubAllGlobals();
    // E.g. the LocalState persisted by an app version without Web Crypto.
    const saved = JSON.parse(JSON.stringify(env.client.getState()));
    for (const operationIdDedup of ["auto", "on"] as const) {
      const controllable = createControllableClient(env.server);
      const restarted = createClient<any>({
        transport: controllable.client,
        store: createLocalStore<any>(saved),
        operationIdDedup,
      });
      const again = restarted.entity(ENTITY, env.id).push();
      await flush();
      const call = controllable.take("push");
      if (operationIdDedup === "auto") {
        expect(call.payload).not.toHaveProperty("operationIds");
      } else {
        expect(call.payload.operationIds).toEqual([weakId]);
      }
      call.fail(networkFailed());
      await again;
    }
  });
});

describe("lost after apply (H7) with a deduplicating server", () => {
  it("NetworkFailed after the server applied: repush resends the same ids, applied once", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;
    expect(env.client.getState().unreachedCommits).toHaveLength(1);

    const repush = env.client.repush();
    await flush();
    expect(env.pushes()[1].operationIds).toEqual(env.pushes()[0].operationIds);
    await env.take("push").deliver();
    await repush;
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 1, tags: ["a"] });
    expect(env.client.getState().unreachedCommits).toEqual([]);
  });

  it("after an app restart (a new client over a JSON copy of the LocalState): applied once", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;

    const saved = JSON.parse(JSON.stringify(env.client.getState()));
    const controllable = createControllableClient(env.server);
    const restarted = createClient<any>({
      transport: controllable.client,
      store: createLocalStore<any>(saved),
    });
    const counter = restarted.entity(ENTITY, env.id);
    const again = counter.push();
    await flush();
    await controllable.take("push").deliver();
    await again;
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(counter.info()!.commits).toEqual([]);
    expect(counter.get()).toMatchObject({ n: 1, tags: ["a"] });
    // No new error (the NetworkFailed of the first client was saved).
    expect(restarted.getState().error).toEqual(saved.error);
    expect(restarted.getState().unreachedCommits).toEqual([]);
  });

  it("partially applied: a resend with a new commit applies only the new one", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;
    await env.counter.commit(B);
    const again = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await again;
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.counter.get()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("a resend whose first operations are skipped and whose rest is refused: failed, but the commits stay as they are, and the next push applies each once", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;
    env.counter.commit(B);

    // The server skips A, which it has, and the database refuses B.
    vi.spyOn(env.dbClient.dbClient, "updateAndGet").mockRejectedValueOnce(
      markWriteResult(new Error("refused"), "notApplied")
    );
    const outcome = env.client.pushWithOutcome(env.ref);
    await flush();
    await env.take("push").deliver();
    // About this request, not about A (ADR-0012).
    expect(isNotAppliedError((await outcome).error)).toBe(true);
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.info()!.commits).toHaveLength(2);

    const retry = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await retry;
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 11, tags: ["a", "b"] });
  });
});

describe("the server's refusal of a deduplication (BadRequest marked unknown)", () => {
  it("is verified by a pull like any unknown answer: nothing was applied by it, the commits stay", async () => {
    const env = await createEnv();
    await pushDelivered(env, A);
    const [appliedId] = env.pushes()[0].operationIds;
    await env.counter.commit(B);
    const outcome = env.client.pushWithOutcome(env.ref);
    await flush();
    const call = env.take("push");
    // What the server answers when an applied id comes after a new one.
    const refusal = await env.server
      .push({
        ...call.payload,
        operations: [B, A],
        operationIds: [call.payload.operationIds[0], appliedId],
      })
      .catch((e: unknown) => e);
    expect(refusal).toMatchObject({ type: "BadRequest" });
    call.fail(refusal);
    await flush();
    // The verifying pull finds the base versionId: not applied by it.
    await env.take("pull").deliver();
    expect(await outcome).toMatchObject({ status: "failed" });
    expect(env.counter.info()!.commits).toEqual([B]);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
  });
  it("after a verified refusal, resolveUnknown has nothing to discard; following the entity again drops the commits", async () => {
    const env = await createEnv();
    await pushDelivered(env, A);
    const [appliedId] = env.pushes()[0].operationIds;
    await env.counter.commit(B);
    const outcome = env.client.pushWithOutcome(env.ref);
    await flush();
    const call = env.take("push");
    const refusal = await env.server
      .push({
        ...call.payload,
        operations: [B, A],
        operationIds: [call.payload.operationIds[0], appliedId],
      })
      .catch((e: unknown) => e);
    call.fail(refusal);
    await flush();
    await env.take("pull").deliver();
    expect(await outcome).toMatchObject({ status: "failed" });
    // Verified as not applied: nothing unknown is left, so resolveUnknown
    // ("discard") has nothing to discard.
    await env.client.resolveUnknown(env.ref, "discard");
    expect(env.counter.info()!.commits).toEqual([B]);
    // Following the entity again drops the commits.
    const { entity, versionId } = await env.server.get({
      entityName: ENTITY,
      id: env.id,
    });
    await env.counter.follow(entity, versionId);
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 1, tags: ["a"] });
  });
});

describe("a push of unknown result", () => {
  async function timedOutPush(env: Env, op: object) {
    const push = env.client.commitAndPush({ ...env.ref, operation: op });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    await timeOut();
    await push;
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    return call;
  }

  it("with proven dedup: the next push resends it with the same ids and resolves it (applied once)", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    const original = await timedOutPush(env, B);
    const outcome = env.client.pushWithOutcome(env.ref);
    await flush();
    const resent = env.pushes()[2];
    expect(resent.operationIds).toEqual(env.pushes()[1].operationIds);
    await env.take("push").deliver();
    expect(await outcome).toMatchObject({ status: "confirmed" });
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.counter.get()).toMatchObject({ n: 11 });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.client.getState().error).toBeFalsy();
    // The late response of the original changes nothing.
    original.release();
    await flush();
    expect(env.client.getState().error).toBeFalsy();
    expect(env.counter.get()).toMatchObject({ n: 11 });
    // Not blocked any more.
    await pushDelivered(env, C);
    expect(await env.serverEntity()).toMatchObject({ n: 111 });
  });

  it("with proven dedup, an unknown server error: resent on the next push", async () => {
    const env = await createEnv();
    await pushDelivered(env, A);
    const push = env.client.commitAndPush({ ...env.ref, operation: B });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(
      markWriteResult(createServerError("lost", "InternalServer"), "unknown")
    );
    await flush();
    // The verifying pull finds another versionId: unknown.
    await env.take("pull").deliver();
    await push;
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    const again = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await again;
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.client.getState().error).toBeFalsy();
  });

  it("an error on the resend does not resolve it: the original's late failure still reports an unknown result", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    const original = await timedOutPush(env, B);
    const again = env.counter.push();
    await flush();
    env
      .take("push")
      .fail(
        markWriteResult(createServerError("busy", "BadRequest"), "notApplied")
      );
    await again;
    expect(env.client.getState().error).toMatchObject({ message: "busy" });
    expect(env.counter.info()!.commits).toEqual([B]);
    original.fail(networkFailed());
    await flush();
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    // A later resend resolves it.
    const third = env.counter.push();
    await flush();
    await env.take("push").deliver();
    await third;
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("without proven dedup (no push answered yet): blocked as before", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await timedOutPush(env, A);
    await env.counter.push();
    expect(env.pushes()).toHaveLength(1);
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
  });

  it("an old server (ignores operationIds): ids are sent, nothing is resent, blocked as before", async () => {
    const env = await createEnv({ old: true, requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    expect(env.pushes()[0].operationIds).toHaveLength(1);
    await timedOutPush(env, B);
    await env.counter.push();
    expect(env.pushes()).toHaveLength(2);
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
  });

  it("the proof is revoked by an id-carrying push answered without appliedOperationIds (e.g. a rolling deploy)", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    // Answered by an old server node.
    const push = env.client.commitAndPush({ ...env.ref, operation: B });
    await flush();
    const call = env.take("push");
    const command = { ...call.payload };
    delete command.operationIds;
    call.respondWith(await env.server.push(command));
    await push;
    await timedOutPush(env, C);
    await env.counter.push();
    expect(env.pushes()).toHaveLength(3);
  });

  it("pushAndCommit of unknown result: not resent (its operation is not in the commits), blocked as before", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    const push = env.client.pushAndCommit({ ...env.ref, operation: B });
    await flush();
    await env.take("push").executeOnServer();
    await timeOut();
    await push;
    await env.counter.commit(C);
    await env.counter.push();
    expect(env.pushes()).toHaveLength(2);
  });
});

/**
 * Review of Phase 6: paths on which the resend of a push of unknown result
 * could apply it twice, or block the entity for good.
 */
describe("resending a push of unknown result: when it is safe", () => {
  /** Another followed entity of the same server (a proof needs a push that is not blocked). */
  async function followOther(env: Env) {
    const other = await env.server.insertAndGet({
      entityName: ENTITY,
      value: { n: 0, tags: [] },
    });
    const handle = env.client.entity(ENTITY, other.entity.id);
    await handle.follow(other.entity, other.versionId);
    return { ref: { entityName: ENTITY, id: other.entity.id }, handle };
  }

  /** A push that times out; the server applies it (with or without its ids). */
  async function timedOutApplied(env: Env, op: object, withIds = true) {
    const push = env.client.commitAndPush({ ...env.ref, operation: op });
    await flush();
    const call = env.take("push");
    if (withIds) {
      await call.executeOnServer();
    } else {
      // Answered by a node that ignores operationIds: no opId is stored.
      const command = { ...call.payload };
      delete command.operationIds;
      await env.server.push(command);
    }
    await timeOut();
    await push;
    return call;
  }

  it("a push sent before any proof is not resent when a later push proves dedup (it may have reached a server that stores no ids)", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    const other = await followOther(env);
    // Sent before the proof, applied by an old server (no opId stored).
    await timedOutApplied(env, A, false);
    expect(await env.serverEntity()).toMatchObject({ n: 1 });
    // A later push (another entity) proves dedup.
    const proving = env.client.commitAndPush({ ...other.ref, operation: B });
    await flush();
    await env.take("push").deliver();
    await proving;
    // Not resent: the entity stays blocked (ADR-0009).
    await env.counter.push();
    expect(env.pushes()).toHaveLength(2);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
  });

  it("once the entity's versionId moved (pulled), it is not resent: the original may be out of the server's window", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    await timedOutApplied(env, B);
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
    // Over 100 writes from elsewhere trim the version of B (and its id).
    for (let i = 0; i < 100; i++) {
      await env.server.push({
        entityName: ENTITY,
        id: env.id,
        versionId: await env.serverVersionId(),
        operations: [{ $inc: { n: 0 } }],
      });
    }
    // The client pulls: its base is now a stored version after B.
    const pull = env.client.pull(env.ref);
    await flush();
    await env.take("pull").deliver();
    await pull;
    await env.counter.push();
    expect(env.pushes()).toHaveLength(2);
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
    expect(env.counter.info()!.commits).toEqual([B]);
    // The exit: resolveUnknown (here "discard": B is on the server).
    const resolved = env.client.resolveUnknown(env.ref, "discard");
    await flush();
    await env.take("pull").deliver();
    await resolved;
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 11, tags: ["a", "b"] });
    await pushDelivered(env, C);
    expect(await env.serverEntity()).toMatchObject({ n: 111 });
  });

  it("a resend answered without ids (an old node of a mixed fleet) resolves it all the same: the entity is not blocked for good", async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    await timedOutApplied(env, B);
    const again = env.counter.push();
    await flush();
    const call = env.take("push");
    expect(call.payload.operationIds).toEqual(env.pushes()[1].operationIds);
    const command = { ...call.payload };
    delete command.operationIds;
    call.respondWith(await env.server.push(command));
    await again;
    // The old node applied it again: what the rollout procedure prevents
    // (`respondWithOperationIds: false` until every node runs the new version).
    expect(await env.serverEntity()).toMatchObject({ n: 21 });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.client.getState().error).toBeFalsy();
    // Not blocked any more.
    await pushDelivered(env, C);
    expect(await env.serverEntity()).toMatchObject({ n: 121 });
  });

  it('a server in "record" mode (respondWithOperationIds: false) proves nothing: not resent, but H7 resends are still applied once', async () => {
    const env = await createEnv({
      requestTimeoutMs: TIMEOUT,
      respondWithOperationIds: false,
    });
    await pushDelivered(env, A);
    await timedOutApplied(env, B);
    await env.counter.push();
    expect(env.pushes()).toHaveLength(2);
    expect(await env.serverEntity()).toMatchObject({ n: 11 });
    // H7 / restart: the commits are resent with their ids and skipped.
    const restarted = createClient<any>({
      transport: env.server,
      store: createLocalStore<any>(
        JSON.parse(JSON.stringify(env.client.getState()))
      ),
    });
    const counter = restarted.entity(ENTITY, env.id);
    await counter.push();
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(counter.info()!.commits).toEqual([]);
    expect(counter.get()).toMatchObject({ n: 11, tags: ["a", "b"] });
  });

  it('a resend answered by a node in "record" mode (switching to emitting ids) is applied once and resolves it', async () => {
    const env = await createEnv({ requestTimeoutMs: TIMEOUT });
    await pushDelivered(env, A);
    await timedOutApplied(env, B);
    const recordNode = new PhenylRestApi<any>(
      {
        customQueries: {},
        customCommands: {},
        users: {},
        nonUsers: { [ENTITY]: {} },
      } as any,
      { entityClient: env.dbClient as any, respondWithOperationIds: false }
    ).createDirectClient();
    const again = env.counter.push();
    await flush();
    const call = env.take("push");
    const answer = await recordNode.push(call.payload);
    expect(answer).not.toHaveProperty("duplicateOperationIds");
    call.respondWith(answer);
    await again;
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(env.client.getState().error).toBeFalsy();
    await pushDelivered(env, C);
    expect(await env.serverEntity()).toMatchObject({ n: 111 });
  });
});
