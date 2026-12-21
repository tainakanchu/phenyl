/**
 * `requestTimeoutMs` option of `createRedux` / `createMiddleware`
 * (ADR-0009). The semantics are tested in `@phenylene/sync-client`
 * (`test/request-timeout.test.ts`); this checks that the option reaches the
 * engine through the Redux adapter.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createStore, combineReducers, applyMiddleware } from "redux";
import { createSyncServer, ENTITY, flush } from "../../../client/test/sync-env";
import { PUSH_RESULT_UNKNOWN_ERROR_PREFIX } from "@phenylene/sync-client";
import { createRedux, createReducer, ActionCreator } from "../../src";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("requestTimeoutMs option", () => {
  it("a push without a response within the timeout finishes with a result-unknown error and is not re-sent", async () => {
    const env = await createSyncServer();
    const store: any = createStore(
      combineReducers({ phenyl: createReducer<any>() as any }),
      applyMiddleware(
        createRedux<any>({
          client: env.controllable.client,
          storeKey: "phenyl",
          requestTimeoutMs: 500,
        }).middleware
      )
    );
    const actions = new ActionCreator<any>();
    store.dispatch(actions.useEntities([ENTITY]));
    store.dispatch(
      actions.follow(ENTITY, env.inserted.entity, env.inserted.versionId as any)
    );
    const operation = { $inc: { n: 1 } };
    store.dispatch(
      actions.commit({ entityName: ENTITY, id: env.id, operation })
    );

    const pushed = store.dispatch(
      actions.push({ entityName: ENTITY, id: env.id })
    );
    const late = env.take("push");
    vi.advanceTimersByTime(500);
    await pushed;
    const state = store.getState().phenyl;
    expect(state.network.requests).toEqual([]);
    expect(
      state.error.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);

    await store.dispatch(actions.push({ entityName: ENTITY, id: env.id }));
    expect(
      env.controllable.all.filter((c) => c.method === "push")
    ).toHaveLength(1);

    await late.deliver();
    await flush();
    expect(store.getState().phenyl.entities[ENTITY][env.id].commits).toEqual(
      []
    );
    expect((await env.serverEntity()).n).toBe(1);
  });
});

describe("phenyl/resolveUnknown", () => {
  async function blockedStore() {
    const env = await createSyncServer();
    const store: any = createStore(
      combineReducers({ phenyl: createReducer<any>() as any }),
      applyMiddleware(
        createRedux<any>({
          client: env.controllable.client,
          storeKey: "phenyl",
          requestTimeoutMs: 500,
        }).middleware
      )
    );
    const actions = new ActionCreator<any>();
    store.dispatch(actions.useEntities([ENTITY]));
    store.dispatch(
      actions.follow(ENTITY, env.inserted.entity, env.inserted.versionId as any)
    );
    store.dispatch(
      actions.commit({
        entityName: ENTITY,
        id: env.id,
        operation: { $inc: { n: 1 } },
      })
    );
    const pushed = store.dispatch(
      actions.push({ entityName: ENTITY, id: env.id })
    );
    env.take("push");
    vi.advanceTimersByTime(500);
    await pushed;
    expect(
      store
        .getState()
        .phenyl.error.message.startsWith(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)
    ).toBe(true);
    return { env, store, actions };
  }

  it('"retry" clears the block and the error; the commits are pushed again', async () => {
    const { env, store, actions } = await blockedStore();
    await store.dispatch(
      actions.resolveUnknown({ entityName: ENTITY, id: env.id }, "retry")
    );
    expect(store.getState().phenyl.error).toBeUndefined();
    const pushed = store.dispatch(
      actions.push({ entityName: ENTITY, id: env.id })
    );
    await env.take("push").deliver();
    await pushed;
    expect(store.getState().phenyl.entities[ENTITY][env.id].commits).toEqual(
      []
    );
    expect((await env.serverEntity()).n).toBe(1);
  });

  it('"discard" drops the sent commits and pulls', async () => {
    const { env, store, actions } = await blockedStore();
    const resolved = store.dispatch(
      actions.resolveUnknown({ entityName: ENTITY, id: env.id }, "discard")
    );
    await flush();
    await env.take("pull").deliver();
    await resolved;
    const state = store.getState().phenyl;
    expect(state.error).toBeUndefined();
    expect(state.entities[ENTITY][env.id].commits).toEqual([]);
    expect(
      env.controllable.all.filter((c) => c.method === "push")
    ).toHaveLength(1);
  });
});
