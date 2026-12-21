/**
 * The outcome of push / commitAndPush / pushAndCommit / delete / login
 * (`pushWithOutcome` etc. of `PhenylClient`): confirmed / failed / unknown
 * / nothing, reported by the engine where it takes the branch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  isFollowUpPullError,
  isPushResultUnknownError,
  isDeleteResultUnknownError,
} from "../src";
import type { OperationOutcome } from "../src";
import { createServerError } from "@phenylene/utils";
import { createSyncServer, ENTITY, flush, networkFailed } from "./sync-env";

const TIMEOUT = 1000;
const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };

async function createEnv(requestTimeoutMs: number | undefined = TIMEOUT) {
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

describe("pushWithOutcome", () => {
  it("confirmed: the server applied the push", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    const [tag] = env.client.getState().network.requests;
    await env.take("push").deliver();
    const outcome = await p;
    expect(outcome).toEqual({ status: "confirmed", tag });
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("failed: a server error (the commits are kept and pushable)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    env.take("push").fail(createServerError("Rejected", "BadRequest"));
    const outcome = await p;
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toMatchObject({ type: "BadRequest" });
    expect(env.client.getState().error).toMatchObject({
      actionTag: outcome.tag,
    });
    expect(env.counter.info()!.commits).toEqual([A]);
  });

  it("failed: a network failure", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    env.take("push").fail(networkFailed());
    expect(await p).toMatchObject({
      status: "failed",
      error: { type: "NetworkFailed" },
    });
  });

  it("unknown: the push timed out (a late success does not change the returned outcome)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    const late = env.take("push");
    await timeOut();
    const outcome = await p;
    expect(outcome.status).toBe("unknown");
    expect(isPushResultUnknownError(outcome.error)).toBe(true);
    await late.deliver();
    await flush();
    expect(outcome.status).toBe("unknown");
  });

  it("unknown: an InternalServer error, and the verifying pull finds another versionId", async () => {
    const env = await createEnv(undefined);
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(createServerError("boom", "InternalServer"));
    await flush();
    await env.take("pull").deliver();
    const outcome = await p;
    expect(outcome.status).toBe("unknown");
    expect(isPushResultUnknownError(outcome.error)).toBe(true);
  });

  it("unknown: refused because an earlier push's result is unknown (nothing sent)", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const first = env.counter.push();
    env.take("push");
    await timeOut();
    await first;
    const outcome = await env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    expect(outcome.status).toBe("unknown");
    expect(isPushResultUnknownError(outcome.error)).toBe(true);
    expect(env.sent("push")).toBe(1);
  });

  it("nothing: no commit to push", async () => {
    const env = await createEnv();
    const outcome = await env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    expect(outcome).toMatchObject({ status: "nothing" });
    expect(env.sent("push")).toBe(0);
  });

  it("confirmed with followUpError: a stale push response whose follow-up pull failed", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    const call = env.take("push");
    await env.client.patch({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: env.inserted.versionId,
      versionId: "patched-version",
      operation: B,
    } as any);
    await call.deliver();
    await flush();
    env.take("pull").fail(networkFailed());
    const outcome = await p;
    expect(outcome.status).toBe("confirmed");
    expect(outcome.error).toBeUndefined();
    expect(isFollowUpPullError(outcome.followUpError)).toBe(true);
  });

  it("confirmed: a success discarded because the entity was followed again meanwhile", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    const call = env.take("push");
    await env.counter.follow(env.inserted.entity, env.inserted.versionId);
    await call.deliver();
    await flush();
    await env.take("pull").deliver();
    expect((await p).status).toBe("confirmed");
  });

  it("nothing: the commits were already pushed by an earlier queued push", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const first = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    const second = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    expect((await first).status).toBe("confirmed");
    expect((await second).status).toBe("nothing");
    expect(env.sent("push")).toBe(1);
  });

  it("rejects for an entity that was never followed (as push)", async () => {
    const env = await createEnv();
    await expect(
      env.client.pushWithOutcome({ entityName: ENTITY, id: "never" })
    ).rejects.toBeDefined();
  });

  it("push() itself still resolves with undefined", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.counter.push();
    await env.take("push").deliver();
    expect(await p).toBeUndefined();
  });
});

describe("commitAndPushWithOutcome / pushAndCommitWithOutcome", () => {
  it("commitAndPush: confirmed / failed", async () => {
    const env = await createEnv();
    const ok = env.client.commitAndPushWithOutcome({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    await env.take("push").deliver();
    expect((await ok).status).toBe("confirmed");
    const ko = env.client.commitAndPushWithOutcome({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    env.take("push").fail(networkFailed());
    expect((await ko).status).toBe("failed");
  });

  it("pushAndCommit: confirmed / failed", async () => {
    const env = await createEnv();
    const ok = env.client.pushAndCommitWithOutcome({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    await flush();
    await env.take("push").deliver();
    expect((await ok).status).toBe("confirmed");
    const ko = env.client.pushAndCommitWithOutcome({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    await flush();
    env.take("push").fail(createServerError("Rejected", "Forbidden"));
    expect(await ko).toMatchObject({
      status: "failed",
      error: { type: "Forbidden" },
    });
  });
});

describe("deleteWithOutcome / loginWithOutcome", () => {
  it("delete: confirmed / failed / unknown", async () => {
    const env = await createEnv();
    const ko = env.client.deleteWithOutcome({ entityName: ENTITY, id: env.id });
    env.take("delete").fail(createServerError("Forbidden", "Forbidden"));
    expect(await ko).toMatchObject({
      status: "failed",
      error: { type: "Forbidden" },
    });

    const unknown = env.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    const late = env.take("delete");
    await timeOut();
    const outcome: OperationOutcome = await unknown;
    expect(outcome.status).toBe("unknown");
    expect(isDeleteResultUnknownError(outcome.error)).toBe(true);
    await late.deliver();
    await flush();

    const env2 = await createEnv();
    const ok = env2.client.deleteWithOutcome({
      entityName: ENTITY,
      id: env2.id,
    });
    await env2.take("delete").deliver();
    expect((await ok).status).toBe("confirmed");
  });

  it("login: failed", async () => {
    const env = await createEnv();
    const p = env.client.loginWithOutcome({
      entityName: "user",
      credentials: {},
    } as any);
    await flush();
    env.take("login").fail(networkFailed("login failed"));
    expect(await p).toMatchObject({
      status: "failed",
      error: { message: "login failed" },
    });
  });

  it("login: the server logged in but the result cannot be written: confirmed with a followUpError (not flipped to failed)", async () => {
    const env = await createEnv();
    const p = env.client.loginWithOutcome({
      entityName: "user",
      credentials: {},
    } as any);
    await flush();
    const [tag] = env.client.getState().network.requests;
    // A user without an id: building the follow of the user throws.
    env.take("login").respondWith({
      ok: 1,
      session: { id: "s1", entityName: "user", expiredAt: "", userId: "u1" },
      user: { name: "no id" },
      versionId: "v1",
    });
    const outcome = await p;
    expect(outcome.status).toBe("confirmed");
    expect(outcome.followUpError).toBeInstanceOf(Error);
    expect(env.client.getState().error).toMatchObject({ actionTag: tag });
    expect(env.client.getState().network.requests).toEqual([]);
  });
});
