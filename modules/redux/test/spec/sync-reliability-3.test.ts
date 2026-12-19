/**
 * Sync-reliability tests (part 3): lineage (generation) rule, failures after
 * the entity was removed, ordering of the stale-push follow-up pull, repush
 * bookkeeping. See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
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
  itReduxOnly,
  expectResolvedResult,
  unreachedEntry,
} from "../sync-helper";
import { createInitialState } from "../../src/reducer";

const logoutAction = (env: any) =>
  env.actions.logout({
    entityName: ENTITY,
    sessionId: "s1",
    userId: "u1",
  } as any);

const patchAction = (
  env: any,
  prevVersionId: string,
  versionId: string,
  operation: any
) => ({
  type: "phenyl/patch",
  payload: {
    entityName: ENTITY,
    id: env.id,
    prevVersionId,
    versionId,
    operation,
  },
  tag: "patch-tag",
});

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

/**
 * N2: a successful push response of an older lineage is followed by one pull
 * in the new lineage (same dispatch). Delivers it and returns the call.
 */
const deliverCatchUpPull = async (env: any) => {
  await flush();
  const pull = env.take("pull");
  await pull.deliver();
  return pull;
};

describe("[A] re-follow while a push is in flight (lineage rule)", () => {
  // Before: the stale path matched the in-flight [A] against the new
  // (deep-equal) commit A and dropped it: local n=1, server n=1, the second
  // increment was never sent.
  it("fixed (was BUG): push; re-follow from the server (version moved); equal commit; response is discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    await call.executeOnServer(); // server n=1
    const got = await env.server.get({ entityName: ENTITY, id: env.id });
    env.follow(got.versionId, got.entity);
    env.commit(A); // a new intent: head n=2
    call.release();
    // N2: catch-up pull in the new lineage (nothing new on the server).
    const pull = await deliverCatchUpPull(env);
    expect(pull.payload.versionId).toBe(got.versionId);
    await p;
    await flush();
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().versionId).toBe(got.versionId);
    expect(env.head().n).toBe(2);
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
    await pushAndExpectConverged(env, 2);
  });

  it("fixed (was BUG): push; re-follow at the same version; equal commit; response is discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow(); // same v0 entity, commits []
    env.commit(A);
    await call.deliver(); // server n=1
    // N2: the new lineage (v0) is older than the server: caught up by a pull.
    await deliverCatchUpPull(env);
    await p;
    await flush();
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.head().n).toBe(2);
    await pushAndExpectConverged(env, 2);
  });

  it("commitAndPush: the response of the old lineage is discarded", async () => {
    const env = await createSyncEnv();
    const p = env.commitAndPush(A);
    const call = env.take("push");
    env.follow();
    env.commit(A);
    await call.deliver();
    await deliverCatchUpPull(env); // N2
    await p;
    await flush();
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(1);
    expect(env.state().network.requests).toEqual([]);
    await pushAndExpectConverged(env, 2);
  });

  it("pushAndCommit: the response of the old lineage is discarded", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(A);
    await flush();
    const call = env.take("push");
    env.follow();
    env.commit(A);
    await call.deliver(); // server n=1
    await deliverCatchUpPull(env); // N2
    await p;
    await flush();
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(1);
    expect(env.state().network.requests).toEqual([]);
    await pushAndExpectConverged(env, 2);
  });

  it("a failed push of the old lineage records nothing (no error, offline or unreached entry)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.follow();
    call.fail(networkFailed());
    await p;
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.isOnline).toBe(true);
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
  });

  it("phenyl/reset then re-follow: the response of the old lineage is discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.store.dispatch(env.actions.reset());
    env.store.dispatch(env.actions.useEntities([ENTITY]));
    env.follow();
    env.commit(A);
    await call.deliver();
    await p;
    await flush();
    // No N2 catch-up across a logout / reset (session boundary).
    expect(
      env.controllable.all.filter((c: any) => c.method === "pull")
    ).toHaveLength(0);
    expect(env.info().origin.n).toBe(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.state().error).toBeUndefined();
    // Next push from v0: the server returns the first A as a master op.
    await pushAndExpectConverged(env, 2);
  });

  it("logout then login-less re-follow: the response of the old lineage is discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    env.store.dispatch(env.actions.useEntities([ENTITY]));
    env.follow();
    env.commit(A);
    await call.deliver();
    await p;
    await flush();
    // No N2 catch-up across a logout / reset (session boundary).
    expect(
      env.controllable.all.filter((c: any) => c.method === "pull")
    ).toHaveLength(0);
    expect(env.info().origin.n).toBe(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.state().error).toBeUndefined();
    // Next push from v0: the server returns the first A as a master op.
    await pushAndExpectConverged(env, 2);
  });

  it("followAll: the response of the old lineage is discarded", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.store.dispatch(
      env.actions.followAll(ENTITY, [env.inserted.entity], {
        [env.id]: env.inserted.versionId,
      })
    );
    env.commit(A);
    await call.deliver();
    await deliverCatchUpPull(env); // N2
    await p;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([A]);
    await pushAndExpectConverged(env, 2);
  });

  // ADR-0014: setSession / login never drop the user's commits. While a
  // request of the user is in flight, the entity info and its lineage are
  // kept (only the session is set), so the response is applied as usual.
  it("setSession with the user entity while its push is in flight: the info and lineage are kept, the response is applied", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    const before = env.info();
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
    expect(env.state().session.id).toBe("s1");
    expect(env.info()).toEqual(before);
    env.commit(A);
    await call.deliver();
    await p;
    expect(env.controllable.all.map((c: any) => c.method)).toEqual(["push"]);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([A]);
    await pushAndExpectConverged(env, 2);
  });

  it("setSession without a user does not change the lineage", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.store.dispatch({
      type: "phenyl/setSession",
      payload: {
        session: {
          id: "s1",
          entityName: "user",
          userId: "u1",
          expiredAt: "2100-01-01T00:00:00.000Z",
        },
      },
      tag: "set-session",
    });
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(1);
  });

  it("without re-follow, the normal path still confirms the commit (no regression)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.commit(A);
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(1);
    await pushAndExpectConverged(env, 2);
  });
});

describe("[B] push failures after the entity was removed", () => {
  it("fixed (was BUG): logout, then the in-flight push fails: state stays the initial state; repush resolves", async () => {
    const env = await createSyncEnv();
    const p1 = env.commitAndPush(A);
    const call = env.take("push");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    call.fail(networkFailed());
    await p1;
    expect(env.state()).toEqual(createInitialState());
    expectResolvedResult(env, await env.repush());
    expect(env.controllable.pending).toHaveLength(0);
  });

  it("fixed (was BUG): unfollow, then the in-flight push fails: no error, offline or unreached entry", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const call = env.take("push");
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    call.fail(networkFailed());
    await p1;
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.isOnline).toBe(true);
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
  });

  itReduxOnly(
    "repush drops an entry whose entity is missing and continues with the others",
    async () => {
      const env = await createSyncEnv();
      const other = await env.server.insertAndGet({
        entityName: ENTITY,
        value: { n: 0, tags: [] },
      });
      const otherId = other.entity.id;
      env.store.dispatch(
        env.actions.follow(ENTITY, other.entity, other.versionId)
      );
      env.commit(A);
      env.store.dispatch(
        env.actions.commit({ entityName: ENTITY, id: otherId, operation: B })
      );
      const p1 = env.push();
      env.take("push").fail(networkFailed());
      await p1;
      const p2 = env.store.dispatch(
        env.actions.push({ entityName: ENTITY, id: otherId })
      );
      env.take("push").fail(networkFailed());
      await p2;
      expect(env.state().unreachedCommits).toHaveLength(2);

      // The first entity disappears without unfollow (e.g. a restored state).
      const s = env.state();
      const entities = { ...s.entities[ENTITY] };
      delete entities[env.id];
      env.store.dispatch(
        env.actions.replace({ ...s, entities: { [ENTITY]: entities } })
      );

      const r = env.repush();
      await flush();
      const re = env.take("push");
      expect(re.payload.id).toBe(otherId);
      expect(re.payload.operations).toEqual([B]);
      await re.deliver();
      await r;
      expect(env.state().unreachedCommits).toEqual([]);
      expect(env.state().network.requests).toEqual([]);
      const otherOnServer = await env.server.get({
        entityName: ENTITY,
        id: otherId,
      });
      expect(otherOnServer.entity.n).toBe(10);
    }
  );

  it("a delete failing after logout records nothing", async () => {
    const env = await createSyncEnv();
    const d = env.store.dispatch(
      env.actions.delete({ entityName: ENTITY, id: env.id })
    );
    const call = env.take("delete");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    call.fail(networkFailed());
    await d;
    expect(env.state()).toEqual(createInitialState());
  });

  it("delete success removes the unreached entries of the entity", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    const d = env.store.dispatch(
      env.actions.delete({ entityName: ENTITY, id: env.id })
    );
    env.take("delete").respondWith({ n: 1 });
    await d;
    expect(env.state().unreachedCommits).toEqual([]);
  });
});

describe("[C] stale push: the follow-up pull happens before anything is assigned", () => {
  const setupStale = async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    await env.store.dispatch(patchAction(env, v0, res.versionId, C));
    expect(env.head().n).toBe(101);
    return { env, p, push, action, res };
  };

  it("no subscriber ever sees a state without A when the pull succeeds", async () => {
    const { env, p, push } = await setupStale();
    const seen: number[] = [];
    const unsubscribe = env.store.subscribe(() => {
      const info = env.info();
      seen.push((info.head ?? info.origin).n);
    });
    await push.deliver(); // server: 101
    await flush();
    await env.take("pull").deliver();
    await p;
    unsubscribe();
    expect(seen.length).toBeGreaterThan(0);
    seen.forEach((n) => expect(n).toBe(101));
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(101);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.state().network.requests).toEqual([]);
  });

  it("the push tag stays in network.requests until the follow-up pull is applied", async () => {
    const { env, p, push, action } = await setupStale();
    await push.deliver();
    await flush();
    expect(env.state().network.requests).toEqual([action.tag]);
    await env.take("pull").deliver();
    await p;
    expect(env.state().network.requests).toEqual([]);
  });

  it("a commit made while the follow-up pull is in flight is kept", async () => {
    const { env, p, push } = await setupStale();
    await push.deliver();
    await flush();
    env.commit(B);
    expect(env.info().commits).toEqual([A, B]);
    await env.take("pull").deliver();
    await p;
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(101);
    expect(env.head().n).toBe(111);
    await pushAndExpectConverged(env, 111);
  });

  it("if the follow-up pull fails, the confirmed commits are still removed and the error is recorded", async () => {
    const { env, p, push, action } = await setupStale();
    await push.deliver();
    await flush();
    expect(env.info().commits).toEqual([A]); // nothing assigned yet
    env.take("pull").fail(networkFailed());
    await p;
    expect(env.info().commits).toEqual([]); // not re-pushed (server has A)
    expect(env.info().origin.n).toBe(100); // behind until the next pull
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.state().network.requests).toEqual([]);
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().origin.n).toBe(101);
    expect((await env.serverEntity()).n).toBe(101);
  });

  // The patch below is fabricated (it skips the version of A), so origin ends
  // at 110 against the server's 111; see "[N1]" for a realistic version chain.
  it("a follow-up pull response made stale by a patch is not applied; it is retried from the patched versionId (N1)", async () => {
    const { env, p, push, res } = await setupStale();
    await push.deliver(); // server v2: 101
    await flush();
    const pull = env.take("pull");
    await pull.executeOnServer();
    const res2 = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    await env.store.dispatch(
      patchAction(env, res.versionId, res2.versionId, B)
    );
    // origin is 110 (patched) and A still a commit: head 111
    expect(env.head().n).toBe(111);
    pull.release();
    await flush();
    expect(env.info().commits).toEqual([A]); // nothing assigned between attempts
    const retry = env.take("pull");
    expect(retry.payload.versionId).toBe(res2.versionId);
    await retry.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().versionId).toBe(res2.versionId);
    expect(env.info().origin.n).toBe(110);
    expect(env.state().error).toBeUndefined();
  });

  it("re-follow while the follow-up pull is in flight: both responses are discarded; the new lineage is caught up (N2)", async () => {
    const { env, p, push } = await setupStale();
    await push.deliver();
    await flush();
    const pull = env.take("pull");
    env.follow();
    env.commit(A);
    await pull.deliver();
    const catchUp = await deliverCatchUpPull(env);
    expect(catchUp.payload.versionId).toBe(env.inserted.versionId);
    await p;
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(101);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.state().network.requests).toEqual([]);
  });
});

describe("[D] repush after the commits were already flushed", () => {
  it("fixed (was BUG): a repush queued behind a commitAndPush that pushed everything sends nothing", async () => {
    const env = await createSyncEnv();
    const p1 = env.commitAndPush(A);
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);
    const p2 = env.commitAndPush(B); // in flight with [A, B]
    const rp = env.repush(); // queued behind
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([A, B]);
    await c2.deliver();
    await p2;
    await rp;
    await flush();
    expect(env.controllable.pending).toHaveLength(0); // no push with operations: []
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });
});

describe("[H] pushAndCommit on an entity that was never followed", () => {
  it("rejects without leaving its tag in network.requests", async () => {
    const env = await createSyncEnv();
    await expect(
      env.store.dispatch(
        env.actions.pushAndCommit({
          entityName: ENTITY,
          id: "unknown",
          operation: A,
        })
      )
    ).rejects.toThrow(/No entity found/);
    expect(env.state().network.requests).toEqual([]);
    expect(env.controllable.pending).toHaveLength(0);
  });
});

describe("[H] pushAndCommit reads the commits right before sending", () => {
  it("a commit dispatched synchronously after pushAndCommit is pushed with it (as before)", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    env.commit(B);
    await flush();
    const call = env.take("push");
    expect(call.payload.operations).toEqual([B, C]);
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(110);
    expect((await env.serverEntity()).n).toBe(110);
  });

  it("a follow dispatched synchronously after pushAndCommit: the new lineage is sent and applied", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.pushAndCommit(C);
    env.follow(); // discards A before the request is sent
    await flush();
    const call = env.take("push");
    expect(call.payload.operations).toEqual([C]);
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(100);
    expect((await env.serverEntity()).n).toBe(100);
  });
});

describe("[robustness] malformed responses", () => {
  it("a push response that cannot be applied is recorded as an error; the tag is removed and commits kept", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    env.take("push").respondWith({ hasEntity: 0, versionId: "broken" }); // no operations
    // Verified by a pull (ADR-0009): the base versionId, not applied.
    await flush();
    await env.take("pull").deliver();
    await p;
    expect(env.state().error).toMatchObject({ actionTag: action.tag });
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().versionId).toBe(env.inserted.versionId);
  });

  it("a follow-up pull response that cannot be applied is handled like a failed pull", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    const push = env.take("push");
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    await env.store.dispatch(patchAction(env, v0, res.versionId, C));
    await push.deliver();
    await flush();
    env.take("pull").respondWith({ pulled: 1, versionId: "broken" }); // no operations
    await p;
    expect(env.info().commits).toEqual([]); // confirmed: not pushed again
    expect(env.info().origin.n).toBe(100);
    expect(env.state().error).toMatchObject({ actionTag: action.tag });
    expect(env.state().network.requests).toEqual([]);
  });
});
