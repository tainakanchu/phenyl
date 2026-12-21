/// <reference types="node" />
/**
 * Sync-reliability tests (part 8): review findings on client operation ids
 * (ADR-0007). See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 *
 * - R1: public `LocalStateUpdater.revert` + `commit` while a push is in
 *   flight never confirm a commit that was not sent (they made ids of the
 *   right length but misaligned; they now keep them aligned, see
 *   sync-reliability-9 for misaligned ids written by the application).
 * - R3 / R4: the registry of confirmed ids is per entity and never forgets
 *   the ids of the push it is adding (nor ids still present locally).
 * - R5: a public pull applies the registry too.
 */
import { describe, expect } from "vitest";
import type { Middleware } from "redux";
import {
  createSyncEnv,
  A,
  B,
  C,
  ENTITY,
  flush,
  it,
  itReduxOnly,
  networkFailed,
  unreachedEntry,
} from "../sync-helper";
import { LocalStateUpdater } from "../../src";
import { LEGACY_OPERATION_ID_PREFIX } from "@phenylene/sync-core";
import { PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX } from "../../src/middleware";
import { isPushResultUnknownError } from "@phenylene/sync-client";

const pushes = (env: any) =>
  env.controllable.all.filter((c: any) => c.method === "push");

const removesTag = (ops: any[]) =>
  ops.some((op) => op.$set && "network.requests" in op.$set);

/**
 * A middleware placed after the phenyl middleware. Once armed, it throws
 * `failure` instead of passing on the first `phenyl/assign` that removes a
 * network request tag (a push result write that does not land, F1).
 */
function dropsNextResultWrite(
  failure: unknown = new Error("middleware failed")
) {
  let armed = false;
  let thrown = false;
  const middleware: Middleware = () => (next) => (action: any) => {
    if (
      armed &&
      !thrown &&
      action.type === "phenyl/assign" &&
      removesTag(action.payload)
    ) {
      thrown = true;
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

/** Pushes the current commits; the server applies them, the result write does not land. */
async function pushNotLanded(
  env: any,
  hostile: ReturnType<typeof dropsNextResultWrite>,
  id = env.id
) {
  const p = env.store.dispatch(env.actions.push({ entityName: ENTITY, id }));
  hostile.arm();
  await env.take("push").deliver();
  await p.catch(() => undefined);
  expect(hostile.thrown).toBe(true);
}

describe("[R1] misaligned ids of the same length (public LocalStateUpdater.revert + commit during a push)", () => {
  itReduxOnly(
    "fixed (was BUG, LOSS): B, which carries A's id after the revert, is not removed as confirmed; it is pushed next",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      env.commit(B);
      const [idA, idB] = env.info().commitIds;
      const p1 = env.push(1); // sends [A]
      const call = env.take("push");
      expect(call.payload.operations).toEqual([A]);
      const target = { entityName: ENTITY, id: env.id };
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.revert(env.state(), { ...target, operations: [A] }),
        ])
      );
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), { ...target, operation: C }),
        ])
      );
      // Was: [B, C] with the ids of [A, B] (same length, misaligned). The
      // public revert now removes A's id and the public commit adds a legacy
      // id (see sync-reliability-9 for misaligned ids written by the
      // application).
      expect(env.info().commits).toEqual([B, C]);
      expect(env.info().commitIds).toHaveLength(2);
      expect(env.info().commitIds[0]).toBe(idB);
      expect(
        env.info().commitIds[1].startsWith(LEGACY_OPERATION_ID_PREFIX)
      ).toBe(true);
      expect(env.info().commitIds).not.toContain(idA);
      await call.deliver();
      await flush();
      // Nothing is confirmed by id: the entity is pulled (A is on the server).
      await env.take("pull").deliver();
      await p1;
      expect(env.info().commits).toEqual([B, C]);
      expect(env.info().origin.n).toBe(1);

      const p2 = env.push();
      await flush();
      const c2 = env.take("push");
      expect(c2.payload.operations).toEqual([B, C]);
      await c2.deliver();
      await p2;
      expect((await env.serverEntity()).n).toBe(111);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
      expect(env.state().error).toBeUndefined();
    }
  );
});

describe("[R1] misaligned ids against the confirmed-ids registry", () => {
  itReduxOnly(
    "fixed (was BUG, LOSS): a commit that carries a confirmed id after a revert + commit is pushed, not dropped as confirmed",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      await pushNotLanded(env, hostile); // the server applied A; A stays local
      const [idA] = env.info().commitIds;
      const target = { entityName: ENTITY, id: env.id };
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.revert(env.state(), { ...target, operations: [A] }),
        ])
      );
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), { ...target, operation: C }),
        ])
      );
      // Was: [C] with A's id. The public revert now removes A's id and the
      // public commit adds a legacy id (never confirmed by the registry).
      expect(env.info().commits).toEqual([C]);
      expect(env.info().commitIds).toHaveLength(1);
      expect(env.info().commitIds).not.toContain(idA);
      expect(
        env.info().commitIds[0].startsWith(LEGACY_OPERATION_ID_PREFIX)
      ).toBe(true);
      const p = env.push();
      await flush();
      const c = env.take("push");
      expect(c.payload.operations).toEqual([C]);
      await c.deliver();
      await p;
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );
});

describe("[R3] the confirmed-ids registry never forgets the ids of the push it adds", () => {
  itReduxOnly(
    "fixed (was BUG, DOUBLE-APPLY): 1100 commits pushed, result write not applied: the next push sends none of them again",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      const target = { entityName: ENTITY, id: env.id };
      const ops = Array.from({ length: 1100 }, () =>
        env.actions.commit({ ...target, operation: A })
      );
      for (const action of ops) env.store.dispatch(action);
      await pushNotLanded(env, hostile);
      expect(env.info().commits).toHaveLength(1100);
      expect((await env.serverEntity()).n).toBe(1100);

      const p2 = env.push();
      await flush();
      await env.take("pull").deliver();
      await flush();
      // Fails fast (instead of waiting for a response) if a push was sent.
      expect(env.controllable.pending).toEqual([]);
      await p2;
      expect(pushes(env)).toHaveLength(1);
      expect((await env.serverEntity()).n).toBe(1100);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    },
    20_000
  );
});

describe("[R4] the confirmed-ids registry is per entity", () => {
  itReduxOnly(
    "fixed (was BUG, LOSS): commits copied to another entity (phenyl/replace) are pushed to it",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      const other = await env.server.insertAndGet({
        entityName: ENTITY,
        value: { n: 0, tags: [] },
      });
      const otherId = other.entity.id;
      env.store.dispatch(
        env.actions.follow(ENTITY, other.entity, other.versionId)
      );
      env.commit(A);
      await pushNotLanded(env, hostile);
      expect((await env.serverEntity()).n).toBe(1);
      // The application copies the commits of e1 (with their ids) to e2.
      const s = env.state();
      const e1 = s.entities[ENTITY][env.id];
      const e2 = s.entities[ENTITY][otherId];
      env.store.dispatch(
        env.actions.replace({
          ...s,
          entities: {
            ...s.entities,
            [ENTITY]: {
              ...s.entities[ENTITY],
              [otherId]: {
                ...e2,
                commits: e1.commits,
                commitIds: e1.commitIds,
                head: { ...e2.origin, n: 1 },
              },
            },
          },
        })
      );
      const p = env.store.dispatch(
        env.actions.push({ entityName: ENTITY, id: otherId })
      );
      await flush();
      const c = env.take("push");
      expect(c.payload.id).toBe(otherId);
      expect(c.payload.operations).toEqual([A]);
      await c.deliver();
      await p;
      expect(
        (await env.server.get({ entityName: ENTITY, id: otherId })).entity.n
      ).toBe(1);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );
});

describe("[R5] a public pull applies the confirmed-ids registry", () => {
  itReduxOnly(
    "fixed (was BUG): after a result write that did not land, a pull removes the confirmed commit (head no longer counts it twice)",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      await pushNotLanded(env, hostile);
      expect(env.info().commits).toEqual([A]);
      const p = env.pull();
      await env.take("pull").deliver();
      await p;
      expect(env.info().origin.n).toBe(1);
      expect(env.info().commits).toEqual([]);
      expect(env.info().commitIds).toEqual([]);
      expect(env.head().n).toBe(1);
    }
  );
});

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

/**
 * R6: a push response of the wrong shape tells nothing about the push: no
 * id is recorded as confirmed, the commits are kept, an error is recorded
 * with the tag (unless the response belongs to an older lineage) and the
 * tag is removed. It blocks the entity like an unknown server failure and
 * is verified by a pull (ADR-0009): the push's base versionId means not
 * applied (the commits may be pushed again); another one keeps the block.
 */
describe("[R6] malformed push responses", () => {
  it("fixed (was BUG): a full-entity response without the entity does not corrupt the entity info; the commit is pushed again", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const origin = env.info().origin;
    const action = env.actions.push({ entityName: ENTITY, id: env.id });
    const p = env.store.dispatch(action);
    env.take("push").respondWith({ hasEntity: 1, versionId: "broken" }); // no entity
    await flush();
    await env.take("pull").deliver();
    await p;
    expect(env.state().error).toMatchObject({
      type: "InvalidData",
      actionTag: action.tag,
    });
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().origin).toEqual(origin);
    expect(env.info().versionId).toBe(env.inserted.versionId);
    expect(env.info().commits).toEqual([A]);
    // Nothing recorded as confirmed: A is sent again (not dropped and pulled).
    const p2 = env.push();
    await flush();
    const c2 = env.take("push");
    expect(c2.payload.operations).toEqual([A]);
    await c2.deliver();
    await p2;
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.info().commits).toEqual([]);
  });

  it("fixed (was BUG): a malformed response on the stale path (never read there) confirms nothing", async () => {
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
    push.respondWith({ hasEntity: 0, versionId: "broken" }); // no operations
    await flush();
    // Only the verifying pull, which finds another versionId (C, written
    // by someone else): the result stays unknown (conservative).
    await env.take("pull").deliver();
    expect(env.controllable.pending).toEqual([]);
    await p;
    expect(env.state().error).toMatchObject({
      type: "InvalidData",
      actionTag: action.tag,
    });
    expect(isPushResultUnknownError(env.state().error)).toBe(true);
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([A]);
    expect(env.info().origin.n).toBe(100);
  });

  it("fixed (was BUG): a malformed response of an older lineage records nothing and catches nothing up", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    const p = env.push();
    const push = env.take("push");
    env.follow(); // re-follow: the response is discarded
    push.respondWith({ hasEntity: 1 }); // no entity, no versionId
    await flush();
    expect(env.controllable.pending).toEqual([]);
    await p;
    expect(env.state().error).toBeUndefined();
    expect(env.state().network.requests).toEqual([]);
    expect(env.info().commits).toEqual([]);
  });
});

/**
 * R2: an unreachedCommits entry with operation ids, while the ids of the
 * state were relabelled as legacy (lengths differ after a commit by the
 * public LocalStateUpdater, or a state written by an older version). The
 * entry falls back to its commit count instead of being dropped unsent.
 */
describe("[R2] repush of an entry with ids when the state's ids were relabelled", () => {
  const failPush = async (env: any) => {
    const p = env.push();
    env.take("push").fail(networkFailed());
    await p;
  };

  itReduxOnly(
    "fixed (was BUG, stuck commits): a commit by the public LocalStateUpdater (no id): the entry's commit is still repushed",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      await failPush(env);
      expect(env.state().unreachedCommits).toEqual([
        unreachedEntry(env, env.info().commitIds),
      ]);
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), {
            entityName: ENTITY,
            id: env.id,
            operation: B,
          }),
        ])
      );
      const r = env.repush();
      await flush();
      const re = env.take("push");
      expect(re.payload.operations).toEqual([A]);
      await re.deliver();
      await r;
      expect(env.state().unreachedCommits).toEqual([]);
      expect(env.info().commits).toEqual([B]);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );

  itReduxOnly(
    "fixed (was BUG, stuck commits): a state written by an older version (commits without commitIds) keeps the count-based repush",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      await failPush(env);
      env.commit(B);
      const s = env.state();
      const { commitIds, ...info } = s.entities[ENTITY][env.id];
      expect(commitIds).toHaveLength(2);
      env.store.dispatch(
        env.actions.replace({
          ...s,
          entities: { ...s.entities, [ENTITY]: { [env.id]: info } },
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
      expect((await env.serverEntity()).n).toBe(1);
    }
  );
});

/**
 * R7: whether a push result write landed is told by the tag it removes. When
 * the tag was already gone before the write (the application replaced the
 * LocalState with `phenyl/replace`, same session), the write's effect cannot
 * be observed: it is no longer taken as landed, so a write that did not
 * land is recorded with the tag rather than reported as applied.
 */
describe("[R7] push result write when the tag was removed meanwhile by phenyl/replace", () => {
  itReduxOnly(
    "fixed (was BUG): the write did not land: recorded with the push tag (was: taken as applied, nothing recorded)",
    async () => {
      const failure = new Error("middleware failed");
      const hostile = dropsNextResultWrite(failure);
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      const p = env.push();
      const [tag] = env.state().network.requests;
      const call = env.take("push");
      const s = env.state();
      env.store.dispatch(
        env.actions.replace({ ...s, network: { ...s.network, requests: [] } })
      );
      hostile.arm();
      await call.deliver();
      let rejection: unknown;
      await p.catch((e: unknown) => (rejection = e));
      expect(hostile.thrown).toBe(true);
      expect(rejection).toBeUndefined();
      // Distinguishable from a push failure (N3): the push itself succeeded.
      expect(env.state().error).toMatchObject({
        message: `${PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX}middleware failed`,
        actionTag: tag,
      });
      expect(env.info().commits).toEqual([A]);
      expect(env.state().network.requests).toEqual([]);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );

  itReduxOnly(
    "the write landed and a subscriber threw: recorded with the push tag as well (whether it landed is unknown: a distinguishable message); the commit is confirmed",
    async () => {
      const failure = new Error("subscriber failed");
      const env = await createSyncEnv();
      env.commit(A);
      const p = env.push();
      const [tag] = env.state().network.requests;
      const call = env.take("push");
      const s = env.state();
      env.store.dispatch(
        env.actions.replace({ ...s, network: { ...s.network, requests: [] } })
      );
      let thrown = false;
      const unsubscribe = env.store.subscribe(() => {
        if (thrown || env.info().commits.length !== 0) return;
        thrown = true;
        throw failure;
      });
      await call.deliver();
      await p.catch(() => undefined);
      unsubscribe();
      expect(thrown).toBe(true);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
      // Distinguishable from a push failure (N3): the push itself succeeded.
      expect(env.state().error).toMatchObject({
        message: `${PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX}subscriber failed`,
        actionTag: tag,
      });
    }
  );
});

describe("[R7] push result write after phenyl/reset (session boundary)", () => {
  itReduxOnly(
    "a subscriber that throws during the final write is not lost: the push rejects with it (nothing is recorded after a reset)",
    async () => {
      const failure = new Error("subscriber failed");
      const env = await createSyncEnv();
      env.commit(A);
      const p = env.push();
      const call = env.take("push");
      env.store.dispatch(env.actions.reset());
      let thrown = false;
      const unsubscribe = env.store.subscribe(() => {
        if (thrown) return;
        thrown = true;
        throw failure;
      });
      await call.deliver();
      let rejection: unknown;
      await p.catch((e: unknown) => (rejection = e));
      unsubscribe();
      expect(thrown).toBe(true);
      expect(rejection).toBe(failure);
      expect(env.state().error).toBeUndefined();
      expect(env.state().network.requests).toEqual([]);
    }
  );
});

/**
 * R8: `until` counts the commits left after the confirmed ones are dropped
 * (the commits the push reads), and never more than `until` are sent.
 */
describe("[R8] push({ until }) after confirmed commits are dropped", () => {
  itReduxOnly(
    "documented: until = 1 sends the first commit left after the drop (B), and only it",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      await pushNotLanded(env, hostile);
      env.commit(B);
      env.commit(C);
      expect(env.info().commits).toEqual([A, B, C]);
      const p = env.push(1);
      await flush();
      await env.take("pull").deliver();
      await flush();
      const c = env.take("push");
      expect(c.payload.operations).toEqual([B]);
      await c.deliver();
      await p;
      expect(pushes(env)).toHaveLength(2);
      expect((await env.serverEntity()).n).toBe(11);
      expect(env.info().commits).toEqual([C]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );
});

/**
 * Q3: the follow-up pull error of a drop (`dropConfirmedCommits`) is cleared
 * only by the push of the same tag and the same entity: repush sends the
 * entries of several entities under one tag.
 */
describe("[Q3] the follow-up pull error is cleared per entity", () => {
  itReduxOnly(
    "repush: e1's failed drop-pull error is kept when e2's push (same tag) is applied",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      const other = await env.server.insertAndGet({
        entityName: ENTITY,
        value: { n: 0, tags: [] },
      });
      const otherId = other.entity.id;
      env.store.dispatch(
        env.actions.follow(ENTITY, other.entity, other.versionId)
      );
      const failPushOf = async (id: string) => {
        const p = env.store.dispatch(
          env.actions.push({ entityName: ENTITY, id })
        );
        env.take("push").fail(networkFailed());
        await p;
      };
      env.commit(A);
      await failPushOf(env.id); // entry e1 [A]
      env.store.dispatch(
        env.actions.commit({ entityName: ENTITY, id: otherId, operation: B })
      );
      await failPushOf(otherId); // entry e2 [B]
      env.commit(C);
      await pushNotLanded(env, hostile); // the server applied [A, C] on e1
      expect(env.state().unreachedCommits).toHaveLength(2);

      const action = env.actions.repush();
      const r = env.store.dispatch(action);
      await flush();
      env.take("pull").fail(networkFailed()); // e1's drop-pull
      await flush();
      const c = env.take("push");
      expect(c.payload.id).toBe(otherId);
      await c.deliver();
      await r;
      expect(env.info().commits).toEqual([]);
      expect(env.state().unreachedCommits).toEqual([]);
      expect(env.state().error).toMatchObject({
        actionTag: action.tag,
        message: expect.stringMatching(
          /^Push succeeded, but the follow-up pull failed/
        ),
      });
    }
  );
});
