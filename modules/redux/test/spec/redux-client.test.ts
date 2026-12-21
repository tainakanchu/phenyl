/**
 * The Redux-backed client (`createReduxPhenylClient`, ADR-0011): a
 * `PhenylClient`-like API over a Redux store with the phenyl middleware,
 * where operations are dispatched as the usual actions and outcomes are read
 * from the middleware's engine by the action's tag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
  Middleware,
  Store,
} from "redux";
import { configureStore } from "@reduxjs/toolkit";
import { createServerError } from "@phenylene/utils";
import { isPushResultUnknownError } from "@phenylene/sync-client";
import {
  ActionCreator,
  CONNECT_ACTION_TYPE,
  createRedux,
  createReduxPhenylClient,
  ReduxPhenylClient,
} from "../../src";
import { PhenylReduxConnection } from "../../src/connection";
import {
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
} from "../../../client/test/sync-env";

const A = { $inc: { n: 1 } };
const TIMEOUT = 1000;

function counterReducer(state = 0, action: AnyAction) {
  return action.type === "counter/inc" ? state + 1 : state;
}

/** Records the actions that reach it (`before` / `after` the phenyl middleware). */
function recorder() {
  const actions: AnyAction[] = [];
  const middleware: Middleware = () => (next) => (action) => {
    actions.push(action);
    return next(action);
  };
  return { actions, middleware };
}

function createReduxStore(
  transport: any,
  options: { storeKey?: string; requestTimeoutMs?: number } = {}
) {
  const storeKey = options.storeKey ?? "phenyl";
  const phenylRedux = createRedux<any>({
    client: transport,
    storeKey,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  const before = recorder();
  const after = recorder();
  const reducerSeen: AnyAction[] = [];
  const store: Store<any> = createStore(
    combineReducers({
      [storeKey]: (state: any, action: AnyAction) => {
        reducerSeen.push(action);
        return phenylRedux.reducer(state, action as any);
      },
      counter: counterReducer,
    }),
    applyMiddleware(before.middleware, phenylRedux.middleware, after.middleware)
  );
  return { store, phenylRedux, before, after, reducerSeen };
}

async function createEnv(requestTimeoutMs?: number) {
  const base = await createSyncServer();
  const redux = createReduxStore(base.controllable.client, {
    requestTimeoutMs,
  });
  const client = createReduxPhenylClient<any>(redux.store);
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  redux.before.actions.length = 0;
  const sent = (method: string) =>
    base.controllable.all.filter((c) => c.method === method).length;
  return { ...base, ...redux, client, counter, sent };
}

describe("createReduxPhenylClient: connecting", () => {
  it("connects to the phenyl middleware without the probe reaching reducers or later middleware", async () => {
    const { server } = await createSyncServer();
    const { store, before, after, reducerSeen } = createReduxStore(server);
    reducerSeen.length = 0;
    const client = createReduxPhenylClient<any>(store);
    expect(client).toBeInstanceOf(ReduxPhenylClient);
    expect(client.storeKey).toBe("phenyl");
    // Middleware before the phenyl middleware sees the probe once.
    expect(before.actions.map((a) => a.type)).toEqual([CONNECT_ACTION_TYPE]);
    expect(after.actions).toEqual([]);
    expect(reducerSeen).toEqual([]);
  });

  it("throws without a phenyl middleware of the storeKey", async () => {
    const { server } = await createSyncServer();
    const plain = createStore(combineReducers({ counter: counterReducer }));
    expect(() => createReduxPhenylClient<any>(plain)).toThrow(
      /no phenyl middleware with the storeKey "phenyl"/
    );
    const { store } = createReduxStore(server, { storeKey: "sync" });
    expect(() => createReduxPhenylClient<any>(store)).toThrow(
      /storeKey "phenyl"/
    );
    const client = createReduxPhenylClient<any>(store, { storeKey: "sync" });
    expect(client.getState()).toBe(store.getState().sync);
  });

  it("phenylRedux.connect(store) uses the storeKey of createRedux", async () => {
    const { server } = await createSyncServer();
    const { store, phenylRedux } = createReduxStore(server, {
      storeKey: "sync",
    });
    const client = phenylRedux.connect(store);
    expect(client.storeKey).toBe("sync");
    await client.useEntities([ENTITY]);
    expect(store.getState().sync.entities).toEqual({ [ENTITY]: {} });
  });
});

describe("createReduxPhenylClient: connecting through other middleware", () => {
  function storeWith(before: Middleware, transport: any) {
    const phenylRedux = createRedux<any>({ client: transport });
    const reducerSeen: AnyAction[] = [];
    const store = createStore(
      combineReducers({
        phenyl: (state: any, action: AnyAction) => {
          reducerSeen.push(action);
          return phenylRedux.reducer(state, action as any);
        },
      }),
      applyMiddleware(before, phenylRedux.middleware)
    );
    reducerSeen.length = 0;
    return { store, reducerSeen };
  }

  it("connects when a middleware before phenyl drops the value next returned", async () => {
    const base = await createSyncServer();
    const dropper: Middleware = () => (next) => (action) => {
      next(action);
    };
    const { store } = storeWith(dropper, base.server);
    const client = createReduxPhenylClient<any>(store);
    await client.useEntities([ENTITY]);
    await client
      .entity(ENTITY, base.id)
      .follow(base.inserted.entity, base.inserted.versionId);
    expect(client.entity(ENTITY, base.id).get()).toEqual(base.inserted.entity);
  });

  it("connects when an async middleware before phenyl calls next synchronously", async () => {
    const base = await createSyncServer();
    const asyncPassThrough: Middleware = () => (next) => async (action) =>
      next(action);
    const { store } = storeWith(asyncPassThrough, base.server);
    const client = createReduxPhenylClient<any>(store);
    await client.useEntities([ENTITY]);
    expect(client.getState().entities).toEqual({ [ENTITY]: {} });
  });

  it("names the cause when a middleware before phenyl defers next; the late probe is swallowed", async () => {
    const base = await createSyncServer();
    const deferring: Middleware = () => (next) => async (action) => {
      await Promise.resolve();
      return next(action);
    };
    const { store, reducerSeen } = storeWith(deferring, base.server);
    expect(() => createReduxPhenylClient<any>(store)).toThrow(
      /did not pass phenyl\/@@connect through synchronously/
    );
    await flush();
    // The probe reached the phenyl middleware late: not passed on.
    expect(reducerSeen).toEqual([]);
  });

  it("names deferral in the error when a middleware before phenyl defers next and returns nothing", async () => {
    const base = await createSyncServer();
    const deferring: Middleware = () => (next) => (action) => {
      setTimeout(() => next(action), 0);
    };
    const { store } = storeWith(deferring, base.server);
    expect(() => createReduxPhenylClient<any>(store)).toThrow(
      /no phenyl middleware with the storeKey "phenyl".*setTimeout\(next\)/
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it("recognizes the connection of another copy of @phenylene/redux (no instanceof)", async () => {
    const base = await createSyncServer();
    vi.resetModules();
    const copy = (await import("../../src/index.js")) as {
      createRedux: typeof createRedux;
    };
    expect(copy.createRedux).not.toBe(createRedux);
    const phenylRedux = copy.createRedux<any>({ client: base.server });
    const store = createStore(
      combineReducers({ phenyl: phenylRedux.reducer as any }),
      applyMiddleware(phenylRedux.middleware)
    );
    const client = createReduxPhenylClient<any>(store);
    await client.useEntities([ENTITY]);
    await client
      .entity(ENTITY, base.id)
      .follow(base.inserted.entity, base.inserted.versionId);
    await client.entity(ENTITY, base.id).commit(A);
    const p = client.pushWithOutcome({ entityName: ENTITY, id: base.id });
    expect((await p).status).toBe("confirmed");
  });

  it("recognizes a branded connection returned by a middleware without the registry", async () => {
    const outcome = { status: "nothing" as const, tag: "t" };
    const answering: Middleware = () => (next) => (action) =>
      action.type === CONNECT_ACTION_TYPE
        ? {
            [Symbol.for("phenyl.reduxConnection")]: true,
            storeKey: "phenyl",
            trackOutcome: () => {},
            takeOutcome: () => outcome,
          }
        : next(action);
    const phenylRedux = createRedux<any>({ client: {} as any });
    const store = createStore(
      combineReducers({ phenyl: phenylRedux.reducer as any }),
      applyMiddleware(answering)
    );
    expect(() => createReduxPhenylClient<any>(store)).not.toThrow();
  });

  /**
   * A middleware before phenyl that forwards the actions of store A into
   * store B (with a phenyl middleware of the same storeKey) before passing
   * them on: B's middleware answers A's probe first.
   */
  function forwardingStores(
    transportA: any,
    transportB: any,
    forward: "returnNext" | "dropNext"
  ) {
    const phenylB = createRedux<any>({ client: transportB });
    const storeB = createStore(
      combineReducers({ phenyl: phenylB.reducer as any }),
      applyMiddleware(phenylB.middleware)
    );
    const forwarder: Middleware = () => (next) => (action) => {
      if (action.type === CONNECT_ACTION_TYPE) storeB.dispatch(action);
      const result = next(action);
      return forward === "returnNext" ? result : undefined;
    };
    const phenylA = createRedux<any>({ client: transportA });
    const storeA = createStore(
      combineReducers({ phenyl: phenylA.reducer as any }),
      applyMiddleware(forwarder, phenylA.middleware)
    );
    return { storeA, storeB };
  }

  it("uses the connection its own store returned when a middleware forwards the probe to another store first", async () => {
    const a = await createSyncServer();
    const b = await createSyncServer();
    const { storeA } = forwardingStores(a.server, b.server, "returnNext");
    const client = createReduxPhenylClient<any>(storeA);
    await client.useEntities([ENTITY]);
    const counter = client.entity(ENTITY, a.id);
    await counter.follow(a.inserted.entity, a.inserted.versionId);
    await counter.commit(A);
    const outcome = await client.pushWithOutcome({
      entityName: ENTITY,
      id: a.id,
    });
    // With B's connection, the outcome was tracked on B's engine: "nothing".
    expect(outcome.status).toBe("confirmed");
  });

  it("throws an ambiguous-connection error when two middleware register for one probe and none is returned", async () => {
    const a = await createSyncServer();
    const b = await createSyncServer();
    const { storeA } = forwardingStores(a.server, b.server, "dropNext");
    expect(() => createReduxPhenylClient<any>(storeA)).toThrow(
      /ambiguous connection/
    );
  });

  it("degrades to the return value when the registry slot on globalThis is not writable", async () => {
    const key = Symbol.for("phenyl.reduxConnectRegistry");
    const holder = globalThis as any;
    const saved = Object.getOwnPropertyDescriptor(holder, key);
    Object.defineProperty(holder, key, {
      value: undefined,
      writable: false,
      configurable: true,
    });
    try {
      const base = await createSyncServer();
      const { store } = createReduxStore(base.server);
      const client = createReduxPhenylClient<any>(store);
      await client.useEntities([ENTITY]);
      expect(client.getState().entities).toEqual({ [ENTITY]: {} });

      // Without the registry, a dropped return value is the usual error.
      const dropper: Middleware = () => (next) => (action) => {
        next(action);
      };
      const { store: dropping } = storeWith(dropper, base.server);
      expect(() => createReduxPhenylClient<any>(dropping)).toThrow(
        /no phenyl middleware with the storeKey "phenyl"/
      );
    } finally {
      if (saved) Object.defineProperty(holder, key, saved);
      else delete holder[key];
    }
  });

  it("throws at connect when the phenyl reducer is not mounted at the storeKey", async () => {
    const { server } = await createSyncServer();
    const phenylRedux = createRedux<any>({ client: server });
    const store = createStore(
      combineReducers({ elsewhere: phenylRedux.reducer as any }),
      applyMiddleware(phenylRedux.middleware)
    );
    expect(() => createReduxPhenylClient<any>(store)).toThrow(
      /no phenyl state at the key "phenyl"/
    );
  });

  it('storeKey "" means "phenyl", as for the middleware', async () => {
    const { server } = await createSyncServer();
    const phenylRedux = createRedux<any>({ client: server, storeKey: "" });
    const store = createStore(
      combineReducers({ phenyl: phenylRedux.reducer as any }),
      applyMiddleware(phenylRedux.middleware)
    );
    const client = phenylRedux.connect(store);
    expect(client.storeKey).toBe("phenyl");
    expect(createReduxPhenylClient<any>(store, { storeKey: "" }).storeKey).toBe(
      "phenyl"
    );
    await client.useEntities([ENTITY]);
    expect((store.getState() as any).phenyl.entities).toEqual({ [ENTITY]: {} });
  });
});

describe("createReduxPhenylClient: Redux Toolkit", () => {
  it("connect and operations raise no serializable / immutable check warnings of configureStore", async () => {
    const base = await createSyncServer();
    const phenylRedux = createRedux<any>({ client: base.server });
    const store = configureStore({
      reducer: { phenyl: phenylRedux.reducer as any },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(phenylRedux.middleware),
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = createReduxPhenylClient<any>(store);
      await client.useEntities([ENTITY]);
      const counter = client.entity(ENTITY, base.id);
      await counter.follow(base.inserted.entity, base.inserted.versionId);
      await counter.commit(A);
      expect(
        (await client.pushWithOutcome({ entityName: ENTITY, id: base.id }))
          .status
      ).toBe("confirmed");
      await counter.pull();
      expect((counter.get() as any).n).toBe(1);
      expect(errors).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();

      // Positive control: the check is active in this store.
      store.dispatch({ type: "test/fn", payload: () => {} });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });
});

describe("createReduxPhenylClient: reading and subscribing", () => {
  it("getState is the phenyl slice, with the same reference across unrelated actions", async () => {
    const env = await createEnv();
    const state = env.client.getState();
    expect(state).toBe(env.store.getState().phenyl);
    env.store.dispatch({ type: "counter/inc" });
    expect(env.store.getState().counter).toBe(1);
    expect(env.client.getState()).toBe(state);
    expect(env.client.store.getState()).toBe(state);
  });

  it("subscribe is not called for actions that leave the phenyl slice as it is", async () => {
    const env = await createEnv();
    const listener = vi.fn();
    const unsubscribe = env.client.subscribe(listener);
    env.store.dispatch({ type: "counter/inc" });
    env.store.dispatch({ type: "counter/inc" });
    expect(listener).not.toHaveBeenCalled();

    await env.counter.commit(A);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await env.counter.commit(A);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("each subscription compares with the state it last saw", async () => {
    const env = await createEnv();
    const first = vi.fn();
    env.client.subscribe(first);
    await env.counter.commit(A);
    const second = vi.fn();
    env.client.subscribe(second);
    env.store.dispatch({ type: "counter/inc" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    await env.counter.commit(A);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("entity() returns the same handle; its subscribe fires only when that entity's info changes", async () => {
    const env = await createEnv();
    expect(env.client.entity(ENTITY, env.id)).toBe(env.counter);
    const info = env.counter.info();
    expect(env.counter.get()).toEqual(env.inserted.entity);
    const listener = vi.fn();
    env.counter.subscribe(listener);
    env.store.dispatch({ type: "counter/inc" });
    await env.client.setSession({
      session: { id: "s1", entityName: "user", userId: "u1", expiredAt: "" },
    } as any);
    expect(listener).not.toHaveBeenCalled();
    expect(env.counter.info()).toBe(info);
    await env.counter.commit(A);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(env.counter.get()!.n).toBe(1);
  });
});

/** The actions as dispatched, with their random tags replaced. */
function normalize(actions: AnyAction[]) {
  const tags = new Map<string, string>();
  const tagOf = (tag: string) => {
    if (!tags.has(tag)) tags.set(tag, `tag${tags.size}`);
    return tags.get(tag);
  };
  return actions.map((a) => {
    const json = JSON.parse(JSON.stringify(a));
    if (typeof json.tag === "string") json.tag = tagOf(json.tag);
    return json;
  });
}

describe("createReduxPhenylClient: dispatched actions", () => {
  it("dispatches the same actions as dispatching ActionCreator's actions directly", async () => {
    const run = async (viaClient: boolean) => {
      const base = await createSyncServer();
      const { store, before, after } = createReduxStore(base.server);
      const actions = new ActionCreator<any>();
      const client = createReduxPhenylClient<any>(store);
      before.actions.length = 0;
      const { entity, versionId } = base.inserted;
      if (viaClient) {
        const counter = client.entity(ENTITY, base.id);
        await client.useEntities([ENTITY]);
        await counter.follow(entity, versionId);
        await counter.commit(A);
        await counter.push();
        await counter.pull();
        await client.commitAndPush({
          entityName: ENTITY,
          id: base.id,
          operation: A,
        });
        await client.pushWithOutcome({ entityName: ENTITY, id: base.id });
      } else {
        await store.dispatch(actions.useEntities([ENTITY]));
        await store.dispatch(actions.follow(ENTITY, entity, versionId));
        await store.dispatch(
          actions.commit({ entityName: ENTITY, id: base.id, operation: A })
        );
        await store.dispatch(actions.push({ entityName: ENTITY, id: base.id }));
        await store.dispatch(actions.pull({ entityName: ENTITY, id: base.id }));
        await store.dispatch(
          actions.commitAndPush({
            entityName: ENTITY,
            id: base.id,
            operation: A,
          })
        );
        await store.dispatch(actions.push({ entityName: ENTITY, id: base.id }));
      }
      return {
        before: normalize(before.actions),
        after: normalize(after.actions).map((a) =>
          // The versionIds / ids of the server differ between the two runs.
          a.type === "phenyl/assign"
            ? { type: a.type, n: a.payload.length }
            : { ...a, payload: { ...a.payload, id: "id" } }
        ),
        state: (await base.serverEntity()).n,
      };
    };
    const viaClient = await run(true);
    const direct = await run(false);
    expect(viaClient.before.map((a) => a.type)).toEqual([
      "phenyl/useEntities",
      "phenyl/follow",
      "phenyl/commit",
      "phenyl/push",
      "phenyl/pull",
      "phenyl/commitAndPush",
      "phenyl/push",
    ]);
    expect(viaClient.before[3]).toMatchObject({
      payload: { entityName: ENTITY, until: -1 },
    });
    // The server-generated id / versionId / entity differ between the runs.
    const withoutServerValues = (actions: AnyAction[]) =>
      actions.map((a) => ({
        ...a,
        payload: { ...a.payload, id: "id", entity: "entity", versionId: "v" },
      }));
    expect(withoutServerValues(viaClient.before)).toEqual(
      withoutServerValues(direct.before)
    );
    expect(viaClient.after).toEqual(direct.after);
    expect(viaClient.state).toBe(2);
    expect(direct.state).toBe(2);
  });
});

describe("createReduxPhenylClient: setSession", () => {
  it("passes the user's versionId on in the dispatched action (as PhenylClient.setSession)", async () => {
    const env = await createEnv();
    const session = {
      id: "s1",
      entityName: ENTITY,
      userId: env.id,
      expiredAt: "2100-01-01T00:00:00.000Z",
    };
    await env.client.setSession({
      session,
      user: env.inserted.entity,
      versionId: env.inserted.versionId,
    } as any);
    expect(env.before.actions.map((a) => a.payload)).toEqual([
      {
        session,
        user: env.inserted.entity,
        versionId: env.inserted.versionId,
      },
    ]);
  });

  it("without a versionId, the action has no versionId key (as before)", async () => {
    const env = await createEnv();
    const session = {
      id: "s1",
      entityName: ENTITY,
      userId: env.id,
      expiredAt: "2100-01-01T00:00:00.000Z",
    };
    await env.client.setSession({ session } as any);
    expect(env.before.actions[0].payload).toStrictEqual({
      session,
      user: undefined,
    });
  });
});

describe("createReduxPhenylClient: outcomes", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("confirmed: the tag is that of the dispatched phenyl/push", async () => {
    const env = await createEnv(TIMEOUT);
    await env.counter.commit(A);
    env.before.actions.length = 0;
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    await env.take("push").deliver();
    const outcome = await p;
    const [push] = env.before.actions;
    expect(push.type).toBe("phenyl/push");
    expect(outcome).toEqual({ status: "confirmed", tag: push.tag });
    expect((await env.serverEntity()).n).toBe(1);
    expect(env.counter.info()!.commits).toEqual([]);
  });

  it("failed: a server error is recorded in state.error with the action's tag", async () => {
    const env = await createEnv(TIMEOUT);
    await env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    env.take("push").fail(createServerError("Rejected", "BadRequest"));
    const outcome = await p;
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toMatchObject({ type: "BadRequest" });
    expect(env.client.getState().error).toMatchObject({
      actionTag: outcome.tag,
    });
    expect(env.counter.info()!.commits).toEqual([A]);
  });

  it("failed: a network failure (commitAndPushWithOutcome)", async () => {
    const env = await createEnv(TIMEOUT);
    const p = env.client.commitAndPushWithOutcome({
      entityName: ENTITY,
      id: env.id,
      operation: A,
    });
    env.take("push").fail(networkFailed());
    expect(await p).toMatchObject({
      status: "failed",
      error: { type: "NetworkFailed" },
    });
  });

  it("unknown (timeout), then resolveUnknown('retry') dispatches phenyl/resolveUnknown and unblocks the push", async () => {
    const env = await createEnv(TIMEOUT);
    await env.counter.commit(A);
    const p = env.client.pushWithOutcome({ entityName: ENTITY, id: env.id });
    env.take("push");
    vi.advanceTimersByTime(TIMEOUT);
    await flush();
    const outcome = await p;
    expect(outcome.status).toBe("unknown");
    expect(isPushResultUnknownError(outcome.error)).toBe(true);

    // Refused while unknown: nothing is sent.
    const refused = await env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    expect(refused.status).toBe("unknown");
    expect(env.sent("push")).toBe(1);

    env.before.actions.length = 0;
    await env.client.resolveUnknown(
      { entityName: ENTITY, id: env.id },
      "retry"
    );
    expect(env.before.actions).toEqual([
      {
        type: "phenyl/resolveUnknown",
        payload: { entityName: ENTITY, id: env.id, mode: "retry" },
      },
    ]);
    const retried = env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    await env.take("push").deliver();
    expect((await retried).status).toBe("confirmed");
    expect(env.sent("push")).toBe(2);
  });

  it("nothing: no commit to push (the action is forwarded to the reducers)", async () => {
    const env = await createEnv(TIMEOUT);
    const outcome = await env.client.pushWithOutcome({
      entityName: ENTITY,
      id: env.id,
    });
    expect(outcome).toEqual({
      status: "nothing",
      tag: env.before.actions[0].tag,
    });
    expect(env.sent("push")).toBe(0);
  });

  it("deleteWithOutcome: confirmed", async () => {
    const env = await createEnv(TIMEOUT);
    const p = env.client.deleteWithOutcome({ entityName: ENTITY, id: env.id });
    await env.take("delete").deliver();
    expect((await p).status).toBe("confirmed");
    expect(env.counter.info()).toBeUndefined();
  });

  it("rejects when the dispatch throws (an earlier middleware), and stops tracking the tag", async () => {
    const base = await createSyncServer();
    const phenylRedux = createRedux<any>({ client: base.server });
    let throwOn: string | undefined;
    const thrower: Middleware = () => (next) => (action) => {
      if (action.type === throwOn) throw new Error("refused");
      return next(action);
    };
    const store = createStore(
      combineReducers({ phenyl: phenylRedux.reducer as any }),
      applyMiddleware(thrower, phenylRedux.middleware)
    );
    const client = createReduxPhenylClient<any>(store);
    const tracked = vi.spyOn(PhenylReduxConnection.prototype, "trackOutcome");
    const taken = vi.spyOn(PhenylReduxConnection.prototype, "takeOutcome");
    try {
      throwOn = "phenyl/push";
      await expect(
        client.pushWithOutcome({ entityName: ENTITY, id: base.id })
      ).rejects.toThrow("refused");
      await expect(
        client.push({ entityName: ENTITY, id: base.id })
      ).rejects.toThrow("refused");
      // The tag tracked for the rejected operation was taken (not tracked
      // any longer).
      expect(tracked).toHaveBeenCalledTimes(1);
      expect(taken.mock.calls).toEqual(tracked.mock.calls);
    } finally {
      tracked.mockRestore();
      taken.mockRestore();
    }
  });
});

describe("createReduxPhenylClient: against the in-memory server", () => {
  it("follow -> commit -> push -> pull; the Redux state holds the result", async () => {
    const base = await createSyncServer();
    const { store } = createReduxStore(base.server);
    const client = createReduxPhenylClient<any>(store);
    const other = createReduxPhenylClient<any>(
      createReduxStore(base.server).store
    );
    for (const c of [client, other]) {
      await c.useEntities([ENTITY]);
      await c
        .entity(ENTITY, base.id)
        .follow(base.inserted.entity, base.inserted.versionId);
    }
    const counter = client.entity(ENTITY, base.id);
    await counter.commit(A);
    expect(store.getState().phenyl.entities[ENTITY][base.id].commits).toEqual([
      A,
    ]);
    expect(
      (await client.pushWithOutcome({ entityName: ENTITY, id: base.id })).status
    ).toBe("confirmed");
    expect((await base.serverEntity()).n).toBe(1);

    await other.entity(ENTITY, base.id).pull();
    expect(other.entity(ENTITY, base.id).get()!.n).toBe(1);
    await other.entity(ENTITY, base.id).commit({ $inc: { n: 5 } });
    await other.entity(ENTITY, base.id).push();
    await counter.pull();
    expect(counter.get()!.n).toBe(6);
    expect(store.getState().phenyl.entities[ENTITY][base.id].versionId).toBe(
      await base.serverVersionId()
    );
  });
});
