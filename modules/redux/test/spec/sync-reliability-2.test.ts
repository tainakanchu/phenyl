/**
 * Sync-reliability characterization tests (part 2: H6-H11 + new findings).
 * See sync-reliability.test.ts for conventions.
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
  expectAssignResult,
  expectResolvedResult,
  unreachedEntry,
} from "../sync-helper";

const badRequest = () => {
  const e: any = new Error("bad request");
  e.type = "BadRequest";
  e.at = "server";
  return e;
};

const logoutAction = (env: any) =>
  env.actions.logout({
    entityName: "counter",
    sessionId: "s1",
    userId: "u1",
  } as any);

describe("[H6] logout while a push is in flight", () => {
  // CORRECT: a response for a request issued before logout/reset should be
  // discarded silently: state stays the initial state (entities {}, no error).
  it("fixed (was BUG): diff push response after reset is discarded silently (no spurious error)", async () => {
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
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1); // push was applied on the server anyway
  });

  // CORRECT: entities stays {} after logout (previous user's data must not reappear).
  it("fixed (was BUG): full-entity push response after reset does not re-create the entity of the logged-out session", async () => {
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
    expect(push.serverResult.hasEntity).toBe(1);
    await p;
    expect(env.state().entities).toEqual({});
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
  // PROTOCOL LIMITATION without operation ids on the wire (operationIdDedup
  // "off", or a server before ADR-0012): the client cannot know the push
  // reached the server.
  it("current behavior without operation ids on the wire (PROTOCOL LIMITATION): repush applies the op a second time on the server", async () => {
    const env = await createSyncEnv({ operationIdDedup: "off" });
    const v0 = env.inserted.versionId;
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    await push.executeOnServer(); // saved: server n = 1
    push.fail(networkFailed()); // ...but the response is lost
    await p;
    expect(env.info().commits).toEqual([A]);
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);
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

  it("fixed (Phase 6, ADR-0012): the repush carries the same operation ids and the server applies the op once", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const [commitId] = env.info().commitIds;
    const p = env.push();
    const push = env.take("push");
    expect(push.payload.operationIds).toEqual([commitId]);
    await push.executeOnServer(); // saved: server n = 1
    push.fail(networkFailed()); // ...but the response is lost
    await p;
    expect(env.info().commits).toEqual([A]);
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);

    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload).toMatchObject({
      versionId: v0,
      operations: [A],
      operationIds: [commitId],
    });
    await re.deliver();
    expect(re.serverResult).toMatchObject({
      hasEntity: 1,
      appliedOperationIds: [],
      duplicateOperationIds: [commitId],
    });
    await r;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([]);
  });
});

describe("[H8] unreachedCommits bookkeeping (by operation id since ADR-0007; count based before)", () => {
  it("current behavior (OK): failed [A], then successful push of [A,B] clears unreachedCommits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);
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

  // Changed with operation ids (was "current behavior (OK)": two equal
  // count-only entries [{1},{1}], and the first repush's $pull removed both
  // by deep equality while the loop still pushed B). Now each failure
  // records the ids it did not record yet: [A] then [B], and each repush
  // removes only its own entry.
  it("changed with operation ids: two failures produce one entry per commit (by id); each repush removes only its own entry", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    env.commit(B);
    const p2 = env.push();
    env.take("push").fail(networkFailed());
    await p2;
    const [idA, idB] = env.info().commitIds;
    expect(env.state().unreachedCommits).toEqual([
      unreachedEntry(env, [idA]),
      unreachedEntry(env, [idB]),
    ]);

    const r = env.repush();
    await flush();
    const c1 = env.take("push");
    expect(c1.payload.operations).toEqual([A]);
    await c1.deliver();
    await flush();
    expect(env.state().unreachedCommits).toEqual([unreachedEntry(env, [idB])]);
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
  // Fixed by per-entity serialization: push#2 starts after push#1 succeeded
  // and sends only [B]; its failure records exactly B. (The count-based
  // bookkeeping itself is unchanged.)
  it("fixed (was BUG): a failed push queued behind a successful one leaves B unreached; repush sends B", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    env.commit(B);
    const p2 = env.push();
    await c1.deliver();
    await p1;
    expect(env.info().commits).toEqual([B]);
    await flush();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B]);
    c2.fail(networkFailed());
    await p2;
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([B]);
    await re.deliver();
    await r;
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.info().origin.n).toBe(11);
  });

  // CORRECT: when local commits are discarded/replaced (full-entity pull),
  // the unreached entry for them should be removed (unreachedCommits === []).
  // Since the [H5] fix a full-entity pull keeps the local commits, so the
  // entry stays valid and repush sends the commit it was recorded for.
  // (Commits discarded by a "phenyl/follow" action: since N4 the follow
  // removes the entries of the entity, see the test below.)
  it("fixed (was BUG): full-entity pull keeps the unreached commit, so repush pushes it (not a later commit)", async () => {
    const env = await createSyncEnv();
    env.follow(null);
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    const pp = env.pull();
    await env.take("pull").deliver();
    await pp;
    expect(env.info().commits).toEqual([A]);
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry(env, env.info().commitIds), commitCount: 1 },
    ]);

    env.commit(B); // never attempted
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([A]);
    await re.deliver();
    await r;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);
    expect(env.state().unreachedCommits).toEqual([]);
  });

  // CORRECT: when local commits are discarded/replaced, the unreached entry
  // for them should be removed (unreachedCommits === []).
  // Fixed (N4): follow / followAll / setSession / login remove the entries of
  // the entity they follow again (and, by id, an entry whose commits are gone
  // sends nothing; see sync-reliability-7).
  it("fixed (was BUG, N4): re-follow removes the unreached entry; repush sends nothing (B, never attempted, stays local)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toHaveLength(1);
    env.follow(); // commits discarded
    expect(env.info().commits).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([]);

    env.commit(B); // never attempted
    const r = env.repush();
    await flush();
    expect(env.controllable.pending).toEqual([]);
    expectAssignResult(env, await r);
    expect(env.info().commits).toEqual([B]);
    expect((await env.serverEntity()).n).toBe(0);
  });

  // CORRECT (NEW issue): repush should skip/drop entries for entities that are
  // no longer followed; unreachedCommits === [] and repush resolves.
  // Fixed: unfollow removes the entries of the entity, and repush drops (does
  // not throw on) entries whose entity is missing (see sync-reliability-3).
  it("fixed (was BUG): unfollow removes the unreached entry of the entity; repush resolves without a request", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    expect(env.state().unreachedCommits).toHaveLength(1);
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    expect(env.state().unreachedCommits).toEqual([]);
    const r = await env.repush();
    expectAssignResult(env, r);
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    expectResolvedResult(env, await env.repush());
  });

  // NOTE: push with `until` that does not cover all commits never clears the
  // unreached entry; it is consumed by a later repush.
  // Changed with operation ids (was "current behavior (OK/NOTE)": count-based
  // slicing made repush send the next 2 commits, [B, C], although C was never
  // unreached). Now repush sends the entry's commits still present by id: [B].
  it("changed with operation ids: partial push (until) keeps the unreached entry; repush sends only its remaining commit B (C stays local)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    env.commit(B);
    const p1 = env.push();
    env.take("push").fail(networkFailed());
    await p1;
    const [idA, idB] = env.info().commitIds;
    expect(env.state().unreachedCommits).toEqual([
      unreachedEntry(env, [idA, idB]),
    ]);
    env.commit(C);
    const p2 = env.push(1);
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([A]);
    await c2.deliver();
    await p2;
    expect(env.info().commits).toEqual([B, C]);
    expect(env.state().unreachedCommits).toEqual([
      unreachedEntry(env, [idA, idB]),
    ]);
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([B]);
    await re.deliver();
    await r;
    expect(env.state().unreachedCommits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([C]);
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
  it("fixed (was BUG): a commit made during pushAndCommit survives on success", async () => {
    const env = await createSyncEnv();
    const p = env.pushAndCommit(C);
    await flush();
    const call = env.take("push");
    env.commit(B);
    expect(env.head().n).toBe(10);
    await call.deliver();
    await p;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(110);
    expect((await env.serverEntity()).n).toBe(100);
  });

  // CORRECT: with pre-existing commits [A] and B committed during flight:
  // origin.n === 101, commits === [B], head.n === 111.
  it("fixed (was BUG): with pre-existing commits, the commit made during flight survives", async () => {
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
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(111);
    expect((await env.serverEntity()).n).toBe(101);
  });
});

describe("[H10] network.requests bookkeeping", () => {
  it("current behavior (OK): interleaved requests (different entities) completing out of order are all removed", async () => {
    const env = await createSyncEnv();
    const other = await env.server.insertAndGet({
      entityName: ENTITY,
      value: { n: 0, tags: [] },
    });
    env.store.dispatch(
      env.actions.follow(ENTITY, other.entity, other.versionId)
    );
    env.commit(A);
    env.store.dispatch(
      env.actions.commit({
        entityName: ENTITY,
        id: other.entity.id,
        operation: A,
      })
    );
    const p1 = env.push();
    const c1 = env.take("push");
    const p2 = env.store.dispatch(
      env.actions.push({ entityName: ENTITY, id: other.entity.id })
    );
    const c2 = env.take("push");
    expect(env.state().network.requests).toHaveLength(2);
    c2.fail(badRequest());
    await p2;
    expect(env.state().network.requests).toHaveLength(1);
    await c1.deliver();
    await p1;
    expect(env.state().network.requests).toEqual([]);
  });

  // Behavior change (per-entity serialization): a request waiting in the
  // entity's queue is registered in network.requests only when it starts.
  it("current behavior (OK/NOTE): the same tag dispatched twice on one entity runs one at a time and is removed each time", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p1 = env.store.dispatch(action);
    const p2 = env.store.dispatch(action);
    expect(env.state().network.requests).toEqual([action.tag]);
    env.take("push").fail(badRequest());
    await p1;
    await flush();
    expect(env.state().network.requests).toEqual([action.tag]); // second one started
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
  // Fixed twice: the push now waits for the pending pull (serialization), and
  // a pull response whose base version is no longer current is ignored
  // (covered below with a VersionDiff moving the versionId).
  it("fixed (was BUG): a push dispatched while a pull is in flight waits for it; no rollback", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    const pp = env.pull();
    const pull = env.take("pull");
    await pull.executeOnServer(); // server answers "nothing new since v0"
    expect(pull.payload.versionId).toBe(v0);

    env.commit(A);
    const p = env.push();
    expect(() => env.take("push")).toThrow(/No pending call/); // queued

    pull.release();
    await pp;
    expect(env.info().versionId).toBe(v0);
    await flush();
    await env.take("push").deliver();
    await p;
    const v1 = await env.serverVersionId();
    expect(env.info()).toMatchObject({ versionId: v1, commits: [] });
    expect(env.info().origin.n).toBe(1);

    const pp2 = env.pull();
    const pull2 = env.take("pull");
    expect(pull2.payload.versionId).toBe(v1);
    await pull2.deliver();
    expect(pull2.serverResult).toMatchObject({ pulled: 1, operations: [] });
    await pp2;
    expect(env.info().origin.n).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("fixed (was BUG): stale pull response (versionId moved by a VersionDiff meanwhile) is ignored", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    const pp = env.pull();
    const pull = env.take("pull");
    expect(pull.payload.versionId).toBe(v0);
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: {
        entityName: ENTITY,
        id: env.id,
        prevVersionId: v0,
        versionId: res.versionId,
        operation: C,
      },
      tag: "patch-tag",
    });
    expect(env.info().origin.n).toBe(100);
    await pull.deliver(); // contains C again (diff from v0)
    expect(pull.serverResult.operations).toHaveLength(1);
    await pp;
    expect(env.info().versionId).toBe(res.versionId);
    expect(env.info().origin.n).toBe(100); // not 200
  });
});

describe("[core] stale responses (versionId moved while a request is in flight)", () => {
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

  it("stale push response is not applied to origin; pushed commits are removed and a follow-up pull converges", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    // Another client updates the entity; its VersionDiff arrives first.
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    await env.store.dispatch(patchAction(env, v0, res.versionId, C));
    expect(env.info().origin.n).toBe(100);
    expect(env.head().n).toBe(101);

    await push.deliver(); // server: 100 + 1 = 101; response is a diff from v0
    await flush();
    const followUp = env.take("pull");
    expect(followUp.payload.versionId).toBe(res.versionId);
    // While the follow-up pull is in flight, nothing is assigned yet: A is
    // still a local commit and visible in head (no visible rollback).
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(100);
    expect(env.head().n).toBe(101);
    await followUp.deliver();
    const result = await p;
    expectAssignResult(env, result);
    expect(env.info().origin.n).toBe(101);
    expect(env.info().commits).toEqual([]);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect((await env.serverEntity()).n).toBe(101);
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
  });

  it("a failing follow-up pull is stored in state.error with the push tag; dispatch still resolves", async () => {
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
    env.take("pull").fail(networkFailed());
    await p;
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
    });
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(100); // stays behind until the next pull
  });

  it("pushAndCommit with a stale response does not add the op locally; the follow-up pull brings it", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    const p = env.pushAndCommit(A);
    await flush();
    const push = env.take("push");
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    await env.store.dispatch(patchAction(env, v0, res.versionId, C));
    env.commit(B);
    await push.deliver();
    await flush();
    expect(env.info().commits).toEqual([B]);
    await env.take("pull").deliver();
    await p;
    expect(env.info().origin.n).toBe(101);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(111);
    expect((await env.serverEntity()).n).toBe(101);
  });

  it("pull response for an entity unfollowed meanwhile is ignored (entity not re-created)", async () => {
    const env = await createSyncEnv();
    const pp = env.pull();
    const pull = env.take("pull");
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    await pull.deliver();
    await pp;
    expect(env.state().entities[ENTITY]).toEqual({});
    expect(env.state().error).toBeUndefined();
  });
});

describe("[queue] per-entity serialization of network operations", () => {
  it("commitAndPush applies the commit immediately but its push waits; it then sends only the remaining commits", async () => {
    const env = await createSyncEnv();
    const p1 = env.commitAndPush(A);
    const c1 = env.take("push");
    const p2 = env.commitAndPush(B);
    expect(env.info().commits).toEqual([A, B]); // B committed synchronously
    expect(env.head().n).toBe(11);
    expect(() => env.take("push")).toThrow(/No pending call/);
    await c1.deliver();
    await p1;
    await flush();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B]);
    await c2.deliver();
    await p2;
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  it("a queued commitAndPush whose commit was already sent by an earlier queued push sends nothing", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const p2 = env.push(); // queued: reads commits when it starts
    const action = env.actions.commitAndPush({
      entityName: ENTITY,
      id: env.id,
      operation: B,
    });
    const p3 = env.store.dispatch(action); // B committed now, push queued after p2
    expect(env.state().network.requests).toEqual([
      expect.any(String),
      action.tag,
    ]);
    const c1 = env.take("push");
    expect(c1.payload.operations).toEqual([A]);
    await c1.deliver();
    await p1;
    await flush();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B]); // sent by p2
    await c2.deliver();
    await p2;
    const r3 = await p3; // nothing left: only its network request is removed
    expectAssignResult(env, r3);
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  it("pushAndCommit waits for the in-flight push and pushes the commits left at that time", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const p2 = env.pushAndCommit(C);
    env.commit(B);
    await env.take("push").deliver(); // [A]
    await p1;
    await flush();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B, C]);
    await c2.deliver();
    await p2;
    expect(env.info().origin.n).toBe(111);
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(111);
  });

  it("delete waits for the in-flight push of the same entity", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const d = env.store.dispatch(
      env.actions.delete({ entityName: ENTITY, id: env.id })
    );
    expect(() => env.take("delete")).toThrow(/No pending call/);
    await env.take("push").deliver();
    await p1;
    await flush();
    env.take("delete").respondWith({ n: 1 });
    await d;
    expect(env.state().entities[ENTITY][env.id]).toBeUndefined();
  });

  it("operations on different entities are not serialized", async () => {
    const env = await createSyncEnv();
    const other = await env.server.insertAndGet({
      entityName: ENTITY,
      value: { n: 0, tags: [] },
    });
    env.store.dispatch(
      env.actions.follow(ENTITY, other.entity, other.versionId)
    );
    env.commit(A);
    env.push();
    env.store.dispatch(
      env.actions.pull({ entityName: ENTITY, id: other.entity.id })
    );
    expect(env.controllable.pending.map((c) => c.method)).toEqual([
      "push",
      "pull",
    ]);
  });
});

describe("[queue] entity removed while operations wait in the queue", () => {
  it("logout: queued push / pushAndCommit / pull / commitAndPush are dropped silently", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const push1 = env.take("push");
    const queued = [
      env.push(),
      env.pushAndCommit(C),
      env.pull(),
      env.commitAndPush(B),
    ];

    const lo = env.store.dispatch(logoutAction(env));
    env.take("logout").respondWith({ ok: 1 });
    await lo;
    await push1.deliver();
    await p1;
    const results = await Promise.all(queued);
    await flush();
    results.forEach((r) => expectResolvedResult(env, r));
    expect(env.controllable.pending).toHaveLength(0); // no further requests
    expect(env.state().entities).toEqual({});
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
  });

  it("unfollow: queued push / pushAndCommit / pull are dropped silently", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const push1 = env.take("push");
    const queued = [env.push(), env.pushAndCommit(C), env.pull()];
    await env.store.dispatch(env.actions.unfollow(ENTITY, env.id));
    await push1.deliver();
    await p1;
    await Promise.all(queued);
    await flush();
    expect(env.controllable.pending).toHaveLength(0);
    expect(env.state().entities[ENTITY]).toEqual({});
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
  });

  it("current behavior (OK): an operation on an entity that was never followed still rejects", async () => {
    const env = await createSyncEnv();
    await expect(
      env.store.dispatch(
        env.actions.push({ entityName: ENTITY, id: "unknown" })
      )
    ).rejects.toThrow(/No id found/);
    await expect(
      env.store.dispatch(
        env.actions.pull({ entityName: ENTITY, id: "unknown" })
      )
    ).rejects.toThrow(/No id found/);
  });
});
