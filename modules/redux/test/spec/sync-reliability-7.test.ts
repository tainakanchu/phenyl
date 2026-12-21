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
  unreachedEntry,
} from "../sync-helper";
import { commitIdsOf, LEGACY_OPERATION_ID_PREFIX } from "@phenylene/sync-core";
import { LocalStateUpdater } from "../../src";

const pushes = (env: any) =>
  env.controllable.all.filter((c: any) => c.method === "push");

describe("[N3] reset, then the saved state is restored while its push is in flight", () => {
  itReduxOnly(
    "fixed (was BUG): the restored commit is not sent again; the entity is pulled instead (A applied once)",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      const saved = structuredClone(env.state());
      expect(saved.entities[ENTITY][env.id].commitIds).toEqual([
        expect.any(String),
      ]);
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
    }
  );

  itReduxOnly(
    "fixed (was BUG): a push of the restored state dispatched while the first one is in flight waits, then pulls instead of sending",
    async () => {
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
    }
  );

  itReduxOnly(
    "the follow-up pull fails: the confirmed commit is still dropped and the failure is recorded with the push tag",
    async () => {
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
        message: expect.stringMatching(
          /^Push succeeded, but the follow-up pull failed/
        ),
      });
      expect((await env.serverEntity()).n).toBe(1);
    }
  );
});

describe("[N3] the follow-up pull fails while other commits remain", () => {
  itReduxOnly(
    "the remaining commit is still pushed and its response catches origin up; the follow-up pull error of the tag is cleared by that push",
    async () => {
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
      env.commit(B);
      const action = env.actions.push({ entityName: ENTITY, id: env.id });
      const p2 = env.store.dispatch(action);
      await flush();
      env.take("pull").fail(networkFailed());
      await flush();
      const c2 = env.take("push");
      expect(c2.payload.operations).toEqual([B]);
      await c2.deliver();
      await p2;
      expect(pushes(env)).toHaveLength(2);
      expect((await env.serverEntity()).n).toBe(11);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
      // Recorded when the pull failed; cleared once the push of the same tag
      // was applied, which caught origin up (review decision Q3).
      expect(env.state().error).toBeUndefined();
      expect(env.state().network.requests).toEqual([]);
    }
  );
});

describe("[ID] commits written without an operation id (public LocalStateUpdater)", () => {
  itReduxOnly(
    "a commit appended with phenyl/assign while a push is in flight is not mistaken for the confirmed one; it is pushed next",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      const [idA] = env.info().commitIds;
      const p1 = env.push();
      const call = env.take("push");
      // The application commits B with the public LocalStateUpdater: a legacy
      // id (no trusted id).
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), {
            entityName: ENTITY,
            id: env.id,
            operation: B,
          }),
        ])
      );
      await call.deliver();
      await p1;
      expect(env.info().commits).toEqual([B]);
      // No stale id on B: only its own legacy id.
      const idsB = commitIdsOf(env.info());
      expect(idsB).toHaveLength(1);
      expect(idsB).not.toContain(idA);
      expect(idsB![0].startsWith(LEGACY_OPERATION_ID_PREFIX)).toBe(true);

      const p2 = env.push();
      await flush();
      const c2 = env.take("push");
      expect(c2.payload.operations).toEqual([B]);
      await c2.deliver();
      await p2;
      expect((await env.serverEntity()).n).toBe(11);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );
});

/** A push of the current commits that fails with NetworkFailed. */
async function failPush(env: any) {
  const p = env.push();
  env.take("push").fail(networkFailed());
  await p;
}

describe("[H8] unreachedCommits by operation id", () => {
  it("a failed push records the ids of the commits it sent; a later failure records only the new ones", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await failPush(env);
    const [idA] = env.info().commitIds;
    expect(env.state().unreachedCommits).toEqual([unreachedEntry(env, [idA])]);
    env.commit(B);
    await failPush(env); // sent [A, B]
    const idB = env.info().commitIds[1];
    expect(env.state().unreachedCommits).toEqual([
      unreachedEntry(env, [idA]),
      unreachedEntry(env, [idB]),
    ]);
  });

  // Count based, the entry [A] (commitCount 1) outlived A (pushed by a
  // partial push, which does not clear entries) and repush sent the first
  // commit, B, which was never unreached.
  it("fixed (was BUG): an entry whose commits were pushed meanwhile is removed by repush without a request (B, never attempted, stays local)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await failPush(env);
    env.commit(B);
    const p = env.push(1);
    const c = env.take("push");
    expect(c.payload.operations).toEqual([A]);
    await c.deliver();
    await p;
    expect(env.info().commits).toEqual([B]);
    expect(env.state().unreachedCommits).toHaveLength(1);

    const r = env.repush();
    await flush();
    expect(env.controllable.pending).toEqual([]);
    await r;
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.info().commits).toEqual([B]);
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.state().network.requests).toEqual([]);
  });

  it("repush sends the commits of the entry still present (as the prefix up to the last one)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    env.commit(B);
    await failPush(env); // entry [A, B]
    env.commit(C);
    const r = env.repush();
    await flush();
    const re = env.take("push");
    expect(re.payload.operations).toEqual([A, B]);
    await re.deliver();
    await r;
    expect(env.state().unreachedCommits).toEqual([]);
    expect(env.info().commits).toEqual([C]);
    expect((await env.serverEntity()).n).toBe(11);
  });

  itReduxOnly(
    "an entry written by an older version (no commitIds) keeps the count-based behavior",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      env.commit(B);
      const s = env.state();
      env.store.dispatch(
        env.actions.replace({
          ...s,
          unreachedCommits: [
            { entityName: ENTITY, id: env.id, commitCount: 1 },
          ],
        })
      );
      const r = env.repush();
      await flush();
      const re = env.take("push");
      expect(re.payload.operations).toEqual([A]);
      await re.deliver();
      await r;
      expect(env.state().unreachedCommits).toEqual([]);
      expect(env.info().commits).toEqual([B]);
    }
  );
});

describe("[N4] re-follow removes the unreachedCommits entries of the entity", () => {
  it("fixed (was BUG): followAll", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await failPush(env);
    expect(env.state().unreachedCommits).toHaveLength(1);
    await env.store.dispatch(
      env.actions.followAll(ENTITY, [env.inserted.entity], {
        [env.id]: env.inserted.versionId,
      })
    );
    expect(env.info().commits).toEqual([]);
    expect(env.state().unreachedCommits).toEqual([]);
    env.commit(B);
    const r = env.repush();
    await flush();
    expect(env.controllable.pending).toEqual([]);
    expectResolvedResult(env, await r);
    expect((await env.serverEntity()).n).toBe(0);
  });

  // ADR-0014: setSession / login keep the user's commits (rebased onto the
  // user), so the entries still refer to present commits and are kept.
  it("setSession with the user entity keeps its commits, so its entries", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await failPush(env);
    expect(env.state().unreachedCommits).toHaveLength(1);
    const entries = env.state().unreachedCommits;
    await env.store.dispatch({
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
    expect(env.info().commits).toEqual([A]);
    expect(env.state().unreachedCommits).toEqual(entries);
  });

  it("setSession without a user keeps the entries (the entity is not followed again)", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    await failPush(env);
    const entries = env.state().unreachedCommits;
    await env.store.dispatch({
      type: "phenyl/setSession",
      payload: {
        session: {
          id: "s1",
          entityName: ENTITY,
          userId: env.id,
          expiredAt: "2100-01-01T00:00:00.000Z",
        },
      },
      tag: "set-session",
    });
    expect(env.state().unreachedCommits).toEqual(entries);
    expect(entries).toHaveLength(1);
  });

  it("the entries of other entities are kept; isOnline stays false (a network flag, not per entity)", async () => {
    const env = await createSyncEnv();
    const other = await env.server.insertAndGet({
      entityName: ENTITY,
      value: { n: 0, tags: [] },
    });
    const otherId = other.entity.id;
    env.store.dispatch(
      env.actions.follow(ENTITY, other.entity, other.versionId)
    );
    env.store.dispatch(
      env.actions.commit({ entityName: ENTITY, id: otherId, operation: B })
    );
    const p = env.store.dispatch(
      env.actions.push({ entityName: ENTITY, id: otherId })
    );
    env.take("push").fail(networkFailed());
    await p;
    env.commit(A);
    await failPush(env);
    expect(env.state().unreachedCommits).toHaveLength(2);
    const otherIds = env.state().entities[ENTITY][otherId].commitIds;
    env.follow();
    expect(env.state().unreachedCommits).toEqual([
      { ...unreachedEntry({ id: otherId }, otherIds), commitCount: 1 },
    ]);
    expect(env.state().network.isOnline).toBe(false);
  });
});
