/**
 * The hooks over the Redux-backed client (`createReduxPhenylClient` of
 * `@phenylene/redux`, ADR-0011) with the Redux store as the only state: what
 * the rest of the suite (run again by vitest.redux.config.mts) cannot show.
 * These tests build their own Redux stores; they run in the Redux run only.
 */
import { describe, expect, it } from "vitest";
import { useSyncExternalStore } from "react";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { applyMiddleware, combineReducers, createStore } from "redux";
import type { AnyAction, Middleware, Store } from "redux";
import {
  ActionCreator,
  createRedux,
  ReduxPhenylClient,
} from "@phenylene/redux";
import type { GeneralTypeMap } from "@phenylene/interfaces";
import { createSyncServer, ENTITY, flush } from "../../client/test/sync-env";
import type { Counter } from "../../client/test/sync-env";
import { createPhenylHooks } from "../src";
import {
  createRenderCounter,
  createTestClient,
  FRONT_END,
  lastReduxStore,
  UNRELATED_ACTION,
} from "./helpers";

interface CounterTypeMap extends GeneralTypeMap {
  entities: { counter: { type: Counter } };
  customQueries: {};
  customCommands: {};
  auths: {};
}

const hooks = createPhenylHooks<
  CounterTypeMap,
  ReduxPhenylClient<CounterTypeMap>
>();

function createReduxApp(transport: any) {
  const phenylRedux = createRedux<CounterTypeMap>({ client: transport });
  const dispatched: AnyAction[] = [];
  const recorder: Middleware = () => (next) => (action) => {
    dispatched.push(action);
    return next(action);
  };
  const store: Store<any> = createStore(
    combineReducers({
      phenyl: phenylRedux.reducer as any,
      todos: (state: string[] = [], action: AnyAction) =>
        action.type === "todos/add" ? [...state, action.text] : state,
    }),
    applyMiddleware(recorder, phenylRedux.middleware)
  );
  const client = phenylRedux.connect(store);
  return { store, client, dispatched, actions: phenylRedux.actions };
}

describe.skipIf(FRONT_END !== "redux")("hooks over a Redux store", () => {
  it("the suite's clients are Redux-backed in this run", async () => {
    const { client } = await createTestClient();
    expect(client).toBeInstanceOf(ReduxPhenylClient);
    expect(client.getState()).toBe(lastReduxStore!.getState().phenyl);
    // The unrelated reducer of the test store leaves the phenyl slice as is.
    const state = client.getState();
    lastReduxStore!.dispatch(UNRELATED_ACTION);
    expect(client.getState()).toBe(state);
  });

  // useSyncExternalStore does not re-render when the snapshot is the same,
  // so this test holds whether or not `client.subscribe` filters by the
  // slice reference: it shows that the slice (and the entity info) keep
  // their references. The filter itself is tested in
  // modules/redux/test/spec/redux-client.test.ts.
  it("actions of other reducers do not re-render subscribed components (the phenyl slice keeps its reference)", async () => {
    const env = await createSyncServer();
    const { store, client } = createReduxApp(env.server);
    await client.useEntities([ENTITY]);
    await client
      .entity(ENTITY, env.id)
      .follow(env.inserted.entity, env.inserted.versionId);
    const counter = createRenderCounter();
    function View() {
      counter.hit("entity");
      const entity = hooks.useEntity("counter", env.id);
      return <span data-testid="n">{entity.data?.n}</span>;
    }
    function Status() {
      counter.hit("status");
      hooks.useSyncStatus("counter", env.id);
      hooks.useSelector((s) => s.network.isOnline);
      hooks.useEntities("counter");
      return null;
    }
    render(
      <hooks.PhenylProvider client={client}>
        <View />
        <Status />
      </hooks.PhenylProvider>
    );
    expect(counter.counts).toEqual({ entity: 1, status: 1 });
    act(() => {
      store.dispatch({ type: "todos/add", text: "a" });
      store.dispatch({ type: "todos/add", text: "b" });
    });
    expect(store.getState().todos).toEqual(["a", "b"]);
    expect(counter.counts).toEqual({ entity: 1, status: 1 });

    await act(() => client.entity(ENTITY, env.id).commit({ $inc: { n: 1 } }));
    expect(screen.getByTestId("n").textContent).toBe("1");
    expect(counter.counts.entity).toBe(2);
  });

  it("a component reading the Redux store directly and useEntity see the same state", async () => {
    const env = await createSyncServer();
    const { store, client, actions } = createReduxApp(env.server);
    await client.useEntities([ENTITY]);
    function Legacy() {
      // What `connect` / react-redux's `useSelector` read.
      const n = useSyncExternalStore(
        store.subscribe,
        () => store.getState().phenyl.entities.counter[env.id]?.head?.n
      );
      return <span data-testid="legacy">{String(n)}</span>;
    }
    function Hooked() {
      const entity = hooks.useEntity("counter", env.id);
      return <span data-testid="hooked">{String(entity.data?.n)}</span>;
    }
    render(
      <hooks.PhenylProvider client={client}>
        <Legacy />
        <Hooked />
      </hooks.PhenylProvider>
    );
    // The legacy way (dispatching actions) changes what the hooks show...
    await act(async () => {
      await store.dispatch(
        actions.follow(ENTITY, env.inserted.entity, env.inserted.versionId)
      );
      await store.dispatch(
        actions.commit({
          entityName: ENTITY,
          id: env.id,
          operation: { $inc: { n: 2 } },
        })
      );
    });
    expect(screen.getByTestId("legacy").textContent).toBe("2");
    expect(screen.getByTestId("hooked").textContent).toBe("2");
    // ... and the hooks' operations change what the legacy component shows.
    await act(() => client.entity(ENTITY, env.id).commit({ $inc: { n: 3 } }));
    expect(screen.getByTestId("legacy").textContent).toBe("5");
    expect(screen.getByTestId("hooked").textContent).toBe("5");
  });

  it("usePush dispatches phenyl/push (as dispatching the action does) and reports its outcome", async () => {
    const env = await createSyncServer();
    const { store, client, dispatched } = createReduxApp(env.server);
    await client.useEntities([ENTITY]);
    await client
      .entity(ENTITY, env.id)
      .follow(env.inserted.entity, env.inserted.versionId);
    const { result } = renderHook(
      () => ({
        entity: hooks.useEntity("counter", env.id),
        push: hooks.usePush("counter", env.id),
      }),
      {
        wrapper: ({ children }) => (
          <hooks.PhenylProvider client={client}>
            {children}
          </hooks.PhenylProvider>
        ),
      }
    );
    dispatched.length = 0;
    await act(() => result.current.entity.commit({ $inc: { n: 1 } }));
    await act(async () => {
      await result.current.push[0]();
    });
    const expected = new ActionCreator<CounterTypeMap>();
    const strip = (action: AnyAction) => {
      const copy = { ...action };
      delete copy.tag;
      return copy;
    };
    expect(dispatched.map(strip)).toEqual([
      strip(
        expected.commit({
          entityName: ENTITY,
          id: env.id,
          operation: { $inc: { n: 1 } },
        })
      ),
      strip(expected.push({ entityName: ENTITY, id: env.id })),
    ]);
    expect(result.current.push[1].status).toBe("confirmed");
    expect(result.current.push[1].outcome!.tag).toBe(dispatched[1].tag);
    expect((await env.serverEntity()).n).toBe(1);
    expect(store.getState().phenyl.entities.counter[env.id].commits).toEqual(
      []
    );
  });

  it("fetch + follow -> commit -> push -> pull against the in-memory server, under StrictMode", async () => {
    const env = await createSyncServer();
    const { store, client } = createReduxApp(env.server);
    await client.useEntities([ENTITY]);
    function CounterView({ id }: { id: string }) {
      hooks.useQuery(
        async (c) => {
          const { entity, versionId } = await env.server.get({
            entityName: ENTITY,
            id,
          });
          await c.entity("counter", id).follow(entity, versionId);
        },
        [id]
      );
      const entity = hooks.useEntity("counter", id);
      const [push, pushState] = hooks.usePush("counter", id);
      const [pull] = hooks.useCommand(() => entity.pull());
      if (!entity.data) return <p>loading</p>;
      return (
        <div>
          <span data-testid="n">{entity.data.n}</span>
          <span data-testid="push">{pushState.status}</span>
          <button onClick={() => entity.commit({ $inc: { n: 1 } })}>inc</button>
          <button onClick={() => push()}>push</button>
          <button onClick={() => pull()}>pull</button>
        </div>
      );
    }
    render(
      <hooks.PhenylProvider client={client}>
        <CounterView id={env.id} />
      </hooks.PhenylProvider>,
      { reactStrictMode: true }
    );
    await act(() => flush());
    expect(screen.getByTestId("n").textContent).toBe("0");
    act(() => {
      fireEvent.click(screen.getByText("inc"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("push"));
      await flush();
    });
    expect(screen.getByTestId("push").textContent).toBe("confirmed");
    expect((await env.serverEntity()).n).toBe(1);
    await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 10 } },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("pull"));
      await flush();
    });
    expect(screen.getByTestId("n").textContent).toBe("11");
    expect(store.getState().phenyl.entities.counter[env.id].versionId).toBe(
      await env.serverVersionId()
    );
  });
});
