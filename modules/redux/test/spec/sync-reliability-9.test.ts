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
 * - N1 (a): the public `LocalStateUpdater.commit` / `revert` drop
 *   `commitIds`; a misalignment written by the application itself is still
 *   detected (the veto).
 * - N2: rewriting commits while a push of the entity is in flight is
 *   unsupported (documented, as before operation ids).
 */
import { describe, expect } from "vitest";
import type { Middleware } from "redux";
import { createSyncEnv, A, B, C, ENTITY, flush, itReduxOnly } from "../sync-helper";
import { LocalStateUpdater } from "../../src";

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
  env.store.dispatch(env.actions.replace(JSON.parse(JSON.stringify(env.state()))));

const removesTag = (ops: any[]) =>
  ops.some((op) => op.$set && "network.requests" in op.$set);

/** Throws instead of passing on the first push result write once armed (F1). */
function dropsNextResultWrite() {
  let armed = false;
  let thrown = false;
  const middleware: Middleware = () => (next) => (action: any) => {
    if (armed && !thrown && action.type === "phenyl/assign" && removesTag(action.payload)) {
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
    itReduxOnly(`fixed (was BUG, DOUBLE-APPLY): a commit with ${label} is confirmed by its id, not sent again`, async () => {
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
    });
  }
});

describe("[N1] a JSON copy of the LocalState after a push result write that did not land (F1)", () => {
  itReduxOnly("fixed (was BUG, DOUBLE-APPLY): the confirmed commit is dropped (and pulled), not sent again", async () => {
    const hostile = dropsNextResultWrite();
    const env = await createSyncEnv({ downstreamMiddleware: hostile.middleware });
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
  });
});

describe("[N1 (a)] the public LocalStateUpdater drops the operation ids of the commits it changes", () => {
  itReduxOnly("commit and revert unset commitIds (the engine relabels the commits with legacy ids)", async () => {
    const env = await createSyncEnv();
    const target = { entityName: ENTITY, id: env.id };
    env.commit(A);
    expect(env.info().commitIds).toHaveLength(1);
    env.store.dispatch(
      env.actions.assign([LocalStateUpdater.commit(env.state(), { ...target, operation: B })])
    );
    expect(env.info().commits).toEqual([A, B]);
    expect(env.info().commitIds).toBeUndefined();
    env.commit(C);
    expect(env.info().commitIds).toHaveLength(3);
    env.store.dispatch(
      env.actions.assign([LocalStateUpdater.revert(env.state(), { ...target, operations: [B] })])
    );
    expect(env.info().commits).toEqual([A, C]);
    expect(env.info().commitIds).toBeUndefined();
    await pushAndSettle(env);
    expect((await env.serverEntity()).n).toBe(101);
    expect(env.info().commits).toEqual([]);
  });
});

describe("[N1] misaligned ids written by the application (veto, defence in depth)", () => {
  itReduxOnly("ids of the right length but swapped while a push is in flight: B, which carries A's id, is not taken as confirmed", async () => {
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
          [ENTITY]: { ...s.entities[ENTITY], [env.id]: { ...info, commits: [B, A] } },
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
  });
});

describe("[N2] rewriting commits while a push of the entity is in flight (unsupported)", () => {
  itReduxOnly("documented (DOUBLE-APPLY, as before operation ids): A reverted while [A, B] is in flight: B is sent again", async () => {
    const env = await createSyncEnv();
    env.commit(A);
    env.commit(B);
    const p = env.push(); // sends [A, B]
    const call = env.take("push");
    env.store.dispatch(
      env.actions.assign([
        LocalStateUpdater.revert(env.state(), { entityName: ENTITY, id: env.id, operations: [A] }),
      ])
    );
    expect(env.info().commits).toEqual([B]);
    expect(env.info().commitIds).toBeUndefined();
    await call.deliver();
    await deliverAll(env);
    await p;
    // The response no longer matches the commits: stale, pulled; B is kept.
    expect(env.info().commits).toEqual([B]);
    expect(env.info().origin.n).toBe(11);
    await pushAndSettle(env);
    expect((await env.serverEntity()).n).toBe(21);
  });
});
