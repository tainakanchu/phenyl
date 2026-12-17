/**
 * Sync-reliability characterization tests (part 2: H6-H11 + new findings).
 * See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 */
import {
  createSyncEnv,
  A,
  B,
  C,
  ENTITY,
  flush,
  networkFailed,
} from "../sync-helper";

const badRequest = () => {
  const e: any = new Error("bad request");
  e.type = "BadRequest";
  e.at = "server";
  return e;
};

const logoutAction = (env: any) =>
  env.actions.logout({ entityName: "counter", sessionId: "s1", userId: "u1" } as any);

describe("[H6] logout while a push is in flight", () => {
  // CORRECT: a response for a request issued before logout/reset should be
  // discarded silently: state stays the initial state (entities {}, no error).
  it("current behavior (BUG): diff push response after reset sets a spurious error (getEntityInfo throws inside try)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");

    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    expect(env.state().entities).toEqual({});
    expect(env.state().network.requests).toEqual([]); // in-flight tag wiped by reset

    await push.deliver();
    await p;
    expect(env.state().entities).toEqual({});
    expect(env.state().error).toMatchObject({ actionTag: expect.any(String) });
    expect(env.state().error.message).toMatch(/LocalStateFinder#getEntityInfo\(\)\. No entityName found: "counter"/);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1); // push was applied on the server anyway
  });

  // CORRECT: entities stays {} after logout (previous user's data must not reappear).
  it("current behavior (BUG): full-entity push response after reset re-creates the entity of the logged-out session", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null);
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    expect(env.state().entities).toEqual({});

    await push.deliver();
    await p;
    expect(Object.keys(env.state().entities)).toEqual([ENTITY]);
    expect(env.state().entities[ENTITY][env.id].origin.n).toBe(1);
    expect(env.state().error).toBeUndefined();
  });

  // Design note (no fix asserted): when client.logout rejects, dispatch()
  // returns a rejected promise; no state.error is recorded and the local
  // state (entities, commits) is NOT reset.
  it("current behavior (OK/NOTE): logout rejection propagates to the dispatch caller and leaves state untouched", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const before = env.state();
    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").fail(new Error("logout failed"));
    await expect(lo).rejects.toThrow("logout failed");
    expect(env.state()).toBe(before);
    expect(env.state().error).toBeUndefined();
  });
});

describe("[H7] NetworkFailed on a push that the server actually saved", () => {
  // PROTOCOL LIMITATION: without an idempotency key / client-side op ids the
  // client cannot know the push reached the server. Ideal: server.n === 1 after
  // repush (repush recognised as duplicate) and local origin.n === 1.
  it("current behavior (PROTOCOL LIMITATION): repush applies the op a second time on the server", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    await push.executeOnServer(); // saved: server n = 1
    push.fail(networkFailed()); // ...but the response is lost
    await p;
    expect(env.info().commits).toEqual([A]);
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 1 }]);
    expect(env.state().network.isOnline).toBe(false);
    expect(env.state().error.type).toBe("NetworkFailed");
    expect((await env.serverEntity()).n).toBe(1);

    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload).toMatchObject({ versionId: v0, operations: [A] });
    await re.deliver();
    await r;
    expect((await env.serverEntity()).n).toBe(2); // applied twice
    expect(env.info().origin.n).toBe(2); // local follows the (wrong) server value
    expect(env.info().commits).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([]);
    // Note: repush does not set network.isOnline back to true.
    expect(env.state().network.isOnline).toBe(false);
  });
});

describe("[H8] unreachedCommits bookkeeping (count based)", () => {
  it("current behavior (OK): failed [A], then successful push of [A,B] clears unreachedCommits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 1 }]);
    env.commit(B);
    const p2 = env.push();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([A, B]);
    await c2.deliver();
    await p2;
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.info().origin.n).toBe(11);
    expect((await env.serverEntity()).n).toBe(11);
  });

  it("current behavior (OK): two failures produce [{1},{1}]; first repush $pull removes both (deep-equal) but the loop still pushes B", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    env.commit(B);
    const p2 = env.push();
    env.take("push").fail(networkFailed());
    await p2;
    const entry = { entityName: ENTITY, id: env.id, commitCount: 1 };
    expect(env.state().unreachedCommits).toEqual([entry, entry]);

    const r = env.repush();
    await flush();
    const c1 = env.take("push");
    expect(c1.payload.operations).toEqual([A]);
    await c1.deliver();
    await flush();
    expect(env.state().unreachedCommits).toEqual([]); // both removed at once
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B]);
    await c2.deliver();
    await r;
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  // CORRECT: after push#2 ([A,B]) fails and push#1 ([A]) succeeds, B is still
  // unreached: unreachedCommits === [{entityName, id, commitCount: 1}] so that
  // repush sends B.
  it("current behavior (BUG): older successful push clears the unreached entry recorded by a newer failed push", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    env.commit(B);
    const p2 = env.push();
    const c2 = env.take("push");
    c2.fail(networkFailed());
    await p2;
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 2 }]);
    await c1.deliver();
    await p1;
    expect(env.info().commits).toEqual([B]);
    expect(env.state().unreachedCommits).toEqual([]); // B forgotten by repush
    const r = env.repush();
    await r;
    expect(env.controllable.pending).toHaveLength(0); // repush sends nothing
  });

  // CORRECT: when local commits are discarded/replaced (full-entity pull),
  // the unreached entry for them should be removed (unreachedCommits === []).
  it("current behavior (BUG): full-entity pull leaves a stale unreached entry; repush then pushes an unrelated later commit", async () => {
    const env = await createSyncEnv();
    env.follow(null);
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().commits).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 1 }]);

    env.commit(B); // never attempted
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([B]);
    await re.deliver();
    await r;
    expect((await env.serverEntity()).n).toBe(10);
  });

  // CORRECT (NEW issue): repush should skip/drop entries for entities that are
  // no longer followed; unreachedCommits === [] and repush resolves.
  it("current behavior (BUG): unreached entry for an unfollowed entity makes every repush reject", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    await expect(env.repush()).rejects.toThrow(/No id found in entityName: "counter"/);
    expect(env.state().unreachedCommits).toHaveLength(1);
    await expect(env.repush()).rejects.toThrow(/No id found/);
  });

  // NOTE: push with `until` that does not cover all commits never clears the
  // unreached entry; it is consumed by a later repush with count-based slicing.
  it("current behavior (OK/NOTE): partial push (until) keeps the unreached entry; repush pushes the next N commits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    env.commit(B);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 2 }]);
    env.commit(C);
    const p2 = env.push(1);
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([A]);
    await c2.deliver();
    await p2;
    expect(env.info().commits).toEqual([B, C]);
    expect(env.state().unreachedCommits).toEqual([{ entityName: ENTITY, id: env.id, commitCount: 2 }]);
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([B, C]); // C was never "unreached"
    await re.deliver();
    await r;
    expect((await env.serverEntity()).n).toBe(111);
    expect(env.info().origin.n).toBe(111);
  });
});

describe("[H9] pushAndCommit", () => {
  it("current behavior (OK): op is NOT in head while in flight (commit result discarded); applied to origin on success", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    await flush();
    const call = env.take("push");
    expect(call.payload.operations).toEqual([C]);
    expect(env.info().commits).toEqual([]);
    expect(env.head().n).toBe(0);
    expect(env.state().network.requests).toHaveLength(1);
    await call.deliver();
    await p;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
  });

  it("current behavior (OK): on failure the op never appears locally", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    await flush();
    env.take("push").fail(badRequest());
    await p;
    expect(env.head().n).toBe(0);
    expect(env.info().commits).toEqual([]);
    expect(env.state().error.type).toBe("BadRequest");
  });

  // NOTE: NetworkFailed in pushAndCommit neither marks offline nor records
  // unreached commits (unlike push / commitAndPush). Consistent with "not committed".
  it("current behavior (OK/NOTE): NetworkFailed does not set isOnline=false nor unreachedCommits", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    await flush();
    env.take("push").fail(networkFailed());
    await p;
    expect(env.state().network.isOnline).toBe(true);
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().error.type).toBe("NetworkFailed");
  });

  // CORRECT (NEW issue): commits made while pushAndCommit is in flight survive:
  // origin.n === 100, commits === [B], head.n === 110.
  // Cause: synchronize() slices entityInfo.commits by operations.length, which
  // includes the pushAndCommit op that was never in commits.
  it("current behavior (BUG): a commit made during pushAndCommit is dropped on success", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    await flush();
    const call = env.take("push");
    env.commit(B);
    expect(env.head().n).toBe(10);
    await call.deliver();
    await p;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([]); // B lost
    expect(env.head().n).toBe(100);
    expect((await env.serverEntity()).n).toBe(100);
  });

  // CORRECT: with pre-existing commits [A] and B committed during flight:
  // origin.n === 101, commits === [B], head.n === 111.
  it("current behavior (BUG): with pre-existing commits, the commit made during flight is dropped", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.pushAndCommit(C);
    await flush();
    const call = env.take("push");
    expect(call.payload.operations).toEqual([A, C]);
    env.commit(B);
    await call.deliver();
    await p;
    expect(env.info().origin.n).toBe(101);
    expect(env.info().commits).toEqual([]);
  });
});

describe("[H10] network.requests bookkeeping", () => {
  it("current behavior (OK): interleaved requests completing out of order are all removed", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    const p2 = env.push();
    const c2 = env.take("push");
    expect(env.state().network.requests).toHaveLength(2);
    c2.fail(badRequest());
    await p2;
    expect(env.state().network.requests).toHaveLength(1);
    await c1.deliver();
    await p1;
    expect(env.state().network.requests).toEqual([]);
  });

  it("current behavior (OK): the same tag dispatched twice is removed one at a time", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p1 = env.store.dispatch(action);
    const p2 = env.store.dispatch(action);
    expect(env.state().network.requests).toEqual([action.tag, action.tag]);
    env.take("push").fail(badRequest());
    await p1;
    expect(env.state().network.requests).toEqual([action.tag]);
    env.take("push").fail(badRequest());
    await p2;
    expect(env.state().network.requests).toEqual([]);
  });

  // NOTE (NEW): pull does not register a network request and has no error
  // handling: a failing pull rejects the dispatch promise and records no state.error.
  it("current behavior (NOTE): pull is not tracked in network.requests and its errors are not stored", async () => {
    const env = await createSyncEnv();
    const pp = env.pull();
    expect(env.state().network.requests).toEqual([]);
    env.take("pull").fail(networkFailed());
    await expect(pp).rejects.toThrow("Network failed");
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.isOnline).toBe(true);
  });
});

describe("[H11] response ordering inversion", () => {
  // CORRECT: a pull response computed before a later push must not roll the
  // versionId back: after it arrives versionId === v1, origin.n === 1; the next
  // pull returns no ops and local == server == 1.
  it("current behavior (BUG): stale pull response rolls versionId back -> next pull applies A again", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    const pp = env.pull();
    const pull = env.take("pull");
    await pull.executeOnServer(); // server answers "nothing new since v0"

    env.commit(A);
    const p = env.push();
    await env.take("push").deliver();
    await p;
    const v1 = await env.serverVersionId();
    expect(env.info()).toMatchObject({ versionId: v1, commits: [] });
    expect(env.info().origin.n).toBe(1);

    pull.release(); // old response arrives late
    await pp;
    expect(env.info().versionId).toBe(v0); // rolled back
    expect(env.info().origin.n).toBe(1);

    const pp2 = env.pull();
    const pull2 = env.take("pull");
    expect(pull2.payload.versionId).toBe(v0);
    await pull2.deliver();
    await pp2;
    expect(env.info().origin.n).toBe(2); // A applied twice locally
    expect((await env.serverEntity()).n).toBe(1);
  });

  // The reverse inversion (push executed first, pull response delivered first)
  // is covered by [H4].
});
