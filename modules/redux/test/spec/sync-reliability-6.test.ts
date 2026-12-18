/// <reference types="node" />
/**
 * Sync-reliability tests (part 6): review findings on writer exceptions and
 * on front-end coverage. See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}.
 *
 * - W: a Redux store subscriber that throws while the engine writes (Redux's
 *   `dispatch` throws it after the reducer has run, so the write is
 *   applied). The operation goes on, nothing is recorded in `state.error`
 *   (the server applied the push: recording it as a failure invites a
 *   re-commit, i.e. a double apply), and the dispatched operation rejects
 *   with the subscriber's exception once it has finished. No unhandled
 *   rejection.
 * - F: offline / online, setSession / unsetSession and patch through both
 *   front-ends (a facade that routes them to the wrong engine method fails).
 * - P: a hand-built `phenyl/push` action without `until` pushes all commits.
 */
import { describe, expect } from "vitest";
import {
  createSyncEnv,
  A,
  B,
  ENTITY,
  flush,
  it,
  itReduxOnly,
} from "../sync-helper";

/** Collects the unhandled rejections until a macrotask has passed. */
async function unhandledRejectionsDuring(run: () => Promise<void>) {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
}

/**
 * Subscribes a listener that throws `failure` once, on the first
 * notification for which `when()` holds.
 */
function throwOnce(env: any, when: () => boolean, failure: unknown) {
  let thrown = false;
  const unsubscribe = env.store.subscribe(() => {
    if (thrown || !when()) return;
    thrown = true;
    throw failure;
  });
  return {
    get thrown() {
      return thrown;
    },
    unsubscribe,
  };
}

describe("[W] a Redux store subscriber throws during an engine write", () => {
  itReduxOnly("during the push response write: not recorded as a push failure; the push rejects with the subscriber's error", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const call = env.take("push");
    const failure = new Error("subscriber failed");
    const sub = throwOnce(
      env,
      () => env.state().network.requests.length === 0,
      failure
    );
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await call.deliver();
      await p.catch((e: unknown) => (rejection = e));
    });
    sub.unsubscribe();
    expect(sub.thrown).toBe(true);
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(1);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);

    // The entity keeps syncing normally.
    env.commit(B);
    const p2 = env.push();
    await env.take("push").deliver();
    await p2;
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  itReduxOnly("during the stale push response write (after the follow-up pull): not recorded; rejects with the subscriber's error", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    // Another client's update, received as a VersionDiff while the push is
    // in flight: the push response is stale and a follow-up pull is needed.
    const before = await env.serverVersionId();
    const res = await env.server.updateAndGet({ entityName: ENTITY, id: env.id, operation: B });
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: { entityName: ENTITY, id: env.id, operation: B, prevVersionId: before, versionId: res.versionId },
      tag: "patch-tag",
    });
    expect(env.info().origin.n).toBe(10);
    await push.deliver();
    await flush();
    const pull = env.take("pull");
    const failure = new Error("subscriber failed");
    const sub = throwOnce(
      env,
      () => env.state().network.requests.length === 0,
      failure
    );
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await pull.deliver();
      await p.catch((e: unknown) => (rejection = e));
    });
    sub.unsubscribe();
    expect(sub.thrown).toBe(true);
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(11);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  itReduxOnly("during the network request tag write of push: the push goes on and is confirmed, then rejects with the subscriber's error; no unhandled rejection", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const failure = new Error("subscriber failed");
    const sub = throwOnce(
      env,
      () => env.state().network.requests.length > 0,
      failure
    );
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      const p = env.push();
      expect(sub.thrown).toBe(true);
      await env.take("push").deliver();
      await p.catch((e: unknown) => (rejection = e));
    });
    sub.unsubscribe();
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
  });

  itReduxOnly("during the commit write of commitAndPush: pushed and confirmed, then rejects with the subscriber's error; no unhandled rejection", async () => {
    const env = await createSyncEnv();
    const failure = new Error("subscriber failed");
    const sub = throwOnce(
      env,
      () => env.state().network.requests.length > 0,
      failure
    );
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      const p = env.commitAndPush(A);
      expect(sub.thrown).toBe(true);
      await env.take("push").deliver();
      await p.catch((e: unknown) => (rejection = e));
    });
    sub.unsubscribe();
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.state().error).toBeUndefined();
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(1);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("[F] local operations through both front-ends", () => {
  it("offline then online", async () => {
    const env = await createSyncEnv();
    expect(env.state().network.isOnline).toBe(true);
    await env.store.dispatch(env.actions.offline());
    expect(env.state().network.isOnline).toBe(false);
    await env.store.dispatch(env.actions.online());
    expect(env.state().network.isOnline).toBe(true);
    await env.store.dispatch(env.actions.offline());
    expect(env.state().network.isOnline).toBe(false);
  });

  it("setSession then unsetSession: the session is removed, the user entity is kept", async () => {
    const env = await createSyncEnv();
    const session = { id: "s1", entityName: ENTITY, userId: env.id };
    // Built by hand: ActionCreator.setSession puts no versionId.
    await env.store.dispatch({
      type: "phenyl/setSession",
      payload: { session, user: env.inserted.entity, versionId: env.inserted.versionId },
      tag: "set-session-tag",
    });
    expect(env.state().session).toEqual(session);
    await env.store.dispatch(env.actions.unsetSession());
    expect(env.state().session).toBeUndefined();
    expect(env.info().origin).toEqual(env.inserted.entity);
  });

  it("patch with a VersionDiff from the server applies its operation to origin, keeping the local commits", async () => {
    const publishedDiffs: any[] = [];
    const env = await createSyncEnv({ publishedDiffs });
    publishedDiffs.length = 0;
    env.commit(A);
    // updateMulti publishes a VersionDiff carrying the operation.
    await env.server.updateMulti({ entityName: ENTITY, where: { id: env.id }, operation: B });
    expect(publishedDiffs).toHaveLength(1);
    // There is no ActionCreator.patch: the action is built by hand.
    await env.store.dispatch({ type: "phenyl/patch", payload: publishedDiffs[0], tag: "patch-tag" });
    expect(env.info().origin.n).toBe(10);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(11);
  });
});

describe("[P] phenyl/push without until", () => {
  itReduxOnly("a hand-built push action without until pushes all commits", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    env.commit(B);
    const p = env.store.dispatch({
      type: "phenyl/push",
      payload: { entityName: ENTITY, id: env.id },
      tag: "push-tag",
    });
    const call = env.take("push");
    expect(call.payload.operations).toEqual([A, B]);
    await call.deliver();
    await p;
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(11);
    expect(env.state().network.requests).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
  });
});
