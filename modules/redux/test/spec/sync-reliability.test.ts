/**
 * Sync-reliability characterization tests (part 1: H1-H5).
 *
 * Every test asserts the CURRENT behavior so that the suite is green.
 *  - "current behavior (BUG): ..."  -> confirmed bug. The comment above the
 *    test states the CORRECT expected values, so a fix can flip the assertions.
 *  - "current behavior (OK): ..."   -> hypothesis refuted / behavior correct.
 *  - "current behavior (PROTOCOL LIMITATION): ..." -> not fixable in the
 *    redux layer alone.
 *  - "fixed (was BUG): ..." -> a confirmed bug fixed by the switch to
 *    @phenylene/sync-core or by per-entity serialization of network operations
 *    in the middleware; the test asserts the CORRECT values from its comment.
 *
 * Setup: real in-memory server (memory-db + PhenylRestApi, direct client),
 * wrapped in a controllable client whose push/pull calls are settled
 * manually (see ../sync-helper.ts). Operations are $inc so that double
 * application is visible: A = +1, B = +10, C = +100.
 */
import { describe, expect } from "vitest";
import {
  createSyncEnv,
  A,
  B,
  C,
  ENTITY,
  flush,
  it,
  itReduxOnly,
  expectAssignResult,
} from "../sync-helper";

describe("[H1] commit during an in-flight push", () => {
  it("current behavior (OK): diff response (hasEntity: 0) keeps the commit made during the push", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    expect(call.payload.operations).toEqual([A]);

    env.commit(B); // made while push is in flight
    await call.deliver();
    expect(call.serverResult.hasEntity).toBe(0);
    await p;

    const info = env.info();
    expect(info.origin.n).toBe(1);
    expect(info.commits).toEqual([B]);
    expect(env.head().n).toBe(11);
    expect(info.versionId).toBe(await env.serverVersionId());
    expect((await env.serverEntity()).n).toBe(1);

    // B can be pushed afterwards and both sides converge.
    const p2 = env.push();
    const call2 = env.take("push");
    expect(call2.payload.operations).toEqual([B]);
    await call2.deliver();
    await p2;
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  // CORRECT: after the full-entity push response, origin.n === 1,
  // commits === [B] (B = {$inc:{n:10}}), head.n === 11.
  // (Note: the default server validator rejects pushes with versionId null /
  // unknown, so a full-entity push response only happens with a custom
  // validatePushCommand; we enable such a lenient server here.)
  it("fixed (was BUG): full-entity response (hasEntity: 1) keeps the commit made during the push (push)", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null); // unknown versionId -> server answers with the full entity
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    env.commit(B);
    await call.deliver();
    expect(call.serverResult.hasEntity).toBe(1);
    await p;

    const info = env.info();
    expect(info.origin.n).toBe(1);
    expect(info.commits).toEqual([B]);
    expect(info.head.n).toBe(11);
    expect(env.head().n).toBe(11);
    expect((await env.serverEntity()).n).toBe(1);

    // B can be pushed afterwards and reaches the server.
    const p2 = env.push();
    const call2 = env.take("push");
    expect(call2.payload.operations).toEqual([B]);
    await call2.deliver();
    await p2;
    expect(env.info().commits).toEqual([]);
    expect(env.head().n).toBe(11);
    expect((await env.serverEntity()).n).toBe(11);
  });

  // CORRECT: same as above via commitAndPush: origin.n === 1, commits === [B], head.n === 11.
  it("fixed (was BUG): full-entity response keeps the commit made during the push (commitAndPush)", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null);
    const p = env.commitAndPush(A);
    const call = env.take("push");
    env.commit(B);
    await call.deliver();
    await p;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);
    expect(env.head().n).toBe(11);
  });

  // The origin stored locally must not contain server meta info. Before the
  // D9 fix (Phase 5) the keys were ["_PhenylMeta", "id", "n", "tags"].
  it("fixed (was BUG): full-entity push response no longer leaks _PhenylMeta (server version history) into local origin", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null);
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    await call.deliver();
    await p;
    const origin: any = env.info().origin;
    expect(Object.keys(origin).sort()).toEqual(["id", "n", "tags"]);
    expect(origin._PhenylMeta).toBeUndefined();
  });

  it("current behavior (OK): default server rejects a push with versionId null (no full-entity response)", async () => {
    const env = await createSyncEnv();
    env.follow(null);
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    await call.deliver();
    await p;
    expect(env.state().error.type).toBe("BadRequest");
    expect(env.state().error.message).toMatch(/Too many diffs from master/);
    expect(env.info().commits).toEqual([A]);
    expect((await env.serverEntity()).n).toBe(0);
  });
});

describe("[H2] patch action (VersionDiff)", () => {
  // CORRECT: after patching with {operation: C, prevVersionId: v0, versionId: v1}:
  // versionId === v1 AND origin.n === 100 (same as the server).
  // A following pull from v1 then correctly returns no ops and local == server == 100.
  it("fixed (was BUG): patch applies the operation and bumps versionId -> no divergence", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    // Another client updates the entity on the server.
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    expect(res.prevVersionId).toBe(v0);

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
    expect(env.info().versionId).toBe(res.versionId);
    expect(env.info().origin.n).toBe(100);

    // A following pull from v1 returns no ops; local == server.
    const pp = env.pull();
    const call = env.take("pull");
    expect(call.payload.versionId).toBe(res.versionId);
    await call.deliver();
    expect(call.serverResult).toMatchObject({ pulled: 1, operations: [] });
    await pp;
    expect(env.info().origin.n).toBe(100);
    expect((await env.serverEntity()).n).toBe(100);
  });

  // CORRECT: head.n === 101 (C applied to origin, local commit A rebased on top).
  it("fixed (was BUG): patch with local commits rebases commits onto the patched origin", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const res = await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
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
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(101);
  });

  it("current behavior (OK): patch with non-matching prevVersionId is ignored", async () => {
    const env = await createSyncEnv();
    const before = env.info();
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: {
        entityName: ENTITY,
        id: env.id,
        prevVersionId: "other",
        versionId: "x",
        operation: C,
      },
      tag: "patch-tag",
    });
    expect(env.info()).toBe(before);
  });

  // Behavior change: a matching diff without an operation used to bump the
  // versionId without changing origin ([H2] above). It is now ignored, so that
  // a later pull from the unchanged versionId delivers the change.
  it("patch without operation is ignored (no versionId bump)", async () => {
    const env = await createSyncEnv();
    const before = env.info();
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: {
        entityName: ENTITY,
        id: env.id,
        prevVersionId: before.versionId,
        versionId: "x",
      },
      tag: "patch-tag",
    });
    expect(env.info()).toBe(before);
  });

  // Behavior change: legacy patch threw (rejected dispatch) for an entity that
  // is not followed. It is now a no-op.
  it("patch for an entity that is not followed is a no-op", async () => {
    const env = await createSyncEnv();
    const before = env.state();
    const result = await env.store.dispatch({
      type: "phenyl/patch",
      payload: {
        entityName: ENTITY,
        id: "unknown",
        prevVersionId: "a",
        versionId: "b",
        operation: C,
      },
      tag: "patch-tag",
    });
    expectAssignResult(env, result, { type: "phenyl/assign", payload: [] });
    expect(env.state()).toBe(before);
  });

  // CORRECT: every published VersionDiff for a single-entity update / push
  // should carry the applied operation(s), otherwise subscribers cannot apply it.
  it("current behavior (BUG): VersionDiffs published for updateById / push carry no operation (only updateMulti does)", async () => {
    const publishedDiffs: any[] = [];
    const env = await createSyncEnv({ publishedDiffs });
    publishedDiffs.length = 0;

    await env.server.updateById({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    expect(publishedDiffs).toHaveLength(1);
    expect(publishedDiffs[0]).not.toHaveProperty("operation");
    expect(Object.keys(publishedDiffs[0]).sort()).toEqual([
      "entityName",
      "id",
      "prevVersionId",
      "versionId",
    ]);

    const vNow = await env.serverVersionId();
    await env.server.push({
      entityName: ENTITY,
      id: env.id,
      versionId: vNow,
      operations: [A],
    });
    expect(publishedDiffs).toHaveLength(2);
    expect(publishedDiffs[1]).not.toHaveProperty("operation");
    expect(publishedDiffs[1]).not.toHaveProperty("operations");

    await env.server.updateMulti({
      entityName: ENTITY,
      where: { id: env.id },
      operation: B,
    });
    expect(publishedDiffs).toHaveLength(3);
    expect(publishedDiffs[2].operation).toEqual(B);
  });
});

describe("[H3] two concurrent pushes of the same entity", () => {
  // CORRECT: push#2 should only carry commits not already in flight ([B]) or be
  // serialized after push#1; final server.n === 11, local origin.n === 11,
  // commits === [].
  // Fixed by per-entity serialization: push#2 starts after push#1 has
  // finished and reads the commits at that time.
  it("fixed (was BUG): push#2 waits for push#1 and sends only [B] from the new versionId", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    env.commit(B);
    const p2 = env.push();
    expect(c1.payload).toMatchObject({ versionId: v0, operations: [A] });
    expect(() => env.take("push")).toThrow(/No pending call/); // queued

    await c1.deliver();
    await p1;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);
    const v1 = await env.serverVersionId();

    await flush();
    const c2 = env.take("push");
    expect(c2.payload).toMatchObject({ versionId: v1, operations: [B] });
    await c2.deliver();
    await p2;
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect(env.info().versionId).toBe(await env.serverVersionId());
  });

  it("fixed (was BUG): commit A, push#1, commit B, push#2 dispatched immediately, resolve both -> server 11, local 11", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    env.commit(B);
    const p2 = env.push();
    await env.take("push").deliver();
    await flush();
    await env.take("push").deliver();
    const [r1, r2] = await Promise.all([p1, p2]);
    expectAssignResult(env, r1);
    expectAssignResult(env, r2);
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.info().origin.n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect(env.head().n).toBe(11);
    expect(env.state().network.requests).toEqual([]);
  });

  itReduxOnly(
    "a queued push with nothing left to push resolves like an empty push (next(action))",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      const p1 = env.push();
      const action = env.actions.push({ entityName: ENTITY, id: env.id });
      const p2 = env.store.dispatch(action);
      await env.take("push").deliver();
      await p1;
      expect(await p2).toBe(action);
      expect(env.controllable.pending).toHaveLength(0);
    }
  );

  it("an error in a queued task does not break the queue", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const p2 = env.push();
    const e: any = new Error("bad request");
    e.type = "BadRequest";
    env.take("push").fail(e);
    await p1;
    expect(env.state().error.type).toBe("BadRequest");
    await flush();
    await env.take("push").deliver();
    await p2;
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("[H4] pull resolving while a push is in flight", () => {
  // CORRECT: after both responses, origin.n === 1 (== server), commits === [],
  // and while only the pull has arrived head.n should be 1 (not 2).
  // Fixed by per-entity serialization: the pull is sent only after the push
  // has finished, so no pull response can contain the in-flight op.
  // (The stale push response path itself is covered by "[core] stale
  // responses" in sync-reliability-2.test.ts, using a VersionDiff.)
  it("fixed (was BUG): pull waits for the in-flight push; the op is never applied or shown twice", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    await push.executeOnServer(); // server n = 1, response still in the network
    const v1 = await env.serverVersionId();

    const pp = env.pull();
    await flush();
    expect(() => env.take("pull")).toThrow(/No pending call/); // queued
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(1);

    push.release();
    await p;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([]);
    expect(env.info().versionId).toBe(v1);

    await flush();
    const pull = env.take("pull");
    expect(pull.payload.versionId).toBe(v1);
    await pull.deliver();
    expect(pull.serverResult).toMatchObject({ pulled: 1, operations: [] });
    await pp;
    expect(env.info().origin.n).toBe(1);
    expect(env.head().n).toBe(1);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("[H5] pull with full-entity response while local commits exist", () => {
  // CORRECT: origin.n === 100 (server state), commits === [A], head.n === 101.
  it("fixed (was BUG): local unpushed commits are kept (rebased onto the full entity)", async () => {
    const env = await createSyncEnv();
    env.follow(null); // unknown version -> pull returns the full entity
    env.commit(A);
    await env.server.updateById({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });

    const pp = env.pull();
    const pull = env.take("pull");
    await pull.deliver();
    expect(pull.serverResult.pulled).toBeUndefined();
    expect(pull.serverResult.entity.n).toBe(100);
    await pp;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(101);
  });

  it("current behavior (OK): pull with diff response rebases local commits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await env.server.updateById({
      entityName: ENTITY,
      id: env.id,
      operation: C,
    });
    const pp = env.pull();
    const pull = env.take("pull");
    await pull.deliver();
    await pp;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(101);
  });
});
