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
 * - M: a Redux middleware downstream of the phenyl middleware dispatches
 *   another (state-changing) phenyl action while an engine write passes
 *   through it, then throws before passing the write on: the write did not
 *   land although the state changed. It is handled as not applied: a tag
 *   write fails the operation before anything is sent; a push result write
 *   is recorded in `state.error` with the push tag and the tag is removed
 *   (no tag left in `network.requests` forever, and the kept commits are
 *   flagged by the error rather than silently pushed again).
 * - F: offline / online, setSession / unsetSession and patch through both
 *   front-ends (a facade that routes them to the wrong engine method fails).
 * - P: a hand-built `phenyl/push` action without `until` pushes all commits.
 */
import { describe, expect } from "vitest";
import type { Middleware } from "redux";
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
  itReduxOnly(
    "during the push response write: not recorded as a push failure; the push rejects with the subscriber's error",
    async () => {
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
    }
  );

  itReduxOnly(
    "during the stale push response write (after the follow-up pull): not recorded; rejects with the subscriber's error",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      const p = env.push();
      const push = env.take("push");
      // Another client's update, received as a VersionDiff while the push is
      // in flight: the push response is stale and a follow-up pull is needed.
      const before = await env.serverVersionId();
      const res = await env.server.updateAndGet({
        entityName: ENTITY,
        id: env.id,
        operation: B,
      });
      await env.store.dispatch({
        type: "phenyl/patch",
        payload: {
          entityName: ENTITY,
          id: env.id,
          operation: B,
          prevVersionId: before,
          versionId: res.versionId,
        },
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
    }
  );

  itReduxOnly(
    "during the network request tag write of push: the push goes on and is confirmed, then rejects with the subscriber's error; no unhandled rejection",
    async () => {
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
    }
  );

  itReduxOnly(
    "during the commit write of commitAndPush: pushed and confirmed, then rejects with the subscriber's error; no unhandled rejection",
    async () => {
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
    }
  );
});

const addsTag = (ops: any[]) =>
  ops.some((op) => op.$push && "network.requests" in op.$push);
const removesTag = (ops: any[]) =>
  ops.some((op) => op.$set && "network.requests" in op.$set);

/**
 * A middleware placed after the phenyl middleware. Once armed, on the first
 * `phenyl/assign` whose ops match, it dispatches `phenyl/offline` (another
 * phenyl action, which changes the state) and then throws `failure` without
 * passing the assign on.
 */
function hostileDownstream(match: (ops: any[]) => boolean, failure: unknown) {
  let armed = false;
  let thrown = false;
  const middleware: Middleware = (api) => (next) => (action: any) => {
    if (
      armed &&
      !thrown &&
      action.type === "phenyl/assign" &&
      match(action.payload)
    ) {
      // Set before the nested dispatch, which passes through here again.
      thrown = true;
      api.dispatch({ type: "phenyl/offline", tag: "offline-tag" } as any);
      throw failure;
    }
    return next(action);
  };
  return {
    middleware,
    arm: () => {
      armed = true;
    },
    get thrown() {
      return thrown;
    },
  };
}

describe("[M] a downstream Redux middleware changes the state, then throws before the engine write reaches the reducer", () => {
  itReduxOnly(
    "push result write: not applied; recorded with the push tag and the tag is removed (no leaked tag); the push was applied once on the server",
    async () => {
      const failure = new Error("middleware failed");
      const hostile = hostileDownstream(removesTag, failure);
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      const p = env.push();
      const [tag] = env.state().network.requests;
      expect(tag).toBeDefined();
      hostile.arm();
      const call = env.take("push");
      const unhandled = await unhandledRejectionsDuring(async () => {
        await call.deliver();
        await p;
      });
      expect(hostile.thrown).toBe(true);
      expect(unhandled).toEqual([]);
      // The nested action landed; the push result did not.
      expect(env.state().network.isOnline).toBe(false);
      expect(env.state().network.requests).toEqual([]);
      expect(env.state().error).toMatchObject({
        message: "middleware failed",
        actionTag: tag,
      });
      // Not applied: the commit is still local, flagged by the error.
      expect(env.info().commits).toEqual([A]);
      expect((await env.serverEntity()).n).toBe(1);
      expect(env.controllable.pending).toEqual([]);
    }
  );

  // F1 residual (docs/synchronization.md §7): the server applied the push,
  // but its result never reached the LocalState, so the commit stayed local
  // and the next push sent it again (A applied twice). The engine now
  // remembers the operation ids of every push the server applied, and the
  // next push drops such commits and pulls instead of sending them.
  itReduxOnly(
    "fixed (was BUG, F1 residual): push result write not applied: a later push does not send the confirmed commit again; it pulls instead",
    async () => {
      const failure = new Error("middleware failed");
      const hostile = hostileDownstream(removesTag, failure);
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      const p = env.push();
      hostile.arm();
      await env.take("push").deliver();
      await p;
      expect(hostile.thrown).toBe(true);
      expect(env.info().commits).toEqual([A]);
      env.commit(B);

      const action = env.actions.push({ entityName: ENTITY, id: env.id });
      const p2 = env.store.dispatch(action);
      await flush();
      await env.take("pull").deliver();
      await flush();
      const c2 = env.take("push");
      expect(c2.payload.operations).toEqual([B]);
      await c2.deliver();
      await p2;
      expect(
        env.controllable.all.filter((c: any) => c.method === "push")
      ).toHaveLength(2);
      expect((await env.serverEntity()).n).toBe(11);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
      expect(env.state().network.requests).toEqual([]);
    }
  );

  itReduxOnly(
    "push tag write: not applied; the push rejects with the middleware's error and sends nothing (no leaked tag); a later push applies the commit once",
    async () => {
      const failure = new Error("middleware failed");
      const hostile = hostileDownstream(addsTag, failure);
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      hostile.arm();
      let rejection: unknown;
      const unhandled = await unhandledRejectionsDuring(async () => {
        const p = env.push().catch((e: unknown) => (rejection = e));
        await flush();
        // Fails fast (instead of waiting for a response) if a request was sent.
        expect(env.controllable.pending).toEqual([]);
        await p;
      });
      expect(hostile.thrown).toBe(true);
      expect(unhandled).toEqual([]);
      expect(rejection).toBe(failure);
      expect(env.state().network.isOnline).toBe(false);
      expect(env.controllable.pending).toEqual([]);
      expect(env.state().network.requests).toEqual([]);
      expect(env.state().error).toBeUndefined();
      expect(env.info().commits).toEqual([A]);
      expect((await env.serverEntity()).n).toBe(0);

      const p2 = env.push();
      await env.take("push").deliver();
      await p2;
      expect(env.state().error).toBeUndefined();
      expect(env.info().commits).toEqual([]);
      expect(env.state().network.requests).toEqual([]);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );

  itReduxOnly(
    "commitAndPush commit write: not applied; rejects with the middleware's error, nothing committed or sent; a later push applies the earlier commit once",
    async () => {
      const failure = new Error("middleware failed");
      const hostile = hostileDownstream(addsTag, failure);
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      hostile.arm();
      let rejection: unknown;
      const unhandled = await unhandledRejectionsDuring(async () => {
        const p = env.commitAndPush(B).catch((e: unknown) => (rejection = e));
        await flush();
        // Fails fast (instead of waiting for a response) if a request was sent.
        expect(env.controllable.pending).toEqual([]);
        await p;
      });
      expect(hostile.thrown).toBe(true);
      expect(unhandled).toEqual([]);
      expect(rejection).toBe(failure);
      expect(env.controllable.pending).toEqual([]);
      expect(env.state().network.requests).toEqual([]);
      expect(env.info().commits).toEqual([A]);
      expect((await env.serverEntity()).n).toBe(0);

      const p2 = env.push();
      await env.take("push").deliver();
      await p2;
      expect(env.info().commits).toEqual([]);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );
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
      payload: {
        session,
        user: env.inserted.entity,
        versionId: env.inserted.versionId,
      },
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
    await env.server.updateMulti({
      entityName: ENTITY,
      where: { id: env.id },
      operation: B,
    });
    expect(publishedDiffs).toHaveLength(1);
    // There is no ActionCreator.patch: the action is built by hand.
    await env.store.dispatch({
      type: "phenyl/patch",
      payload: publishedDiffs[0],
      tag: "patch-tag",
    });
    expect(env.info().origin.n).toBe(10);
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.info().commits).toEqual([A]);
    expect(env.head().n).toBe(11);
  });
});

describe("[P] phenyl/push without until", () => {
  itReduxOnly(
    "a hand-built push action without until pushes all commits",
    async () => {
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
    }
  );
});
