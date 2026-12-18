/**
 * Helpers for sync-reliability tests.
 *
 * The server and the controllable transport come from
 * `../../client/test/sync-env` (see there). This module adds the two
 * front-ends a scenario can run through:
 *
 * - "redux": `createRedux` (the middleware adapter over `SyncEngine`) in a
 *   Redux store;
 * - "client": `createClient` + `createLocalStore` of `@phenyl/client` (the
 *   same `SyncEngine`, without Redux);
 * - "reduxClient": `createReduxPhenylClient` over a Redux store with the
 *   phenyl middleware (ADR-0011): operations go through the client facade,
 *   which dispatches its own actions to the Redux store.
 *
 * `createSyncEnv()` builds the env of the current front-end; all expose the
 * same shape (`store.dispatch` of the client front-ends routes the phenyl
 * actions to the client's methods, passing the action's tag).
 *
 * `it` (exported here) runs a scenario once per front-end and then asserts
 * that each left the same final LocalState, server state and request
 * sequence as the Redux front-end (modulo ids / versionIds / tags, see
 * `normalizeForComparison`).
 * `itReduxOnly` runs it through Redux only (scenarios that depend on Redux
 * specifics: actions the client does not have, the identity of the
 * dispatched action). Assertions on what an operation resolves with go
 * through `expectAssignResult` / `expectResolvedResult`, which check the
 * Redux action on the Redux leg and `undefined` on the client legs.
 */
import { it as vitestIt, expect } from "vitest";
import {
  createStore,
  combineReducers,
  applyMiddleware,
  Middleware,
} from "redux";
import { createClient } from "@phenyl/client";
import {
  captureOutcome,
  createSyncServer,
  normalizeForComparison,
  SyncEnvOptions,
  SyncOutcome,
  Counter,
  ENTITY,
} from "../../client/test/sync-env";
import {
  createRedux,
  createReduxPhenylClient,
  LocalStateFinder,
  ActionCreator,
} from "../src";

export {
  PendingCall,
  createControllableClient,
  networkFailed,
  flush,
  ENTITY,
} from "../../client/test/sync-env";
export type { Counter, SyncEnvOptions } from "../../client/test/sync-env";

export type FrontEnd = "redux" | "client" | "reduxClient";

let currentFrontEnd: FrontEnd = "redux";
let createdEnvs: { outcome(): SyncOutcome }[] = [];

export type ReduxSyncEnvOptions = SyncEnvOptions & {
  /**
   * Redux only: a middleware placed after the phenyl middleware, so the
   * engine's writes (`phenyl/assign`) pass through it before the reducer.
   */
  downstreamMiddleware?: Middleware;
};

export async function createSyncEnv(options: ReduxSyncEnvOptions = {}) {
  const base = await createSyncServer(options);
  const { id, inserted, controllable } = base;
  if (options.downstreamMiddleware && currentFrontEnd !== "redux") {
    throw new Error("downstreamMiddleware needs the Redux front-end (itReduxOnly)");
  }
  const actions = new ActionCreator<any>();
  const frontEnd =
    currentFrontEnd === "redux"
      ? createReduxFrontEnd(controllable.client, options.downstreamMiddleware)
      : currentFrontEnd === "client"
        ? createClientFrontEnd(controllable.client)
        : createReduxClientFrontEnd(controllable.client);
  const { store } = frontEnd;

  const state = () => store.getState().phenyl;
  const info = (): any =>
    LocalStateFinder.getEntityInfo(state(), { entityName: ENTITY, id } as any);
  const head = () =>
    LocalStateFinder.getHeadEntity(state(), {
      entityName: ENTITY,
      id,
    } as any) as Counter;

  const follow = (versionId: string | null = inserted.versionId, entity = inserted.entity) =>
    store.dispatch(actions.follow(ENTITY, entity, versionId as any));
  const commit = (operation: any) =>
    store.dispatch(actions.commit({ entityName: ENTITY, id, operation }));
  const push = (until?: number) =>
    store.dispatch(
      actions.push(
        until === undefined
          ? { entityName: ENTITY, id }
          : { entityName: ENTITY, id, until }
      )
    );
  const pull = () => store.dispatch(actions.pull({ entityName: ENTITY, id }));
  const commitAndPush = (operation: any) =>
    store.dispatch(actions.commitAndPush({ entityName: ENTITY, id, operation }));
  const pushAndCommit = (operation: any) =>
    store.dispatch(actions.pushAndCommit({ entityName: ENTITY, id, operation }));
  const repush = () => store.dispatch(actions.repush());

  store.dispatch(actions.useEntities([ENTITY]));
  follow();

  const env = {
    ...base,
    frontEnd: currentFrontEnd,
    store,
    actions,
    state,
    info,
    head,
    follow,
    commit,
    push,
    pull,
    commitAndPush,
    pushAndCommit,
    repush,
  };
  createdEnvs.push({ outcome: () => captureOutcome(env) });
  return env;
}

function createReduxFrontEnd(client: any, downstream?: Middleware) {
  const { reducer, middleware } = createRedux<any>({
    client,
    storeKey: "phenyl",
  });
  const store: any = createStore(
    combineReducers({ phenyl: reducer as any }),
    downstream
      ? applyMiddleware(middleware, downstream)
      : applyMiddleware(middleware)
  );
  return { store };
}

/**
 * The PhenylClient-like methods the client front-ends call (`PhenylClient`
 * of `@phenyl/client`, `ReduxPhenylClient` of `@phenyl/redux`).
 */
type ClientLike = ReturnType<typeof createClient<any>>;

/**
 * A Redux-store-like `dispatch` over `client`: calls the client method of
 * the action, with the action's tag made current by `withTag` (the front-end
 * makes it the tag of the request / dispatched action), and returns what the
 * method returns.
 */
function dispatchToClient(
  client: Pick<ClientLike, Exclude<keyof ClientLike, "store">>,
  withTag: <T>(tag: string, run: () => T) => T
) {
  return (action: any): any => {
    const { payload, tag } = action;
    switch (action.type) {
      case "phenyl/useEntities":
        return withTag(tag, () => client.useEntities(payload));
      case "phenyl/commitAndPush":
        return withTag(tag, () => client.commitAndPush(payload));
      case "phenyl/commit":
        return withTag(tag, () => client.commit(payload));
      case "phenyl/push":
        return withTag(tag, () => client.push(payload));
      case "phenyl/repush":
        return withTag(tag, () => client.repush());
      case "phenyl/delete":
        return withTag(tag, () => client.delete(payload));
      case "phenyl/follow":
        return withTag(tag, () => client.follow(payload));
      case "phenyl/followAll":
        return withTag(tag, () => client.followAll(payload));
      case "phenyl/login":
        return withTag(tag, () => client.login(payload));
      case "phenyl/logout":
        return withTag(tag, () => client.logout(payload));
      case "phenyl/patch":
        return withTag(tag, () => client.patch(payload));
      case "phenyl/pull":
        return withTag(tag, () => client.pull(payload));
      case "phenyl/pushAndCommit":
        return withTag(tag, () => client.pushAndCommit(payload));
      case "phenyl/resolveError":
        return withTag(tag, () => client.resolveError());
      case "phenyl/resolveUnknown":
        return withTag(tag, () =>
          client.resolveUnknown(
            { entityName: payload.entityName, id: payload.id },
            payload.mode
          )
        );
      case "phenyl/setSession":
        return withTag(tag, () => client.setSession(payload));
      case "phenyl/unfollow":
        return withTag(tag, () => client.unfollow(payload));
      case "phenyl/reset":
        return withTag(tag, () => client.reset());
      case "phenyl/unsetSession":
        return withTag(tag, () => client.unsetSession());
      case "phenyl/online":
        return withTag(tag, () => client.online());
      case "phenyl/offline":
        return withTag(tag, () => client.offline());
      default:
        // phenyl/replace, phenyl/assign: Redux only.
        throw new Error(`No client method for ${action.type}`);
    }
  };
}

/** A slot for the tag of the action being routed to a client method. */
function tagSlot() {
  let current: string | undefined;
  return {
    withTag<T>(tag: string, run: () => T): T {
      current = tag;
      try {
        return run();
      } finally {
        current = undefined;
      }
    },
    /** The current tag (once: it is cleared). */
    take(): string | undefined {
      const tag = current;
      current = undefined;
      return tag;
    },
  };
}

/**
 * `createClient` + `createLocalStore`, with a Redux-store-like facade:
 * `dispatch(action)` calls the client method of the action (its tag becomes
 * the network request tag) and returns what the method returns.
 */
function createClientFrontEnd(transport: any) {
  const slot = tagSlot();
  const client = createClient<any>({
    transport,
    createTag: () => {
      const tag = slot.take();
      if (tag === undefined) throw new Error("No action tag to use");
      return tag;
    },
  });
  const store = {
    dispatch: dispatchToClient(client, slot.withTag),
    getState: () => ({ phenyl: client.getState() }),
    subscribe: client.subscribe,
  };
  return { store };
}

/**
 * `createReduxPhenylClient` over a Redux store with the phenyl middleware,
 * with the same facade as `createClientFrontEnd`. The client builds its own
 * actions (`ActionCreator`); the store it is given replaces the tag of each
 * action it dispatches with the tag of the scenario's action, so that tags
 * (request tags, `state.error.actionTag`) are those the scenario dispatched,
 * as on the other legs.
 */
function createReduxClientFrontEnd(transport: any) {
  const { reducer, middleware } = createRedux<any>({
    client: transport,
    storeKey: "phenyl",
  });
  const reduxStore: any = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(middleware)
  );
  const slot = tagSlot();
  const client = createReduxPhenylClient<any>({
    getState: reduxStore.getState,
    subscribe: reduxStore.subscribe,
    dispatch: (action: any) => {
      const tag = slot.take();
      return reduxStore.dispatch(
        tag === undefined ? action : { ...action, tag }
      );
    },
  });
  const store = {
    dispatch: dispatchToClient(client, slot.withTag),
    getState: reduxStore.getState,
    subscribe: reduxStore.subscribe,
  };
  return { store };
}

const FRONT_ENDS: FrontEnd[] = ["redux", "client", "reduxClient"];

/**
 * Runs the scenario through each front-end, then compares their outcomes.
 * Every leg runs even when an earlier one failed; the failures are reported
 * together, each prefixed with "[<front-end> front-end]". The outcomes are
 * compared (each with the Redux leg's) only when every leg passed.
 */
function itOnBothFrontEnds(name: string, fn: TestFn, timeout?: number) {
  vitestIt(
    name,
    async () => {
      const outcomes: SyncOutcome[][] = [];
      const failures: { frontEnd: FrontEnd; error: any }[] = [];
      for (const frontEnd of FRONT_ENDS) {
        currentFrontEnd = frontEnd;
        createdEnvs = [];
        try {
          await fn();
          outcomes.push(createdEnvs.map((env) => env.outcome()));
        } catch (error: any) {
          failures.push({ frontEnd, error });
        } finally {
          currentFrontEnd = "redux";
          createdEnvs = [];
        }
      }
      if (failures.length > 0) throw combineFailures(failures);
      const reference = normalizeForComparison(outcomes[0]);
      FRONT_ENDS.forEach((frontEnd, i) => {
        if (i === 0) return;
        expect(
          normalizeForComparison(outcomes[i]),
          `${frontEnd} front-end vs ${FRONT_ENDS[0]} front-end: final LocalState / server state / requests`
        ).toEqual(reference);
      });
    },
    timeout
  );
}

/**
 * The first failure (keeping its stack and assertion diff) with the message
 * of every failing leg.
 */
function combineFailures(failures: { frontEnd: FrontEnd; error: any }[]): any {
  const describeFailure = ({ frontEnd, error }: { frontEnd: FrontEnd; error: any }) =>
    `[${frontEnd} front-end] ${error && typeof error.message === "string" ? error.message : String(error)}`;
  const [first] = failures;
  const message = failures.map(describeFailure).join("\n\n");
  if (first.error && typeof first.error.message === "string") {
    first.error.message = message;
    return first.error;
  }
  return new Error(message);
}

/**
 * Asserts the value an operation resolved with, when it finished normally.
 * Redux: the dispatch result is the `phenyl/assign` action (matched against
 * `expected`); client legs: the methods resolve with `undefined`.
 */
export function expectAssignResult(
  env: { frontEnd: FrontEnd },
  value: unknown,
  expected: object = { type: "phenyl/assign" }
): void {
  if (env.frontEnd === "redux") expect(value).toMatchObject(expected);
  else expect(value).toBeUndefined();
}

/**
 * Asserts the value an operation resolved with, whatever action Redux
 * resolved it with. Redux: defined (an action); client: `undefined`.
 */
export function expectResolvedResult(
  env: { frontEnd: FrontEnd },
  value: unknown
): void {
  if (env.frontEnd === "redux") expect(value).toBeDefined();
  else expect(value).toBeUndefined();
}

type TestFn = () => Promise<void> | void;
type ItFunction = (name: string, fn: TestFn, timeout?: number) => void;

export const it: ItFunction & { skip: ItFunction } = Object.assign(
  itOnBothFrontEnds,
  { skip: (name: string, fn: TestFn, timeout?: number) => vitestIt.skip(name, fn, timeout) }
);

/**
 * A scenario that depends on Redux specifics (actions the client does not
 * have, or the identity of the dispatched action); runs through Redux only.
 * Dispatch return values alone are not a reason: use `expectAssignResult` /
 * `expectResolvedResult`.
 */
export const itReduxOnly: ItFunction = (name, fn, timeout) =>
  vitestIt(name, fn, timeout);

/**
 * The unreachedCommits entry recorded for the commits with the operation ids
 * `commitIds` of the env's entity (ADR-0007).
 */
export function unreachedEntry(env: { id: string }, commitIds: string[]) {
  return { entityName: ENTITY, id: env.id, commitCount: commitIds.length, commitIds };
}

/** Operations used throughout: $inc is non-idempotent, so double application is visible. */
export const A = { $inc: { n: 1 } };
export const B = { $inc: { n: 10 } };
export const C = { $inc: { n: 100 } };
