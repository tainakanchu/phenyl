/**
 * Sync-reliability characterization tests (part 1: H1-H5).
 *
 * Every test asserts the CURRENT behavior so that the suite is green.
 *  - "current behavior (BUG): ..."  -> confirmed bug. The comment above the
 *    test states the CORRECT expected values, so a fix can flip the assertions.
 *  - "current behavior (OK): ..."   -> hypothesis refuted / behavior correct.
 *  - "current behavior (PROTOCOL LIMITATION): ..." -> not fixable in the
 *    redux layer alone.
 *
 * Setup: real in-memory server (memory-db + PhenylRestApi, direct client),
 * wrapped in a controllable client whose push/pull calls are settled
 * manually (see ../sync-helper.ts). Operations are $inc so that double
 * application is visible: A = +1, B = +10, C = +100.
 */
import { createSyncEnv, A, B, C, ENTITY } from "../sync-helper";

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
  it("current behavior (BUG): full-entity response (hasEntity: 1) drops the commit made during the push (push)", async () => {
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
    expect(info.commits).toEqual([]); // B is lost
    expect(info.head).toBeNull();
    expect(env.head().n).toBe(1); // should be 11
    expect((await env.serverEntity()).n).toBe(1); // B never reaches the server
  });

  // CORRECT: same as above via commitAndPush: origin.n === 1, commits === [B], head.n === 11.
  it("current behavior (BUG): full-entity response drops the commit made during the push (commitAndPush)", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null);
    const p = env.commitAndPush(A);
    const call = env.take("push");
    env.commit(B);
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.head().n).toBe(1);
  });

  // CORRECT (NEW issue): the origin stored locally must not contain server
  // meta info: Object.keys(origin).sort() === ["id", "n", "tags"].
  it("current behavior (BUG): full-entity push response leaks _PhenylMeta (server version history) into local origin", async () => {
    const env = await createSyncEnv({ lenientPush: true });
    env.follow(null);
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    await call.deliver();
    await p;
    const origin: any = env.info().origin;
    expect(Object.keys(origin).sort()).toEqual(["_PhenylMeta", "id", "n", "tags"]);
    expect(Array.isArray(origin._PhenylMeta.versions)).toBe(true);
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
  it("current behavior (BUG): patch bumps versionId but does not apply the operation -> permanent divergence", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    // Another client updates the entity on the server.
    const res = await env.server.updateAndGet({ entityName: ENTITY, id: env.id, operation: C });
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
    expect(env.info().origin.n).toBe(0); // should be 100

    // Pull from the bumped versionId never delivers the change.
    const pp = env.pull();
    const call = env.take("pull");
    expect(call.payload.versionId).toBe(res.versionId);
    await call.deliver();
    expect(call.serverResult).toMatchObject({ pulled: 1, operations: [] });
    await pp;
    expect(env.info().origin.n).toBe(0);
    expect((await env.serverEntity()).n).toBe(100); // diverged for good
  });

  // CORRECT: head.n === 101 (C applied to origin, local commit A rebased on top).
  it("current behavior (BUG): patch with local commits rebases commits onto the unchanged origin", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const res = await env.server.updateAndGet({ entityName: ENTITY, id: env.id, operation: C });
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: { entityName: ENTITY, id: env.id, prevVersionId: v0, versionId: res.versionId, operation: C },
      tag: "patch-tag",
    });
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(1);
  });

  it("current behavior (OK): patch with non-matching prevVersionId is ignored", async () => {
    const env = await createSyncEnv();
    const before = env.info();
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: { entityName: ENTITY, id: env.id, prevVersionId: "other", versionId: "x", operation: C },
      tag: "patch-tag",
    });
    expect(env.info()).toBe(before);
  });

  // CORRECT: every published VersionDiff for a single-entity update / push
  // should carry the applied operation(s), otherwise subscribers cannot apply it.
  it("current behavior (BUG): VersionDiffs published for updateById / push carry no operation (only updateMulti does)", async () => {
    const publishedDiffs: any[] = [];
    const env = await createSyncEnv({ publishedDiffs });
    publishedDiffs.length = 0;

    await env.server.updateById({ entityName: ENTITY, id: env.id, operation: C });
    expect(publishedDiffs).toHaveLength(1);
    expect(publishedDiffs[0]).not.toHaveProperty("operation");
    expect(Object.keys(publishedDiffs[0]).sort()).toEqual(["entityName", "id", "prevVersionId", "versionId"]);

    const vNow = await env.serverVersionId();
    await env.server.push({ entityName: ENTITY, id: env.id, versionId: vNow, operations: [A] });
    expect(publishedDiffs).toHaveLength(2);
    expect(publishedDiffs[1]).not.toHaveProperty("operation");
    expect(publishedDiffs[1]).not.toHaveProperty("operations");

    await env.server.updateMulti({ entityName: ENTITY, where: { id: env.id }, operation: B });
    expect(publishedDiffs).toHaveLength(3);
    expect(publishedDiffs[2].operation).toEqual(B);
  });
});

describe("[H3] two concurrent pushes of the same entity", () => {
  // CORRECT: push#2 should only carry commits not already in flight ([B]) or be
  // serialized after push#1; final server.n === 11, local origin.n === 11,
  // commits === [].
  it("current behavior (BUG): A is applied twice on the server and three times locally", async () => {
    const env = await createSyncEnv();
    const v0 = env.inserted.versionId;
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    env.commit(B);
    const p2 = env.push();
    const c2 = env.take("push");
    expect(c1.payload).toMatchObject({ versionId: v0, operations: [A] });
    expect(c2.payload).toMatchObject({ versionId: v0, operations: [A, B] });

    await c1.deliver();
    await p1;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().commits).toEqual([B]);

    await c2.deliver();
    await p2;
    expect((await env.serverEntity()).n).toBe(12); // A twice: 1 + 1 + 10
    expect(env.info().origin.n).toBe(13); // A three times locally
    expect(env.info().commits).toEqual([]);
    expect(env.info().versionId).toBe(await env.serverVersionId());
  });

  // CORRECT: same as above (server 11, local 11).
  it("current behavior (BUG): both executed on server before either response arrives -> same divergence", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p1 = env.push();
    const c1 = env.take("push");
    env.commit(B);
    const p2 = env.push();
    const c2 = env.take("push");
    await c1.executeOnServer();
    await c2.executeOnServer();
    c1.release();
    await p1;
    c2.release();
    await p2;
    expect((await env.serverEntity()).n).toBe(12);
    expect(env.info().origin.n).toBe(13);
  });
});

describe("[H4] pull resolving while a push is in flight", () => {
  // CORRECT: after both responses, origin.n === 1 (== server), commits === [],
  // and while only the pull has arrived head.n should be 1 (not 2).
  it("current behavior (BUG): pushed op is applied twice to local origin", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    await push.executeOnServer(); // server n = 1, response still in the network
    const v1 = await env.serverVersionId();

    const pp = env.pull();
    const pull = env.take("pull");
    await pull.deliver();
    expect(pull.serverResult.pulled).toBe(1);
    expect(pull.serverResult.operations).toHaveLength(1); // A (as recorded by the server)
    await pp;
    expect(env.info().origin.n).toBe(1);
    expect(env.info().versionId).toBe(v1);
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(2); // A shown twice

    push.release();
    await p;
    expect(push.serverResult.operations).toEqual([]);
    expect(env.info().origin.n).toBe(2); // should be 1
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("[H5] pull with full-entity response while local commits exist", () => {
  // CORRECT: origin.n === 100 (server state), commits === [A], head.n === 101.
  it("current behavior (BUG): local unpushed commits are discarded by follow()", async () => {
    const env = await createSyncEnv();
    env.follow(null); // unknown version -> pull returns the full entity
    env.commit(A);
    await env.server.updateById({ entityName: ENTITY, id: env.id, operation: C });

    const pp = env.pull();
    const pull = env.take("pull");
    await pull.deliver();
    expect(pull.serverResult.pulled).toBeUndefined();
    expect(pull.serverResult.entity.n).toBe(100);
    await pp;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([]); // A lost
    expect(env.head().n).toBe(100);
  });

  it("current behavior (OK): pull with diff response rebases local commits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await env.server.updateById({ entityName: ENTITY, id: env.id, operation: C });
    const pp = env.pull();
    const pull = env.take("pull");
    await pull.deliver();
    await pp;
    expect(env.info().origin.n).toBe(100);
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(101);
  });
});
