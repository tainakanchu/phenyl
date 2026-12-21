/// <reference types="node" />
/**
 * Sync-reliability tests (part 9): verification review of the client
 * operation ids (ADR-0007). See sync-reliability.test.ts for conventions.
 * A = {$inc:{n:1}}, B = {$inc:{n:10}}, C = {$inc:{n:100}}.
 *
 * - N1: a JSON copy of the LocalState (`phenyl/replace` with
 *   `JSON.parse(JSON.stringify(state))`, e.g. a persisted store) keeps the
 *   ids of its commits; an operation that JSON does not reproduce exactly
 *   (`undefined` values, Dates) must not make them contradict their own
 *   ids (a confirmed commit would be sent again).
 * - N1 (a): the public `LocalStateUpdater.commit` / `revert` keep aligned
 *   `commitIds` aligned (and unset missing / misaligned ones); a
 *   misalignment written by the application itself is still detected (the
 *   veto).
 * - N2: rewriting commits while a push of the entity is in flight is
 *   unsupported (documented); a public revert keeps the ids of the others.
 * - ID-F1: after a push result write that did not land (F1), the public
 *   updater keeps the confirmed commit's id, so it is not sent again.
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
  itReduxOnly,
  networkFailed,
} from "../sync-helper";
import { LocalStateUpdater } from "../../src";
import { LEGACY_OPERATION_ID_PREFIX } from "@phenylene/sync-core";

const pushes = (env: any) =>
  env.controllable.all.filter((c: any) => c.method === "push");

/** Settles every request the engine sends (in order) until none is pending. */
async function deliverAll(env: any) {
  await flush();
  while (env.controllable.pending.length > 0) {
    await env.take().deliver();
    await flush();
  }
}

/** Pushes the entity and lets every request it sends complete. */
async function pushAndSettle(env: any) {
  const p = env.push();
  await deliverAll(env);
  await p;
}

/** `phenyl/replace` with a JSON copy of the LocalState (persist / rehydrate). */
const replaceWithJsonCopy = (env: any) =>
  env.store.dispatch(
    env.actions.replace(JSON.parse(JSON.stringify(env.state())))
  );

const removesTag = (ops: any[]) =>
  ops.some((op) => op.$set && "network.requests" in op.$set);

/** Throws instead of passing on the first push result write once armed (F1). */
function dropsNextResultWrite() {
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
      throw new Error("middleware failed");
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

/** An operation whose JSON copy differs (`memo: undefined` is dropped). */
const WITH_UNDEFINED = { $inc: { n: 1 }, $set: { memo: undefined } };
/** An operation whose JSON copy differs (the Date becomes a string). */
const WITH_DATE = { $inc: { n: 1 }, $set: { at: new Date(0) } };

describe("[N1] a JSON copy of the LocalState while a push is in flight", () => {
  for (const [label, op] of [
    ["an undefined value", WITH_UNDEFINED],
    ["a Date", WITH_DATE],
  ] as const) {
    itReduxOnly(
      `fixed (was BUG, DOUBLE-APPLY): a commit with ${label} is confirmed by its id, not sent again`,
      async () => {
        const env = await createSyncEnv();
        env.commit(op);
        const p = env.push();
        const call = env.take("push");
        replaceWithJsonCopy(env);
        expect(env.info().commits).not.toStrictEqual([op]);
        expect(env.info().commitIds).toHaveLength(1);
        await call.deliver();
        await deliverAll(env);
        await p;
        expect(env.info().commits).toEqual([]);
        expect(env.state().error).toBeUndefined();

        await pushAndSettle(env);
        expect(pushes(env)).toHaveLength(1);
        expect((await env.serverEntity()).n).toBe(1);
        expect(env.info().origin.n).toBe(1);
      }
    );
  }
});

describe("[N1] a JSON copy of the LocalState after a push result write that did not land (F1)", () => {
  itReduxOnly(
    "fixed (was BUG, DOUBLE-APPLY): the confirmed commit is dropped (and pulled), not sent again",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(WITH_UNDEFINED);
      const p = env.push();
      hostile.arm();
      await env.take("push").deliver();
      await p.catch(() => undefined);
      expect(hostile.thrown).toBe(true);
      expect(env.info().commits).toEqual([WITH_UNDEFINED]);
      expect((await env.serverEntity()).n).toBe(1);

      replaceWithJsonCopy(env);
      expect(env.info().commits).not.toStrictEqual([WITH_UNDEFINED]);
      await pushAndSettle(env);
      expect(pushes(env)).toHaveLength(1);
      expect((await env.serverEntity()).n).toBe(1);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin.n).toBe(1);
    }
  );
});

describe("[N1 (a)] the public LocalStateUpdater does not misalign the operation ids of the commits it changes", () => {
  itReduxOnly(
    "missing ids stay missing; aligned ids stay aligned (a legacy id for its commit, the reverted commits' ids removed)",
    async () => {
      const env = await createSyncEnv();
      const target = { entityName: ENTITY, id: env.id };
      // On an entity without commitIds (e.g. written by an older version).
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), { ...target, operation: C }),
        ])
      );
      expect(env.info().commits).toEqual([C]);
      expect(env.info().commitIds).toBeUndefined();
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.revert(env.state(), { ...target, operations: [C] }),
        ])
      );
      expect(env.info().commits).toEqual([]);
      expect(env.info()).not.toHaveProperty("commitIds");
      env.commit(A);
      const [idA] = env.info().commitIds;
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.commit(env.state(), { ...target, operation: B }),
        ])
      );
      expect(env.info().commits).toEqual([A, B]);
      expect(env.info().commitIds).toHaveLength(2);
      const [, idB] = env.info().commitIds;
      expect(env.info().commitIds[0]).toBe(idA);
      expect(idB.startsWith(LEGACY_OPERATION_ID_PREFIX)).toBe(true);
      env.commit(C);
      const idC = env.info().commitIds[2];
      expect(env.info().commitIds).toEqual([idA, idB, idC]);
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.revert(env.state(), { ...target, operations: [B] }),
        ])
      );
      expect(env.info().commits).toEqual([A, C]);
      expect(env.info().commitIds).toEqual([idA, idC]);
      await pushAndSettle(env);
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([]);
    }
  );
});

describe("[N1] misaligned ids written by the application (veto, defence in depth)", () => {
  itReduxOnly(
    "ids of the right length but swapped while a push is in flight: B, which carries A's id, is not taken as confirmed",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      env.commit(B);
      const p1 = env.push(1); // sends [A]
      const call = env.take("push");
      const s = env.state();
      const info = s.entities[ENTITY][env.id];
      // [B, A] with the ids of [A, B].
      env.store.dispatch(
        env.actions.replace({
          ...s,
          entities: {
            ...s.entities,
            [ENTITY]: {
              ...s.entities[ENTITY],
              [env.id]: { ...info, commits: [B, A] },
            },
          },
        })
      );
      await call.deliver();
      await deliverAll(env);
      await p1;
      // Nothing confirmed by id; by deep equality, B (first) is not A.
      expect(env.info().commits).toEqual([B, A]);
      expect(env.info().origin.n).toBe(1);
      expect((await env.serverEntity()).n).toBe(1);
    }
  );
});

describe("[N1] misaligned ids written by the application against the confirmed-ids registry (veto)", () => {
  itReduxOnly(
    "a commit that carries a confirmed id with another operation is pushed, not dropped as confirmed",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      const p1 = env.push();
      hostile.arm();
      await env.take("push").deliver();
      await p1.catch(() => undefined);
      expect(hostile.thrown).toBe(true);
      // [C] with A's (confirmed) id.
      const s = env.state();
      const info = s.entities[ENTITY][env.id];
      env.store.dispatch(
        env.actions.replace({
          ...s,
          entities: {
            ...s.entities,
            [ENTITY]: {
              ...s.entities[ENTITY],
              [env.id]: { ...info, commits: [C] },
            },
          },
        })
      );
      expect(env.info().commitIds).toHaveLength(1);
      const p = env.push();
      await flush();
      const c = env.take("push");
      expect(c.payload.operations).toEqual([C]);
      await c.deliver();
      await deliverAll(env);
      await p;
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([]);
    }
  );
});

describe("[N2] rewriting commits while a push of the entity is in flight (unsupported)", () => {
  itReduxOnly(
    "fixed (was DOUBLE-APPLY): A reverted while [A, B] is in flight: B keeps its id and is confirmed by it, not sent again",
    async () => {
      const env = await createSyncEnv();
      env.commit(A);
      env.commit(B);
      const idB = env.info().commitIds[1];
      const p = env.push(); // sends [A, B]
      const call = env.take("push");
      env.store.dispatch(
        env.actions.assign([
          LocalStateUpdater.revert(env.state(), {
            entityName: ENTITY,
            id: env.id,
            operations: [A],
          }),
        ])
      );
      expect(env.info().commits).toEqual([B]);
      expect(env.info().commitIds).toEqual([idB]);
      await call.deliver();
      await deliverAll(env);
      await p;
      // The response no longer matches the commits (stale, pulled), but B is
      // removed by its id (was: kept, then sent again).
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin.n).toBe(11);
      await pushAndSettle(env);
      expect(pushes(env)).toHaveLength(1);
      expect((await env.serverEntity()).n).toBe(11);
    }
  );
});

describe("[N4] the drop-pull failure of a repush is kept until the whole repush has finished", () => {
  itReduxOnly(
    "two entries of the same entity: the error recorded by the first entry's drop is cleared once the second entry's push is applied",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      const failPush = async () => {
        const p = env.push();
        env.take("push").fail(networkFailed());
        await p;
      };
      env.commit(A);
      await failPush(); // entry [a]
      env.commit(B);
      await failPush(); // entry [b]
      expect(env.state().unreachedCommits).toHaveLength(2);
      const p1 = env.push(1); // [A]: applied by the server, the write does not land
      hostile.arm();
      await env.take("push").deliver();
      await p1.catch(() => undefined);
      expect(hostile.thrown).toBe(true);
      expect(env.info().commits).toEqual([A, B]);

      const action = env.actions.repush();
      const r = env.store.dispatch(action);
      await flush();
      env.take("pull").fail(networkFailed()); // entry [a]: the drop-pull fails
      await flush();
      const c = env.take("push"); // entry [b]
      expect(c.payload.operations).toEqual([B]);
      await c.deliver();
      await r;
      expect((await env.serverEntity()).n).toBe(11);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
      expect(env.state().unreachedCommits).toEqual([]);
      // The push of the same tag and entity caught origin up: the error is gone.
      expect(env.state().error).toBeUndefined();
    }
  );
});

describe("[ID-F1] the public LocalStateUpdater after a push result write that did not land (F1)", () => {
  const target = (env: any) => ({ entityName: ENTITY, id: env.id });
  const publicCommit = (env: any, operation: any) =>
    env.store.dispatch(
      env.actions.assign([
        LocalStateUpdater.commit(env.state(), { ...target(env), operation }),
      ])
    );
  const publicRevert = (env: any, operations: any[]) =>
    env.store.dispatch(
      env.actions.assign([
        LocalStateUpdater.revert(env.state(), { ...target(env), operations }),
      ])
    );
  /** Pushes `until` commits; the server applies them, the result write does not land. */
  async function pushNotLanded(
    env: any,
    hostile: ReturnType<typeof dropsNextResultWrite>,
    until?: number
  ) {
    const p = env.push(until);
    hostile.arm();
    await env.take("push").deliver();
    await p.catch(() => undefined);
    expect(hostile.thrown).toBe(true);
  }

  itReduxOnly(
    "fixed (was BUG, DOUBLE-APPLY): commit(C) + revert([C]) keeps A's confirmed id: A is not sent again",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      await pushNotLanded(env, hostile);
      expect(env.info().commits).toEqual([A]);
      const [idA] = env.info().commitIds;
      publicCommit(env, C);
      publicRevert(env, [C]);
      expect(env.info().commits).toEqual([A]);
      expect(env.info().commitIds).toEqual([idA]);

      await pushAndSettle(env);
      expect(pushes(env)).toHaveLength(1);
      expect((await env.serverEntity()).n).toBe(1);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );

  itReduxOnly(
    "fixed (was BUG, DOUBLE-APPLY): after push(1) of [A, B], revert([B]) + commit(C): A is not sent again, C is",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      env.commit(B);
      await pushNotLanded(env, hostile, 1);
      expect(env.info().commits).toEqual([A, B]);
      const [idA] = env.info().commitIds;
      publicRevert(env, [B]);
      publicCommit(env, C);
      expect(env.info().commits).toEqual([A, C]);
      expect(env.info().commitIds).toHaveLength(2);
      expect(env.info().commitIds[0]).toBe(idA);

      await pushAndSettle(env);
      expect(
        pushes(env)
          .slice(1)
          .map((c: any) => c.payload.operations)
      ).toEqual([[C]]);
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );

  itReduxOnly(
    "fixed (was BUG, DOUBLE-APPLY): a public commit(C) alone: A is not sent again, C is",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      await pushNotLanded(env, hostile);
      publicCommit(env, C);
      expect(env.info().commits).toEqual([A, C]);
      expect(env.info().commitIds).toHaveLength(2);

      await pushAndSettle(env);
      expect(
        pushes(env)
          .slice(1)
          .map((c: any) => c.payload.operations)
      ).toEqual([[C]]);
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([]);
      expect(env.info().origin).toEqual(await env.serverEntity());
    }
  );

  itReduxOnly(
    "documented (DOUBLE-APPLY, as before operation ids): a public commit's legacy id is not in the registry: after F1 it is sent again",
    async () => {
      const hostile = dropsNextResultWrite();
      const env = await createSyncEnv({
        downstreamMiddleware: hostile.middleware,
      });
      env.commit(A);
      publicCommit(env, C);
      await pushNotLanded(env, hostile); // the server applied [A, C]
      expect((await env.serverEntity()).n).toBe(101);
      expect(env.info().commits).toEqual([A, C]);

      await pushAndSettle(env);
      // A (trusted id) is dropped by the registry; C (legacy id) is compared
      // by deep equality and sent again.
      expect(
        pushes(env)
          .slice(1)
          .map((c: any) => c.payload.operations)
      ).toEqual([[C]]);
      expect((await env.serverEntity()).n).toBe(201);
    }
  );
});
