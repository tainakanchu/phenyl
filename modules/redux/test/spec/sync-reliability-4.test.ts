/**
 * Sync-reliability tests (part 4): open issues N1 and N2 of
 * docs/synchronization.md §9. See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 *
 * Version chains are honest: every patch dispatched below carries the
 * prevVersionId / versionId the server actually produced.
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
import { createInitialState } from "../../src/reducer";
import { MAX_STALE_PUSH_PULL_ATTEMPTS } from "../../src/middleware";

const D = { $inc: { n: 1000 } };
const E = { $inc: { n: 10000 } };

const logoutAction = (env: any) =>
  env.actions.logout({
    entityName: ENTITY,
    sessionId: "s1",
    userId: "u1",
  } as any);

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

/** Local origin equals the server entity at the server's versionId. */
const expectOriginIsServer = async (env: any) => {
  expect(env.info().origin).toEqual(await env.serverEntity());
  expect(env.info().versionId).toBe(await env.serverVersionId());
};

/** Push whatever is left and deliver it, then check server and local agree. */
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

describe("[N1] stale push: the follow-up pull is itself made stale by a VersionDiff", () => {
  /**
   * Server: v0 (0) -> r1 C v1 (100) -> r2 B v2 (110) -> push A v3 (111).
   * Local: patch r1 arrives before the push response (stale push response);
   * the follow-up pull is executed from v1, then patch r2 arrives (v1 -> v2)
   * before its response is delivered: the pull response is stale.
   */
  const setup = async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const r1 = await foreignUpdate(env, C);
    const r2 = await foreignUpdate(env, B);
    await deliverPatch(env, r1);
    expect(env.info().versionId).toBe(r1.versionId);
    await push.deliver(); // server v3: 111; response based on v0: stale
    await flush();
    const pull1 = env.take("pull");
    expect(pull1.payload.versionId).toBe(r1.versionId);
    await pull1.executeOnServer(); // ops B, A
    await deliverPatch(env, r2);
    expect(env.info().versionId).toBe(r2.versionId);
    expect(env.info().origin.n).toBe(110);
    expect(env.head().n).toBe(111);
    return { env, p, action, pull1, r1, r2 };
  };

  // Before: the commit A was removed, the stale pull result was dropped and
  // the dispatch resolved normally: commits [], head n=110 vs server n=111,
  // no error.
  it("fixed (was BUG): the stale pull is retried from the current versionId; head == server with A applied once", async () => {
    const { env, p, action, pull1, r2 } = await setup();
    const seen: number[] = [];
    const unsubscribe = env.store.subscribe(() => {
      const info = env.info();
      seen.push((info.head ?? info.origin).n);
    });
    pull1.release();
    await flush();
    // Nothing assigned between attempts: A is still a local commit.
    expect(env.info().commits).toEqual([A]);
    expect(env.state().network.requests).toEqual([action.tag]);
    const pull2 = env.take("pull");
    expect(pull2.payload.versionId).toBe(r2.versionId);
    await pull2.deliver(); // op A
    const result = await p;
    unsubscribe();
    expectAssignResult(env, result);
    seen.forEach((n) => expect(n).toBe(111)); // the edit never disappears
    expect(env.info().commits).toEqual([]);
    expect(env.info().head).toBeNull();
    expect(env.info().origin.n).toBe(111);
    await expectOriginIsServer(env);
    expect((await env.serverEntity()).n).toBe(111); // A applied once ($inc)
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    expect(env.controllable.pending).toHaveLength(0);
    // A later pull brings nothing new (A is not applied twice locally).
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().origin.n).toBe(111);
    env.commit(A);
    await pushAndExpectConverged(env, 112);
  });

  it("a commit made during the retries is kept and pushed once", async () => {
    const { env, p, pull1 } = await setup();
    pull1.release();
    await flush();
    env.commit(A); // a new intent while the retry is in flight
    expect(env.info().commits).toEqual([A, A]);
    await env.take("pull").deliver();
    await p;
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(111);
    expect(env.head().n).toBe(112);
    await pushAndExpectConverged(env, 112);
  });

  it("a retry that fails: commits removed, the pull error is recorded with the push tag", async () => {
    const { env, p, action, pull1 } = await setup();
    pull1.release();
    await flush();
    env.take("pull").fail(networkFailed());
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(110);
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.state().network.requests).toEqual([]);
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().origin.n).toBe(111);
    await expectOriginIsServer(env);
  });

  it("re-follow during a retry: the retry response is discarded and the new lineage is caught up (N2)", async () => {
    const { env, p, pull1 } = await setup();
    pull1.release();
    await flush();
    const pull2 = env.take("pull");
    env.follow(); // v0 snapshot
    env.commit(B);
    await pull2.deliver();
    await flush();
    const catchUp = env.take("pull");
    expect(catchUp.payload.versionId).toBe(env.inserted.versionId);
    await catchUp.deliver();
    await p;
    expect(env.info().commits).toEqual([B]);
    await expectOriginIsServer(env);
    expect(env.head().n).toBe(121);
    expect(env.state().error).toBeUndefined();
    await pushAndExpectConverged(env, 121);
  });
});

describe("[N1] retries exhausted", () => {
  // The foreign updates happened on the server before the push, so every
  // patch below starts at the client's versionId (honest chain).
  it(`${MAX_STALE_PUSH_PULL_ATTEMPTS} stale pulls (r2, r3, r4 arrive one per attempt): commits removed, error recorded with the push tag, no exception; a manual pull converges with A once`, async () => {
    expect(MAX_STALE_PUSH_PULL_ATTEMPTS).toBe(3);
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    // Server: v0 -> r1 C -> r2 B -> r3 D -> r4 E -> push A (11111).
    const r1 = await foreignUpdate(env, C);
    const r2 = await foreignUpdate(env, B);
    const r3 = await foreignUpdate(env, D);
    const r4 = await foreignUpdate(env, E);
    await deliverPatch(env, r1);
    await push.deliver(); // stale: based on v0, local at r1
    for (const next of [r2, r3, r4]) {
      await flush();
      const pull = env.take("pull");
      expect(pull.payload.versionId).toBe(next.prevVersionId);
      await pull.executeOnServer();
      await deliverPatch(env, next);
      pull.release();
    }
    expectAssignResult(env, await p);
    await flush();
    expect(pullCalls(env)).toHaveLength(3); // no 4th pull
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([]); // not re-pushed: the server has A
    expect(env.info().versionId).toBe(r4.versionId);
    expect(env.info().origin.n).toBe(11110); // lacks A until the next pull
    expect(env.state().error).toMatchObject({
      actionTag: action.tag,
      at: "local",
    });
    expect(env.state().error.message).toMatch(/pull is required/);
    expect(env.state().network.requests).toEqual([]);
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().origin.n).toBe(11111);
    await expectOriginIsServer(env);
  });
});

describe("[N2] a discarded successful push response: the new lineage is caught up by a pull", () => {
  // Before: nothing pulled; local n=0@v0 vs server n=1 until the next pull.
  it("fixed (was BUG): push; re-follow with an older snapshot; commit B: pulled in the new lineage", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const call = env.take("push");
    env.follow(); // older snapshot (v0, n=0)
    env.commit(B);
    await call.deliver(); // server n=1
    await flush();
    expect(env.state().network.requests).toEqual([action.tag]); // until the pull is applied
    const pull = env.take("pull");
    expect(pull.payload.versionId).toBe(env.inserted.versionId);
    await pull.deliver();
    const result = await p;
    expectAssignResult(env, result);
    expect(env.controllable.pending).toHaveLength(0);
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]); // kept, not confirmed
    expect(env.head().n).toBe(11);
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    await pushAndExpectConverged(env, 11);
  });

  it("commitAndPush; polling followAll with an older snapshot: pulled in the new lineage", async () => {
    const env = await createSyncEnv();
    const p = env.commitAndPush(A);
    const call = env.take("push");
    env.store.dispatch(
      env.actions.followAll(ENTITY, [env.inserted.entity], {
        [env.id]: env.inserted.versionId,
      })
    );
    env.commit(B);
    await call.deliver();
    await flush();
    await env.take("pull").deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(11);
    expect(env.state().network.requests).toEqual([]);
    await pushAndExpectConverged(env, 11);
  });

  it("pushAndCommit; setSession with older user data: pulled in the new lineage", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(A);
    await flush();
    const call = env.take("push");
    env.store.dispatch({
      type: "phenyl/setSession",
      payload: {
        session: {
          id: "s1",
          entityName: ENTITY,
          userId: env.id,
          expiredAt: "2100-01-01T00:00:00.000Z",
        },
        user: env.inserted.entity,
        versionId: env.inserted.versionId,
      },
      tag: "set-session",
    });
    env.commit(B);
    await call.deliver(); // server n=1
    await flush();
    await env.take("pull").deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1); // A once
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(11);
    await pushAndExpectConverged(env, 11);
  });

  it("repush; re-follow with an older snapshot: pulled in the new lineage", async () => {
    const env = await createSyncEnv();
    const p1 = env.commitAndPush(A);
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toHaveLength(1);
    const p = env.repush();
    await flush();
    const call = env.take("push");
    env.follow();
    env.commit(B);
    await call.deliver(); // server n=1
    await flush();
    await env.take("pull").deliver();
    await p;
    await expectOriginIsServer(env);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(11);
  });

  it("the catch-up pull fails: the error is recorded with the push tag; no exception; commits kept", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const call = env.take("push");
    env.follow();
    env.commit(B);
    await call.deliver();
    await flush();
    env.take("pull").fail(networkFailed());
    expectAssignResult(env, await p);
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(0);
  });

  it("re-followed again during the catch-up pull: its response and failure are discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow();
    await call.deliver();
    await flush();
    const pull = env.take("pull");
    const got = await env.server.get({ entityName: ENTITY, id: env.id });
    env.follow(got.versionId, got.entity);
    env.commit(B);
    pull.fail(networkFailed());
    await p;
    expect(pullCalls(env)).toHaveLength(1); // single shot
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([B]);
    await expectOriginIsServer(env);
    await pushAndExpectConverged(env, 11);
  });

  it("logout during the catch-up pull: nothing is recorded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow();
    await call.deliver();
    await flush();
    const pull = env.take("pull");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    pull.fail(networkFailed());
    await p;
    expect(env.state()).toEqual(createInitialState());
  });

  it("no pull when the entity was unfollowed", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    await call.deliver();
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
  });

  it("no pull after logout", async () => {
    const env = await createSyncEnv();
    const p = env.commitAndPush(A);
    const call = env.take("push");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    await call.deliver();
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expect(env.state()).toEqual(createInitialState());
  });

  it("no pull for a discarded failed push", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow();
    env.commit(B);
    call.fail(networkFailed());
    await p;
    await flush();
    expect(pullCalls(env)).toHaveLength(0);
    expect(env.state().error).toBeUndefined();
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.info().commits).toEqual([B]);
  });
});

describe("[pull] a pull result is computed and assigned in the same synchronous stretch", () => {
  it("public pull: a commit dispatched right after the response arrives is kept", async () => {
    const env = await createSyncEnv();
    await foreignUpdate(env, C);
    const pp = env.pull();
    const call = env.take("pull");
    await call.executeOnServer();
    call.release();
    queueMicrotask(() => env.commit(B));
    await pp;
    await flush();
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(100);
    expect(env.head().n).toBe(110);
  });

  it("N2 catch-up pull: a commit dispatched right after the response arrives is kept", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow();
    await call.deliver(); // server n=1
    await flush();
    const pull = env.take("pull");
    await pull.executeOnServer();
    pull.release();
    queueMicrotask(() => env.commit(B));
    await p;
    await flush();
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(1);
    expect(env.head().n).toBe(11);
    expect(env.state().network.requests).toEqual([]);
  });
});
