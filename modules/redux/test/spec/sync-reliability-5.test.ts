/**
 * Sync-reliability tests (part 5): review findings on the N1 / N2 fixes of
 * docs/synchronization.md §9. See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 *
 * - R1: the N2 catch-up pull is retried like the N1 follow-up pull when a
 *   VersionDiff makes it stale.
 * - R2: neither the catch-up nor the N1 retries cross a logout / reset
 *   (session epoch). A session switch without logout (setSession / login)
 *   is not a boundary.
 * - R3: a failed follow-up / catch-up pull is recorded with an explicit
 *   "Push succeeded" message (the push must not be re-committed).
 * - R4: a push / pull that rejects without an error (null / undefined) is
 *   recorded like any other failure.
 * - E: resolveError clears only the recorded error.
 */
import { describe, expect } from "vitest";
import {
  createSyncEnv,
  A,
  B,
  C,
  ENTITY,
  flush,
  networkFailed,
  it,
  expectAssignResult,
} from "../sync-helper";
import {
  FOLLOW_UP_PULL_ERROR_PREFIX,
  MAX_STALE_PUSH_PULL_ATTEMPTS,
} from "../../src/middleware";

const D = { $inc: { n: 1000 } };
const E = { $inc: { n: 10000 } };

const PUSH_SUCCEEDED = /^Push succeeded, but the follow-up pull failed: /;

const logoutAction = (env: any) =>
  env.actions.logout({
    entityName: ENTITY,
    sessionId: "s1",
    userId: "u1",
  } as any);

const logout = async (env: any) => {
  const lo = env.store.dispatch(logoutAction(env));
  env.take("logout").respondWith({ ok: 1 });
  await lo;
};

const setSession = (env: any, sessionId: string, withUser = false) =>
  env.store.dispatch({
    type: "phenyl/setSession",
    payload: {
      session: {
        id: sessionId,
        entityName: ENTITY,
        userId: env.id,
        expiredAt: "2100-01-01T00:00:00.000Z",
      },
      ...(withUser
        ? { user: env.inserted.entity, versionId: env.inserted.versionId }
        : {}),
    },
    tag: `set-session-${sessionId}`,
  });

/** A foreign update on the server (another client, op-bearing VersionDiff). */
const foreignUpdate = async (env: any, operation: any) => {
  const before = await env.serverVersionId();
  const res = await env.server.updateAndGet({
    entityName: ENTITY,
    id: env.id,
    operation,
  });
  return {
    operation,
    prevVersionId: before as string,
    versionId: res.versionId as string,
  };
};

/** Dispatch the VersionDiff of a foreign update (as a websocket would). */
const deliverPatch = (
  env: any,
  diff: { prevVersionId: string; versionId: string; operation: any }
) =>
  env.store.dispatch({
    type: "phenyl/patch",
    payload: { entityName: ENTITY, id: env.id, ...diff },
    tag: "patch-tag",
  });

const pullCalls = (env: any) =>
  env.controllable.all.filter((c: any) => c.method === "pull");

const expectOriginIsServer = async (env: any) => {
  expect(env.info().origin).toEqual(await env.serverEntity());
  expect(env.info().versionId).toBe(await env.serverVersionId());
};

const pushAndExpectConverged = async (env: any, n: number) => {
  const p = env.push();
  await env.take("push").deliver();
  await p;
  await flush();
  expect(env.controllable.pending).toHaveLength(0);
  expect((await env.serverEntity()).n).toBe(n);
  expect(env.info().commits).toEqual([]);
  expect(env.info().origin.n).toBe(n);
  expect(env.info().versionId).toBe(await env.serverVersionId());
};

describe("[R1] the N2 catch-up pull is made stale by a VersionDiff", () => {
  /**
   * Server: v0 (0) -> r1 C v1 (100) -> push A v2 (101).
   * Local: push A in flight; re-follow the v0 snapshot; the push response is
   * discarded (new lineage); the catch-up pull is executed from v0, then
   * patch r1 (v0 -> v1) arrives before its response: the response is stale.
   */
  const setup = async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    env.follow(); // v0 snapshot, commits []
    await push.deliver(); // server v2: 101
    await flush();
    const pull1 = env.take("pull");
    expect(pull1.payload.versionId).toBe(env.inserted.versionId);
    await pull1.executeOnServer();
    await deliverPatch(env, r1);
    expect(env.info().versionId).toBe(r1.versionId);
    expect(env.info().origin.n).toBe(100);
    return { env, p, action, pull1, r1 };
  };

  // Before: the stale catch-up response was dropped silently: origin 100@v1
  // vs server 101@v2, no error.
  it("fixed (was BUG): the catch-up is retried from the current versionId; origin == server", async () => {
    const { env, p, action, pull1, r1 } = await setup();
    pull1.release();
    await flush();
    expect(env.state().network.requests).toEqual([action.tag]);
    const pull2 = env.take("pull");
    expect(pull2.payload.versionId).toBe(r1.versionId);
    await pull2.deliver();
    expectAssignResult(env, await p);
    expect(pullCalls(env)).toHaveLength(2);
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(101);
    expect(env.info().commits).toEqual([]);
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    expect(env.controllable.pending).toHaveLength(0);
    env.commit(B);
    await pushAndExpectConverged(env, 111);
  });

  it("a commit made during the catch-up retry is kept", async () => {
    const { env, p, pull1 } = await setup();
    pull1.release();
    await flush();
    env.commit(B);
    await env.take("pull").deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(111);
    await pushAndExpectConverged(env, 111);
  });

  it("the catch-up retry fails: recorded as 'push succeeded, follow-up pull failed' with the push tag", async () => {
    const { env, p, action, pull1 } = await setup();
    pull1.release();
    await flush();
    env.take("pull").fail(networkFailed());
    await p;
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(PUSH_SUCCEEDED);
    expect(env.state().error.message).toMatch(/Network failed/);
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().origin.n).toBe(100);
  });

  it(`${MAX_STALE_PUSH_PULL_ATTEMPTS} stale catch-up pulls: stops, records an error with the push tag; a manual pull converges`, async () => {
    expect(MAX_STALE_PUSH_PULL_ATTEMPTS).toBe(3);
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    // Server: v0 -> r1 C -> r2 B -> r3 D -> push A (1111); r4 E after it.
    const r1 = await foreignUpdate(env, C);
    const r2 = await foreignUpdate(env, B);
    const r3 = await foreignUpdate(env, D);
    env.follow(); // v0
    await push.deliver();
    for (const next of [r1, r2, r3]) {
      await flush();
      const pull = env.take("pull");
      expect(pull.payload.versionId).toBe(next.prevVersionId);
      await pull.executeOnServer();
      await deliverPatch(env, next);
      pull.release();
    }
    expectAssignResult(env, await p);
    await flush();
    expect(pullCalls(env)).toHaveLength(MAX_STALE_PUSH_PULL_ATTEMPTS);
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().origin.n).toBe(1110); // lacks A until the next pull
    expect(env.state().error).toMatchObject({
      actionTag: action.tag,
      at: "local",
    });
    expect(env.state().error.message).toMatch(/^Push succeeded/);
    expect(env.state().error.message).toMatch(/pull is required/);
    expect(env.state().network.requests).toEqual([]);
    await foreignUpdate(env, E);
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().origin.n).toBe(11111);
    await expectOriginIsServer(env);
  });
});

describe("[R2] the catch-up does not cross a logout / reset boundary", () => {
  // Before: the catch-up pull was sent with the new session (s2) and its
  // failure was recorded in the new session with the pre-logout push tag.
  it("fixed (was BUG): push in flight; logout; setSession(s2); re-follow: no catch-up pull, nothing recorded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const call = env.take("push");
    await logout(env);
    env.store.dispatch(env.actions.useEntities([ENTITY]));
    setSession(env, "s2");
    env.follow(); // v0
    env.commit(B);
    await call.deliver(); // server n=1
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expectAssignResult(env, await p);
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expect(env.state().error).toBeUndefined();
    expect(env.state().session.id).toBe("s2");
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(0);
    expect(env.state().network.requests).toEqual([]);
    // The next push from v0 brings the first A back as a master operation.
    await pushAndExpectConverged(env, 11);
  });

  it("fixed (was BUG): logout + setSession(s2) + re-follow during an N1 follow-up pull: no catch-up, nothing recorded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    await push.deliver(); // stale: based on v0, local at r1
    await flush();
    const pull1 = env.take("pull");
    await logout(env);
    env.store.dispatch(env.actions.useEntities([ENTITY]));
    setSession(env, "s2");
    env.follow(); // v0
    await pull1.deliver();
    await flush();
    expect(pullCalls(env)).toHaveLength(1);
    expectAssignResult(env, await p);
    await flush();
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(0);
    expect(env.state().network.requests).toEqual([]);
  });

  // The push's session is derived from the lineage it captured, not read
  // when the request is sent: a reset dispatched by a store subscriber while
  // the push registers its network request tag (after the commits and the
  // lineage were read) is a boundary for that push.
  it("a reset (and re-follow) by a subscriber during the push's tag registration: the discarded response is not caught up", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    let resetDone = false;
    const unsubscribe = env.store.subscribe(() => {
      if (resetDone || env.state().network.requests.length === 0) return;
      resetDone = true;
      env.store.dispatch(env.actions.reset());
      env.store.dispatch(env.actions.useEntities([ENTITY]));
      env.follow(); // v0, same entity
    });
    const p = env.push();
    unsubscribe();
    expect(resetDone).toBe(true);
    const push = env.take("push");
    expect(push.payload.operations).toEqual([A]);
    await push.deliver(); // succeeds on the server (n = 1)
    await flush();
    expect(pullCalls(env)).toHaveLength(0); // before awaiting p: fail fast
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(0); // the response is not brought across the reset
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("logout during an N1 follow-up pull that fails: nothing is recorded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    await push.deliver();
    await flush();
    const pull1 = env.take("pull");
    await logout(env);
    env.store.dispatch(env.actions.useEntities([ENTITY]));
    env.follow();
    pull1.fail(networkFailed());
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.state().error).toBeUndefined();
  });

  // A session switch without logout (s1 -> s2) is not a boundary: the state
  // and the followed entities are kept, and the server state of an entity
  // does not depend on the session, so follow-up pulls run with s2.
  it("switch to a different session (s1 -> s2) without logout while the push is in flight: caught up with a pull in s2", async () => {
    const env = await createSyncEnv();
    setSession(env, "s1");
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    expect(call.args[1]).toBe("s1");
    // setSession with the user keeps the info while the push is in flight
    // (ADR-0014): the re-follow (v0) is explicit.
    setSession(env, "s2");
    env.follow();
    await call.deliver();
    await flush();
    const pull = env.take("pull");
    expect(pull.args[1]).toBe("s2");
    await pull.deliver();
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.state().error).toBeUndefined();
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
    expect(env.state().network.requests).toEqual([]);
  });

  it("session switch (s1 -> s2, same lineage) during an N1 follow-up pull that fails: commits removed, error recorded in s2 with the follow-up prefix", async () => {
    const env = await createSyncEnv();
    setSession(env, "s1");
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    await push.deliver(); // stale
    await flush();
    const pull1 = env.take("pull");
    expect(pull1.args[1]).toBe("s1");
    setSession(env, "s2"); // no user: the entity is not re-followed
    pull1.fail(networkFailed());
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(1); // a failure is not retried
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(
      env.state().error.message.startsWith(FOLLOW_UP_PULL_ERROR_PREFIX)
    ).toBe(true);
    expect(env.info().commits).toEqual([]); // the server has A: not re-pushed
    expect(env.state().network.requests).toEqual([]);
    const pp = env.pull();
    const manual = env.take("pull");
    expect(manual.args[1]).toBe("s2");
    await manual.deliver();
    await pp;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(101);
  });

  it("session switch (s1 -> s2, same lineage) before a stale push response: the follow-up pull runs in s2 and converges", async () => {
    const env = await createSyncEnv();
    setSession(env, "s1");
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    setSession(env, "s2"); // no user: the entity is not re-followed
    await push.deliver(); // stale
    await flush();
    const pull = env.take("pull");
    expect(pull.args[1]).toBe("s2");
    await pull.deliver();
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(101);
  });

  it("same session: setSession(s1) and a re-follow: still caught up", async () => {
    const env = await createSyncEnv();
    setSession(env, "s1");
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    setSession(env, "s1");
    env.follow(); // re-follow (v0), see above
    env.commit(B);
    await call.deliver();
    await flush();
    const pull = env.take("pull");
    expect(pull.args[1]).toBe("s1");
    await pull.deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);
    await pushAndExpectConverged(env, 11);
  });

  it("first session established while the push is in flight (null -> s1): still caught up", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    setSession(env, "s1");
    env.follow(); // re-follow (v0), see above
    await call.deliver();
    await flush();
    const pull = env.take("pull");
    expect(pull.args[1]).toBe("s1"); // the current session, not the push-time null
    await pull.deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
  });
});

describe("[R3] a failed follow-up pull after a successful push is distinguishable", () => {
  it("N1: the follow-up pull fails: type kept (NetworkFailed), message says the push succeeded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    await push.deliver(); // stale
    await flush();
    env.take("pull").fail(networkFailed("boom"));
    await p;
    expect(env.state().error).toEqual({
      type: "NetworkFailed",
      at: "local",
      message: expect.stringMatching(PUSH_SUCCEEDED),
      actionTag: action.tag,
    });
    expect(env.state().error.message).toContain("boom");
    expect(env.state().error.message).toMatch(
      /A pull is required to catch up\.$/
    );
    expect(env.info().commits).toEqual([]); // confirmed: not to be re-committed
  });

  it("N2: the catch-up pull fails: same distinct message", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const call = env.take("push");
    env.follow();
    await call.deliver();
    await flush();
    env.take("pull").fail(networkFailed());
    await p;
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(PUSH_SUCCEEDED);
  });

  it("a failed push itself keeps the raw error message", async () => {
    const env = await createSyncEnv();
    const p = env.commitAndPush(A);
    env.take("push").fail(networkFailed());
    await p;
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      message: "Network failed",
    });
  });
});

describe("[R4] a request that rejects with null / undefined", () => {
  const NO_ERROR = /without an error/;

  // Before: LocalStateUpdater.error(undefined) threw, so dispatch rejected
  // and the tag stayed in network.requests.
  it("fixed (was BUG): a push rejecting with undefined: error recorded, tag removed, commits kept", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    env.take("push").fail(undefined);
    expectAssignResult(env, await p);
    expect(env.state().error).toMatchObject({
      at: "local",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(NO_ERROR);
    expect(env.state().error.message).not.toMatch(PUSH_SUCCEEDED);
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([A]); // the push failed: kept
    expect((await env.serverEntity()).n).toBe(0);
    await pushAndExpectConverged(env, 1);
  });

  // Before: followUpPullError(undefined) threw inside runPush; its catch
  // recorded a CodeProblem and kept [A] although the server had applied A,
  // so the next push applied A twice.
  it("fixed (was BUG): N1: the follow-up pull rejects with undefined: commits removed, follow-up error recorded, tag removed", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    await deliverPatch(env, r1);
    await push.deliver(); // stale
    await flush();
    env.take("pull").fail(undefined);
    expectAssignResult(env, await p);
    expect(env.state().error).toMatchObject({
      at: "local",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(PUSH_SUCCEEDED);
    expect(env.state().error.message).toMatch(NO_ERROR);
    expect(env.info().commits).toEqual([]); // the server has A: not re-pushed
    expect(env.state().network.requests).toEqual([]);
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.controllable.pending).toHaveLength(0);
    env.commit(B);
    await pushAndExpectConverged(env, 111);
  });

  // Before: the throw escaped runPush (the catch-up was outside its try):
  // dispatch rejected and the tag stayed in network.requests.
  it("fixed (was BUG): N2: the catch-up pull rejects with null: follow-up error recorded, tag removed", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const call = env.take("push");
    env.follow(); // v0 snapshot, commits []
    await call.deliver(); // server n=1
    await flush();
    env.take("pull").fail(null);
    expectAssignResult(env, await p);
    expect(env.state().error).toMatchObject({
      at: "local",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(PUSH_SUCCEEDED);
    expect(env.state().error.message).toMatch(NO_ERROR);
    expect(env.info().commits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    expect(pullCalls(env)).toHaveLength(1);
    expect(env.controllable.pending).toHaveLength(0);
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
  });
  // Before: delete / login passed the raw rejection reason to
  // LocalStateUpdater.error, which threw on null: dispatch rejected and the
  // tag stayed in network.requests.
  it("fixed (was BUG): a delete rejecting with null: error recorded, tag removed, entity kept", async () => {
    const env = await createSyncEnv();
    const action = env.actions.delete({ entityName: ENTITY, id: env.id });
    const d = env.store.dispatch(action);
    env.take("delete").fail(null);
    expectAssignResult(env, await d);
    expect(env.state().error).toMatchObject({
      at: "local",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(NO_ERROR);
    expect(env.state().network.requests).toEqual([]);
    expect(env.info()).toBeDefined();
  });

  it("fixed (was BUG): a login rejecting with null: error recorded, tag removed", async () => {
    const env = await createSyncEnv();
    const action = env.actions.login({
      entityName: "user",
      credentials: {},
    } as any);
    const l = env.store.dispatch(action);
    await flush();
    env.take("login").fail(null);
    expectAssignResult(env, await l);
    expect(env.state().error).toMatchObject({
      at: "local",
      actionTag: action.tag,
    });
    expect(env.state().error.message).toMatch(NO_ERROR);
    expect(env.state().network.requests).toEqual([]);
  });
});

describe("[E] resolveError", () => {
  it("clears only the recorded error: offline flag, unreached commits and local commits are kept; a repush then converges", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    env.take("push").fail(networkFailed());
    await p;
    const before = env.state();
    expect(before.error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(before.network.isOnline).toBe(false);
    expect(before.unreachedCommits).toHaveLength(1);

    expectAssignResult(
      env,
      await env.store.dispatch(env.actions.resolveError())
    );
    expect(env.state()).not.toHaveProperty("error");
    const { error: _error, ...rest } = before;
    expect(env.state()).toEqual(rest);
    expect(env.info().commits).toEqual([A]);
    expect(env.controllable.pending).toHaveLength(0);

    // Without an error, resolveError changes nothing.
    const cleared = env.state();
    expectAssignResult(
      env,
      await env.store.dispatch(env.actions.resolveError())
    );
    expect(env.state()).toEqual(cleared);

    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([A]);
    await re.deliver();
    await r;
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.info().origin.n).toBe(1);
  });
});
