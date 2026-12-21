/**
 * The opt-in per-request timeout (`requestTimeoutMs`, ADR-0009) through
 * `createClient`, over the real in-memory server (`./sync-env`) with a
 * controllable transport. Only `setTimeout` / `clearTimeout` are faked:
 * `flush()` relies on `setImmediate`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  createInitialState,
  createLocalStore,
  isDeleteResultUnknownError,
  isFollowUpPullError,
  isPushResultUnknownError,
  isRequestTimeoutError,
  isServerError,
  PUSH_RESULT_UNKNOWN_ERROR_PREFIX,
  SyncEngine,
  REQUEST_TIMEOUT_ERROR_PREFIX,
} from "../src";
import { createServerError, PhenylRestApiClient } from "@phenylene/utils";
import { createSyncServer, ENTITY, flush, networkFailed } from "./sync-env";

/** What PhenylRestApiClient rejects with for a body that is not a Phenyl response. */
class GatewayClient extends PhenylRestApiClient<any> {
  async handleRequestData(): Promise<any> {
    return { message: "Bad gateway" };
  }
}
async function gatewayError(): Promise<any> {
  return new GatewayClient()
    .push({
      entityName: ENTITY,
      id: "x",
      operations: [],
      versionId: null,
    } as any)
    .catch((e) => e);
}

const TIMEOUT = 1000;

async function createEnv(
  { requestTimeoutMs }: { requestTimeoutMs?: number } = {
    requestTimeoutMs: TIMEOUT,
  }
) {
  const base = await createSyncServer();
  const client = createClient<any>({
    transport: base.controllable.client,
    requestTimeoutMs,
  });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const sent = (method: string) =>
    base.controllable.all.filter((c) => c.method === method).length;
  return { ...base, client, counter, sent };
}

const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };

/** Lets the timer of the request in flight fire, then the engine go on. */
async function timeOut() {
  vi.advanceTimersByTime(TIMEOUT);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("without requestTimeoutMs", () => {
  it("a push that never settles blocks every later network operation on the entity (head-of-line blocking)", async () => {
    const env = await createEnv({});
    env.counter.commit(A);
    const push = env.counter.push();
    const pull = env.counter.pull();
    let settled = false;
    void push.then(() => (settled = true));
    vi.advanceTimersByTime(TIMEOUT * 100);
    await flush();
    expect(settled).toBe(false);
    expect(env.sent("pull")).toBe(0);
    env.take("push").fail(networkFailed());
    await push;
    await flush();
    expect(env.sent("pull")).toBe(1);
    await env.take("pull").deliver();
    await pull;
  });
});

describe("push timeout: the result is unknown", () => {
  it("releases the entity: the push resolves, the tag is removed, the commits are kept and a queued pull is sent", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const [tag] = env.client.getState().network.requests;
    const pull = env.counter.pull();
    await timeOut();
    await push;

    const state = env.client.getState();
    expect(state.network.requests).toEqual([]);
    expect(state.error).toMatchObject({
      type: "InvalidData",
      at: "local",
      actionTag: tag,
    });
    expect(
      state.error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    expect(env.counter.info()!.commits).toEqual([A]);
    // Not a send failure: nothing for repush, still online.
    expect(state.unreachedCommits).toEqual([]);
    expect(state.network.isOnline).toBe(true);

    expect(env.sent("pull")).toBe(1);
    await env.take("pull").deliver();
    await pull;
  });

  it("late success: the commit is never re-sent, and origin catches up", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    // The application pushes again before the late response: refused.
    env.counter.commit(B);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    expect(env.counter.info()!.commits).toEqual([A, B]);

    await late.deliver();
    await flush();
    expect(env.counter.info()!.commits).toEqual([B]);
    expect(env.counter.info()!.origin.n).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);

    // Unblocked: only B is sent.
    const p = env.counter.push();
    const next = env.take("push");
    expect(next.payload.operations).toEqual([B]);
    await next.deliver();
    await p;
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.counter.get()).toEqual(await env.serverEntity());
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("late success after a pull that already brought the pushed operation: applied once on the server and locally", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    // The server applied the push; its response is still in the network.
    await late.executeOnServer();
    const pull = env.counter.pull();
    await env.take("pull").deliver();
    await pull;
    // A pull cannot tell whether the unknown commit is in the pulled origin
    // (operation ids are not on the wire): the commit is kept, so head counts
    // it twice until the response arrives (documented, ADR-0009).
    expect(env.counter.info()!.origin.n).toBe(1);
    expect(env.counter.info()!.commits).toEqual([A]);

    // A pull does not unblock: pushing again sends nothing.
    await env.counter.push();
    expect(env.sent("push")).toBe(1);

    late.release();
    await flush();
    // Stale response (versionId moved): the commit is removed and the entity pulled.
    const followUp = env.take("pull");
    await followUp.deliver();
    await flush();
    expect(env.counter.info()!.commits).toEqual([]);
    expect(env.counter.get()).toEqual(await env.serverEntity());
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("late success clears the result-unknown error it recorded (and only that one)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;
    expect(
      env.client
        .getState()
        .error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    await late.deliver();
    await flush();
    expect(env.client.getState().error).toBeUndefined();
  });

  it("a push queued behind the timed-out push (before the timer fired) is refused", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const first = env.counter.push();
    const late = env.take("push");
    const second = env.counter.push();
    await timeOut();
    await first;
    await second;
    expect(env.sent("push")).toBe(1);
    expect(env.client.getState().error!.message).toMatch(
      /an earlier push of this entity timed out/
    );
    await late.deliver();
    await flush();
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.get()).toEqual(await env.serverEntity());
  });

  it("late server error: the block is lifted and the commits are sent once", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    late.fail(createServerError("Rejected by the server", "BadRequest"));
    await flush();
    const state = env.client.getState();
    // Recorded as the push failure it is (the server answered: not applied).
    expect(state.error).toMatchObject({
      type: "BadRequest",
      at: "server",
      message: "Rejected by the server",
    });
    expect(state.unreachedCommits).toEqual([]);
    expect(env.counter.info()!.commits).toEqual([A]);

    const p = env.counter.push();
    const next = env.take("push");
    expect(next.payload.operations).toEqual([A]);
    await next.deliver();
    await p;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.get()).toEqual(await env.serverEntity());
  });

  it("late server error of the real server (rejected push): the block is lifted", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;
    // The server rejects the push (its versionId is unknown to it).
    late.payload.versionId = "unknown-version";
    await late.deliver();
    await flush();
    expect(env.client.getState().error).toMatchObject({ at: "server" });

    env.counter.push();
    await flush();
    expect(env.sent("push")).toBe(2);
  });

  const localFailures: Array<[string, () => any]> = [
    // e.g. PhenylHttpClient on a 502 / 504 HTML body.
    [
      "a SyntaxError",
      () => new SyntaxError("Unexpected token < in JSON at position 0"),
    ],
    ["NetworkFailed", () => networkFailed("connection reset")],
    // A gateway JSON body that is not a Phenyl response, decoded by
    // PhenylRestApiClient.
    ["a gateway body", () => gatewayError()],
  ];
  for (const [name, error] of localFailures) {
    it(`late failure with ${name} (not from the server): the result stays unknown and nothing is re-sent`, async () => {
      const env = await createEnv();
      env.counter.commit(A);
      const push = env.counter.push();
      const late = env.take("push");
      await timeOut();
      await push;

      // The server applied the push, but its response failed on the way.
      await late.executeOnServer();
      late.fail(await error());
      await flush();
      const state = env.client.getState();
      expect(isPushResultUnknownError(state.error)).toBe(true);
      expect(state.unreachedCommits).toEqual([]);
      expect(state.network.isOnline).toBe(true);
      expect(env.counter.info()!.commits).toEqual([A]);

      // Still blocked: push / commitAndPush / repush send nothing.
      await env.counter.push();
      await env.client.commitAndPush({
        entityName: ENTITY,
        id: env.id,
        operation: B,
      });
      await env.client.repush();
      expect(env.sent("push")).toBe(1);
      expect(env.client.getState().unreachedCommits).toEqual([]);
      expect((await env.serverEntity()).n).toBe(1);

      // Escape: follow the entity again.
      const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
      await env.counter.follow(fresh.entity, fresh.versionId);
      env.counter.commit(B);
      const p = env.counter.push();
      await env.take("push").deliver();
      await p;
      expect((await env.serverEntity()).n).toBe(11);
    });
  }

  it("late malformed response: the result stays unknown and nothing is re-sent", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    await late.executeOnServer();
    late.respondWith({ unexpected: true });
    await flush();
    // Verified by a pull: the push was applied (another versionId).
    await env.take("pull").deliver();
    await flush();
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    expect(env.client.getState().unreachedCommits).toEqual([]);
    expect(env.counter.info()!.commits).toEqual([A]);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("commitAndPush / pushAndCommit / repush are refused while the result is unknown", async () => {
    const env = await createEnv();
    // A failed push first, so that repush has an entry.
    env.counter.commit(A);
    const failed = env.counter.push();
    env.take("push").fail(networkFailed());
    await failed;
    expect(env.client.getState().unreachedCommits).toHaveLength(1);

    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    await env.client.commitAndPush({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    await env.client.pushAndCommit({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    await env.client.repush();
    expect(env.sent("push")).toBe(2);
    const state = env.client.getState();
    expect(state.network.requests).toEqual([]);
    expect(
      state.error!.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    // commitAndPush committed B locally; pushAndCommit did not.
    expect(env.counter.info()!.commits).toEqual([A, B]);
    expect(state.unreachedCommits).toHaveLength(1);

    await late.deliver();
    await flush();
    expect(env.counter.info()!.commits).toEqual([B]);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("pushAndCommit timeout, then pushAndCommit again before the late success: the operation is applied once", async () => {
    const env = await createEnv();
    const first = env.client.pushAndCommit({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    await flush();
    const late = env.take("push");
    await timeOut();
    await first;
    expect(env.counter.info()!.commits).toEqual([]);

    await env.client.pushAndCommit({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    expect(env.sent("push")).toBe(1);

    await late.deliver();
    await flush();
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.get()).toEqual(await env.serverEntity());
  });

  it("re-following the entity ends the block (new lineage); the late success is then discarded and caught up by a pull", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;

    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    await env.counter.follow(fresh.entity, fresh.versionId);
    env.counter.commit(B);
    const p = env.counter.push();
    const next = env.take("push");
    expect(next.payload.operations).toEqual([B]);
    await next.deliver();
    await p;

    await late.deliver();
    await flush();
    // N2 catch-up of the discarded success.
    await env.take("pull").deliver();
    await flush();
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.counter.get()).toEqual(await env.serverEntity());
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("a response within the timeout is processed as before and clears the timer", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    await env.take("push").deliver();
    await push;
    expect(vi.getTimerCount()).toBe(0);
    expect(env.client.getState().error).toBeUndefined();
    expect(env.counter.info()!.commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("pull / delete timeout", () => {
  it("a pull that times out rejects, releases the entity, and its late response is ignored", async () => {
    const env = await createEnv();
    await env.server.push({
      entityName: ENTITY,
      id: env.id,
      operations: [A],
      versionId: env.inserted.versionId,
    });
    const pull = env.counter.pull();
    const late = env.take("pull");
    const rejected = expect(pull).rejects.toMatchObject({
      type: "NetworkFailed",
    });
    await timeOut();
    await rejected;
    await pull.catch((e: any) =>
      expect(e.message.startsWith(REQUEST_TIMEOUT_ERROR_PREFIX)).toBe(true)
    );

    // The entity is released.
    const again = env.counter.pull();
    await env.take("pull").deliver();
    await again;
    expect(env.counter.get()!.n).toBe(1);

    const before = env.client.getState();
    await late.deliver();
    await flush();
    expect(env.client.getState()).toBe(before);
  });

  it("a follow-up pull that times out is recorded as a failed follow-up pull", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const call = env.take("push");
    // Stale response: the local versionId moves (a VersionDiff) while the
    // push is in flight.
    await env.client.patch({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: env.inserted.versionId,
      versionId: "patched-version",
      operation: B,
    } as any);
    await call.deliver();
    await flush();
    env.take("pull");
    await timeOut();
    await push;
    const { error } = env.client.getState();
    expect(
      error!.message.startsWith(
        "Push succeeded, but the follow-up pull failed: "
      )
    ).toBe(true);
  });

  it("a delete that times out records a result-unknown error; its late success unfollows the entity", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    const late = env.take("delete");
    await timeOut();
    await del;
    const state = env.client.getState();
    expect(state.network.requests).toEqual([]);
    expect(state.error!.message).toMatch(
      /^The result of the delete is unknown: /
    );
    expect(env.counter.info()).toBeDefined();

    await late.deliver();
    await flush();
    expect(env.counter.info()).toBeUndefined();
  });
});

describe("unknown delete", () => {
  async function timedOutDelete(env: Awaited<ReturnType<typeof createEnv>>) {
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    const late = env.take("delete");
    await timeOut();
    await del;
    return late;
  }

  it("pushes of the entity are refused while the result of its delete is unknown", async () => {
    const env = await createEnv();
    await timedOutDelete(env);
    env.counter.commit(A);
    await env.counter.push();
    await env.client.commitAndPush({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    await env.client.pushAndCommit({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    expect(env.sent("push")).toBe(0);
    const { error } = env.client.getState();
    expect(isDeleteResultUnknownError(error)).toBe(true);
    expect(error).toMatchObject({ type: "InvalidData", at: "local" });
    expect(env.counter.info()!.commits).toEqual([A, B]);
  });

  it("a late failure made on the client keeps the block; a late server error lifts it", async () => {
    const env = await createEnv();
    const late = await timedOutDelete(env);
    late.fail(networkFailed());
    await flush();
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    expect(env.counter.info()).toBeDefined();
    env.counter.commit(A);
    await env.counter.push();
    expect(env.sent("push")).toBe(0);

    const env2 = await createEnv();
    const late2 = await timedOutDelete(env2);
    late2.fail(createServerError("Forbidden", "Forbidden"));
    await flush();
    expect(env2.client.getState().error).toMatchObject({
      at: "server",
      type: "Forbidden",
    });
    env2.counter.commit(A);
    const p = env2.counter.push();
    await env2.take("push").deliver();
    await p;
    expect((await env2.serverEntity()).n).toBe(1);
  });

  it("a late delete success clears the delete-unknown error", async () => {
    const env = await createEnv();
    const late = await timedOutDelete(env);
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    await late.deliver();
    await flush();
    expect(env.counter.info()).toBeUndefined();
    expect(env.client.getState().error).toBeUndefined();
  });

  for (const requestTimeoutMs of [TIMEOUT, undefined]) {
    it(`a timely delete success does not unfollow an entity followed again meanwhile (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
      const del = env.client.delete({ entityName: ENTITY, id: env.id });
      const call = env.take("delete");
      await env.counter.follow(fresh.entity, fresh.versionId);
      env.counter.commit(A);
      await call.deliver();
      await del;
      expect(env.counter.info()!.commits).toEqual([A]);
    });
  }

  for (const requestTimeoutMs of [TIMEOUT, undefined]) {
    it(`a failed delete of an entity that is not followed records its error (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      const del = env.client.delete({ entityName: ENTITY, id: "not-followed" });
      const [tag] = env.client.getState().network.requests;
      env.take("delete").fail(createServerError("Forbidden", "Forbidden"));
      await del;
      expect(env.client.getState().error).toMatchObject({
        type: "Forbidden",
        actionTag: tag,
      });
    });
  }

  it("a late delete success does not unfollow an entity followed again meanwhile", async () => {
    const env = await createEnv();
    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    const late = await timedOutDelete(env);
    await env.counter.follow(fresh.entity, fresh.versionId);
    env.counter.commit(A);
    await late.deliver();
    await flush();
    expect(env.counter.info()!.commits).toEqual([A]);
  });
});

describe("stale result-unknown errors", () => {
  it("a late push success clears the refusal recorded by a later push (another tag)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;
    env.counter.commit(B);
    await env.counter.push();
    const refused = env.client.getState().error;
    expect(refused!.message).toMatch(
      /an earlier push of this entity timed out/
    );
    await late.deliver();
    await flush();
    expect(env.client.getState().error).toBeUndefined();
  });

  it("an error that is not about the resolved push is kept", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;
    // Another operation records its own error meanwhile.
    const login = env.client.login({
      entityName: "user",
      credentials: {},
    } as any);
    await flush();
    env.take("login").fail(networkFailed("login failed"));
    await login.catch(() => undefined);
    await late.deliver();
    await flush();
    expect(env.client.getState().error).toMatchObject({
      message: "login failed",
    });
  });
});

describe("stale result-unknown errors with several blockers (N2)", () => {
  it("push timeout, delete timeout, refused push, late push ok, late delete ok: the refusal is cleared", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const latePush = env.take("push");
    await timeOut();
    await push;
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    const lateDelete = env.take("delete");
    await timeOut();
    await del;
    env.counter.commit(B);
    await env.counter.push();
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await latePush.deliver();
    await flush();
    // The delete still blocks the entity: the refusal holds.
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    await lateDelete.deliver();
    await flush();
    expect(env.counter.info()).toBeUndefined();
    expect(env.client.getState().error).toBeUndefined();
  });

  it("the delete-unknown error of a never-followed id is cleared by a successful push once it is followed", async () => {
    const env = await createEnv();
    const other = await env.server.insertAndGet({
      entityName: ENTITY,
      value: { n: 0 },
    } as any);
    const id = other.entity.id;
    const del = env.client.delete({ entityName: ENTITY, id });
    env.take("delete");
    await timeOut();
    await del;
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    const handle = env.client.entity(ENTITY, id);
    await handle.follow(other.entity, other.versionId);
    handle.commit(A);
    const p = handle.push();
    await env.take("push").deliver();
    await p;
    expect(env.client.getState().error).toBeUndefined();
  });

  it("a successful push of an entity followed after its delete timed out clears the delete-unknown error", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    env.take("delete");
    await timeOut();
    await del;
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    await env.counter.follow(fresh.entity, fresh.versionId);
    env.counter.commit(A);
    const p = env.counter.push();
    await env.take("push").deliver();
    await p;
    expect(env.client.getState().error).toBeUndefined();
  });

  it("the late client failure of a timed-out delete of a never-followed id is recorded", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: "never" });
    const [tag] = env.client.getState().network.requests;
    const late = env.take("delete");
    await timeOut();
    await del;
    await env.client.resolveError();
    late.fail(networkFailed());
    await flush();
    const { error } = env.client.getState();
    expect(isDeleteResultUnknownError(error)).toBe(true);
    expect(error).toMatchObject({ actionTag: tag });
  });
});

describe("error predicates", () => {
  it("recognize the errors recorded in state.error (plain objects) and thrown errors", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    env.take("push");
    await timeOut();
    await push;
    const plain = JSON.parse(JSON.stringify(env.client.getState().error));
    expect(isPushResultUnknownError(plain)).toBe(true);
    expect(isDeleteResultUnknownError(plain)).toBe(false);
    expect(isFollowUpPullError(plain)).toBe(false);
    expect(isRequestTimeoutError(plain)).toBe(false);
    expect(isServerError(plain)).toBe(false);
    expect(isServerError(createServerError("x", "NotFound"))).toBe(true);
    expect(isServerError({ at: "server", type: "Nope" })).toBe(false);
    for (const value of [undefined, null, "x", 1]) {
      expect(isPushResultUnknownError(value)).toBe(false);
      expect(isServerError(value)).toBe(false);
    }

    const pull = env.counter.pull();
    env.take("pull");
    const timedOut = pull.catch((e) => e);
    await timeOut();
    expect(isRequestTimeoutError(await timedOut)).toBe(true);
  });
});

describe("SyncEngine requestTimeoutMs", () => {
  it("rejects a timeout that is not a positive finite number", () => {
    const options = {
      transport: {} as any,
      getState: () => createInitialState() as any,
      writer: { apply: () => undefined, reset: () => undefined },
    };
    for (const requestTimeoutMs of [0, -1, NaN, Infinity]) {
      expect(
        () => new SyncEngine<any, void>({ ...options, requestTimeoutMs })
      ).toThrow(RangeError);
    }
    expect(new SyncEngine<any, void>(options).requestTimeoutMs).toBeUndefined();
  });

  it("commits restored after a reset (same operation ids) are not pushed while the result is unknown, and are dropped once it arrives", async () => {
    const env = await createSyncServer();
    const store = createLocalStore<any>();
    const engine = new SyncEngine<any, unknown>({
      transport: env.controllable.client,
      getState: () => store.getState(),
      writer: { apply: (ops) => store.apply(ops), reset: () => store.reset() },
      requestTimeoutMs: TIMEOUT,
    });
    await engine.useEntities([ENTITY]);
    await engine.follow({
      entityName: ENTITY,
      entity: env.inserted.entity,
      versionId: env.inserted.versionId,
    } as any);
    await engine.commit({ entityName: ENTITY, id: env.id, operation: A });
    const saved = structuredClone(store.getState());

    const push = engine.push(
      { entityName: ENTITY, id: env.id } as any,
      "t1",
      () => undefined
    );
    const late = env.take("push");
    await timeOut();
    await push;

    // The application resets and restores a saved state (new lineage, same
    // commit ids), then pushes.
    engine.reset();
    store.apply([{ $set: { entities: saved.entities } }]);
    await engine.push(
      { entityName: ENTITY, id: env.id } as any,
      "t2",
      () => undefined
    );
    expect(
      env.controllable.all.filter((c) => c.method === "push")
    ).toHaveLength(1);

    // The late success (of an older lineage) confirms the ids: the next push
    // drops the restored commit and pulls instead of sending it.
    await late.deliver();
    await flush();
    const p = engine.push(
      { entityName: ENTITY, id: env.id } as any,
      "t3",
      () => undefined
    );
    await env.take("pull").deliver();
    await p;
    expect(
      env.controllable.all.filter((c) => c.method === "push")
    ).toHaveLength(1);
    expect((await env.serverEntity()).n).toBe(1);
    const info = store.getState().entities[ENTITY][env.id];
    expect(info.commits).toEqual([]);
    expect(info.origin.n).toBe(1);
  });
});

describe("InternalServer: the server may have applied the request (result unknown)", () => {
  const internal = () =>
    createServerError(
      "The push may have been applied, but ...",
      "InternalServer"
    );

  /** The pull that verifies it (`verifyAnswered`) fails: the result stays unknown. */
  async function failVerifyingPull(env: Awaited<ReturnType<typeof createEnv>>) {
    await flush();
    env.take("pull").fail(networkFailed());
    await flush();
  }

  async function refollow(env: Awaited<ReturnType<typeof createEnv>>) {
    const fresh = await env.server.get({ entityName: ENTITY, id: env.id });
    await env.counter.follow(fresh.entity, fresh.versionId);
  }

  for (const requestTimeoutMs of [TIMEOUT, undefined]) {
    it(`a timely push failing with InternalServer blocks the entity until it is followed again (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      env.counter.commit(A);
      const push = env.counter.push();
      const [tag] = env.client.getState().network.requests;
      env.take("push").fail(internal());
      await failVerifyingPull(env);
      await push;
      const state = env.client.getState();
      expect(isPushResultUnknownError(state.error)).toBe(true);
      expect(state.error).toMatchObject({
        type: "InvalidData",
        at: "local",
        actionTag: tag,
      });
      expect(state.error!.message).toMatch(/internal error/);
      expect(state.network.requests).toEqual([]);
      expect(state.unreachedCommits).toEqual([]);
      expect(env.counter.info()!.commits).toEqual([A]);

      // Not sent again: it may have been applied.
      await env.counter.push();
      await env.client.pushAndCommit({
        entityName: ENTITY,
        id: env.id,
        operation: B,
      });
      expect(env.sent("push")).toBe(1);
      expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);

      await refollow(env);
      env.counter.commit(B);
      const p = env.counter.push();
      await env.take("push").deliver();
      await p;
      expect((await env.serverEntity()).n).toBe(10);
    });

    it(`a timely pushAndCommit failing with InternalServer is not committed and blocks the entity (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      const p = env.client.pushAndCommit({
        entityName: ENTITY,
        id: env.id,
        operation: A,
      });
      await flush();
      env.take("push").fail(internal());
      await failVerifyingPull(env);
      await p;
      expect(env.counter.info()!.commits).toEqual([]);
      expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
      env.counter.commit(B);
      await env.counter.push();
      expect(env.sent("push")).toBe(1);
    });

    it(`a timely delete failing with InternalServer refuses the pushes of the entity (requestTimeoutMs: ${requestTimeoutMs})`, async () => {
      const env = await createEnv({ requestTimeoutMs });
      const del = env.client.delete({ entityName: ENTITY, id: env.id });
      const [tag] = env.client.getState().network.requests;
      env.take("delete").fail(internal());
      await failVerifyingPull(env);
      await del;
      const { error } = env.client.getState();
      expect(isDeleteResultUnknownError(error)).toBe(true);
      expect(error).toMatchObject({ actionTag: tag });
      expect(env.counter.info()).toBeDefined();
      env.counter.commit(A);
      await env.counter.push();
      expect(env.sent("push")).toBe(0);
    });
  }

  it("a late InternalServer response of a timed-out push keeps the block", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const push = env.counter.push();
    const late = env.take("push");
    await timeOut();
    await push;
    late.fail(internal());
    await failVerifyingPull(env);
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    expect(env.client.getState().error!.message).toMatch(/internal error/);
    await env.counter.push();
    expect(env.sent("push")).toBe(1);
    expect(env.counter.info()!.commits).toEqual([A]);
  });

  it("a late InternalServer response of a timed-out delete keeps the block", async () => {
    const env = await createEnv();
    const del = env.client.delete({ entityName: ENTITY, id: env.id });
    const late = env.take("delete");
    await timeOut();
    await del;
    late.fail(internal());
    await failVerifyingPull(env);
    expect(isDeleteResultUnknownError(env.client.getState().error)).toBe(true);
    env.counter.commit(A);
    await env.counter.push();
    expect(env.sent("push")).toBe(0);
  });

  it("a VersionDiff publisher that throws after the push was applied: the push succeeds", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const base = await createSyncServer({
      versionDiffPublisher: {
        publishVersionDiff: () => {
          throw new Error("publisher failed");
        },
      },
    });
    const client = createClient<any>({ transport: base.controllable.client });
    await client.useEntities([ENTITY]);
    const counter = client.entity(ENTITY, base.id);
    await counter.follow(base.inserted.entity, base.inserted.versionId);
    counter.commit(A);
    const push = counter.push();
    await base.take("push").deliver();
    await push;
    expect(client.getState().error).toBeUndefined();
    expect(counter.info()!.commits).toEqual([]);
    expect((await base.serverEntity()).n).toBe(1);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("other server error types still mean 'not applied' (the commits are pushable)", async () => {
    const env = await createEnv({});
    env.counter.commit(A);
    const push = env.counter.push();
    env.take("push").fail(createServerError("Rejected", "BadRequest"));
    await push;
    expect(env.client.getState().error).toMatchObject({ type: "BadRequest" });
    const p = env.counter.push();
    await env.take("push").deliver();
    await p;
    expect((await env.serverEntity()).n).toBe(1);
  });
});
