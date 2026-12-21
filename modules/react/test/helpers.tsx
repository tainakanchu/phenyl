/**
 * Shared test helpers. The suite runs once per front-end (the client the
 * hooks are given), chosen by the environment variable
 * `PHENYL_REACT_FRONT_END` (set by vitest.redux.config.mts):
 *
 * - "client" (default): `createClient` of `@phenylene/sync-client`;
 * - "redux": `createReduxPhenylClient` of `@phenylene/redux` over a Redux store
 *   with the phenyl middleware (and an unrelated reducer), ADR-0011.
 *
 * Tests create their clients with `createFrontEndClient` (or
 * `createTestClient`), typed as the public API both share (`TestClient`).
 */
import type { ReactNode } from "react";
import { applyMiddleware, combineReducers, createStore } from "redux";
import type { AnyAction, Store } from "redux";
import { createClient, createLocalStore } from "@phenylene/sync-client";
import type {
  ClientOptions,
  PhenylClient,
  SyncTransport,
} from "@phenylene/sync-client";
import { createRedux, createReduxPhenylClient } from "@phenylene/redux";
import type { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import { createPhenylHooks } from "../src";

export type FrontEnd = "client" | "redux";

export const FRONT_END: FrontEnd =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env.PHENYL_REACT_FRONT_END === "redux"
    ? "redux"
    : "client";

/**
 * The public API of `PhenylClient` (without its private members), which
 * `ReduxPhenylClient` of `@phenylene/redux` also has (type test in
 * type-test/hooks.tsx).
 */
export type TestClient<TM extends GeneralTypeMap> = Pick<
  PhenylClient<TM>,
  keyof PhenylClient<TM>
>;

/** An action of a reducer that is not phenyl's (see `createFrontEndClient`). */
export const UNRELATED_ACTION = { type: "test/unrelated" } as const;

function unrelatedReducer(state = 0, action: AnyAction) {
  return action.type === UNRELATED_ACTION.type ? state + 1 : state;
}

/** The Redux store of the last client created on the "redux" front-end. */
export let lastReduxStore: Store<any> | undefined;

/**
 * A client of the current front-end. On "redux", the store has the phenyl
 * reducer under "phenyl" and an unrelated reducer under "unrelated", and
 * `options.store` / `options.createTag` are not supported.
 */
export function createFrontEndClient<TM extends GeneralTypeMap>(
  options: ClientOptions<TM>,
  /**
   * The LocalState to start from (e.g. restored after a restart): the
   * store's initial state on "client", the preloaded state on "redux".
   */
  initialState?: LocalStateOf<TM>
): TestClient<TM> {
  if (FRONT_END === "client") {
    return createClient<TM>(
      initialState === undefined
        ? options
        : { ...options, store: createLocalStore<TM>(initialState) }
    );
  }
  if (options.store || options.createTag) {
    throw new Error(
      "store / createTag are not supported on the redux front-end"
    );
  }
  const phenylRedux = createRedux<TM>({
    client: options.transport as any,
    createOperationId: options.createOperationId,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  const store: Store<any> = createStore(
    combineReducers({
      phenyl: phenylRedux.reducer as any,
      unrelated: unrelatedReducer,
    }),
    (initialState === undefined ? undefined : { phenyl: initialState }) as any,
    applyMiddleware(phenylRedux.middleware)
  );
  lastReduxStore = store;
  return createReduxPhenylClient<TM>(store);
}

export type User = { id: string; name: string };
export type Memo = { id: string; body: string };

export interface TestTypeMap extends GeneralTypeMap {
  entities: {
    user: { type: User };
    memo: { type: Memo };
  };
  customQueries: {};
  customCommands: {};
  auths: {};
}

export const hooks = createPhenylHooks<TestTypeMap, TestClient<TestTypeMap>>();

type Deferred = {
  method: string;
  command: any;
  resolve(value: any): void;
  reject(error: any): void;
};

/**
 * A transport whose push accepts the pushed operations. With `manual`,
 * every push / pull waits until the test settles it (`pending`).
 */
export function createTransport(options: { manual?: boolean } = {}) {
  const pending: Deferred[] = [];
  let version = 1;
  const accept = (command: any) => {
    version++;
    return {
      n: 1,
      hasEntity: 0,
      operations: command.operations,
      versionId: `v${version}`,
    };
  };
  const call = (method: string, command: any, answer: () => any) => {
    if (!options.manual) return Promise.resolve().then(answer);
    return new Promise((resolve, reject) => {
      pending.push({ method, command, resolve, reject });
    });
  };
  const transport = {
    push: (command: any) => call("push", command, () => accept(command)),
    pull: (query: any) => call("pull", query, () => ({ pulled: 0 })),
    login: async () => {
      throw new Error("not used");
    },
    logout: async () => {},
    delete: async () => ({ n: 1 }),
  } as unknown as SyncTransport<TestTypeMap>;
  return { transport, pending, accept };
}

export async function createTestClient(options: { manual?: boolean } = {}) {
  const t = createTransport(options);
  const client = createFrontEndClient<TestTypeMap>({ transport: t.transport });
  await client.useEntities(["user", "memo"]);
  return { client, ...t };
}

export const alice: User = { id: "u1", name: "Alice" };
export const bob: User = { id: "u2", name: "Bob" };
export const memo: Memo = { id: "m1", body: "" };

export function wrapper(client: TestClient<TestTypeMap>) {
  return function Wrapper({ children }: { children?: ReactNode }) {
    return (
      <hooks.PhenylProvider client={client}>{children}</hooks.PhenylProvider>
    );
  };
}

/**
 * Render options with `<StrictMode>` at the root. (A `<StrictMode>` nested
 * in the wrapper double-renders but, in React 19, does not double-invoke
 * effects; the root option does both.)
 */
export function strict(client: TestClient<TestTypeMap>) {
  return { wrapper: wrapper(client), reactStrictMode: true };
}

/** Counts renders per name (StrictMode double renders are counted too). */
export function createRenderCounter() {
  const counts: Record<string, number> = {};
  return {
    counts,
    hit(name: string) {
      counts[name] = (counts[name] ?? 0) + 1;
    },
  };
}
