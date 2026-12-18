/// <reference types="node" />
/**
 * Sync-reliability tests (part 7): client-internal operation ids (ADR-0007).
 * See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 *
 * - N3: `phenyl/reset` then `phenyl/replace(saved state)` while a push is in
 *   flight. The response is discarded (session boundary), and the restored
 *   commit is the one the server applied: its id is in the engine's
 *   confirmed-ids registry, so the next push does not send it again but
 *   pulls the entity instead.
 * - H8 / N4: unreachedCommits by operation ids (see the [H8] section).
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
} from "../sync-helper";

const pushes = (env: any) =>
  env.controllable.all.filter((c: any) => c.method === "push");

describe("[N3] reset, then the saved state is restored while its push is in flight", () => {
  itReduxOnly("fixed (was BUG): the restored commit is not sent again; the entity is pulled instead (A applied once)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const saved = structuredClone(env.state());
    expect(saved.entities[ENTITY][env.id].commitIds).toEqual([expect.any(String)]);
    const p1 = env.push();
    const call = env.take("push");
    env.store.dispatch(env.actions.reset());
    env.store.dispatch(env.actions.replace(saved));
    await call.deliver();
    await p1;
    await flush();
    // Discarded (reset is a session boundary): the commit is still local.
    expect(env.info().commits).toEqual([A]);
    expect((await env.serverEntity()).n).toBe(1);

    const p2 = env.push();
    await flush();
    const pull = env.take("pull");
    expect(env.controllable.pending).toEqual([]);
    await pull.deliver();
    await p2;
    expect(pushes(env)).toHaveLength(1);
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.info().commits).toEqual([]);
    expect(env.info().commitIds).toEqual([]);
    expect(env.info().origin).toEqual(await env.serverEntity());
    expect(env.info().versionId).toBe(await env.serverVersionId());
    expect(env.state().network.requests).toEqual([]);
    expect(env.state().error).toBeUndefined();
  });

  itReduxOnly("fixed (was BUG): a push of the restored state dispatched while the first one is in flight waits, then pulls instead of sending", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const saved = structuredClone(env.state());
    const p1 = env.push();
    const call = env.take("push");
    env.store.dispatch(env.actions.reset());
    env.store.dispatch(env.actions.replace(saved));
    env.commit(B); // a new commit on top of the restored one
    const p2 = env.push();
    await flush();
    expect(env.controllable.pending).toEqual([]); // queued behind push#1
    await call.deliver();
    await p1;
    await flush();
    await env.take("pull").deliver();
    await flush();
    // Only B is sent, from the pulled version.
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([B]);
    await c2.deliver();
    await p2;
    expect(pushes(env)).toHaveLength(2);
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin).toEqual(await env.serverEntity());
    expect(env.state().error).toBeUndefined();
  });

  itReduxOnly("the follow-up pull fails: the confirmed commit is still dropped and the failure is recorded with the push tag", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const saved = structuredClone(env.state());
    const p1 = env.push();
    const call = env.take("push");
    env.store.dispatch(env.actions.reset());
    env.store.dispatch(env.actions.replace(saved));
    await call.deliver();
    await p1;
    await flush();
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p2 = env.store.dispatch(action);
    await flush();
    env.take("pull").fail(networkFailed());
    await p2;
    expect(pushes(env)).toHaveLength(1);
    expect(env.info().commits).toEqual([]);
    expect(env.info().origin.n).toBe(0); // until the next successful pull
    expect(env.state().error).toMatchObject({
      type: "NetworkFailed",
      actionTag: action.tag,
      message: expect.stringMatching(/^Push succeeded, but the follow-up pull failed/),
    });
    expect((await env.serverEntity()).n).toBe(1);
  });
});
