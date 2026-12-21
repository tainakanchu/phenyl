/**
 * Helpers for sync-reliability tests.
 *
 * The server and the controllable transport come from
 * `../../client/test/sync-env` (see there). This module adds the two
 * front-ends a scenario can run through:
 *
 * - "redux": `createRedux` (the middleware adapter over `SyncEngine`) in a
 *   Redux store;
 * - "client": `createClient` + `createLocalStore` of `@phenylene/sync-client` (the
 *   same `SyncEngine`, without Redux);
 * - "reduxClient": `createReduxPhenylClient` over a Redux store with the
 *   phenyl middleware (ADR-0011): operations go through the client facade,
 *   which dispatches its own actions to the Redux store (their tags replaced
 *   with the scenario's);
 * - "reduxClientOwnTags": the same, keeping the tags of the actions the
 *   client builds. Its outcome is compared after mapping each of those tags
 *   to the scenario's tag of the operation that dispatched it, so a request
 *   or `state.error.actionTag` with the tag of another action shows up.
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
import { createClient, PhenylClient } from "@phenylene/sync-client";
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
  CONNECT_ACTION_TYPE,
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

export type FrontEnd =
  "redux" | "client" | "reduxClient" | "reduxClientOwnTags";

let currentFrontEnd: FrontEnd = "redux";
let createdEnvs: { outcome(): SyncOutcome }[] = [];
/** The mapping of the front-end being built (see `createReduxClientFrontEnd`). */
export type FrontEndBuilt = {
  store: any;
  translateOutcome?: (outcome: SyncOutcome) => SyncOutcome;
};

export type ReduxSyncEnvOptions = SyncEnvOptions & {
  /**
   * Redux only: a middleware placed after the phenyl middleware, so the
   * engine's writes (`phenyl/assign`) pass through it before the reducer.
   */
  downstreamMiddleware?: Middleware;
  /** The engine's `operationIdDedup` (ADR-0012), on every front-end. */
  operationIdDedup?: "auto" | "on" | "off";
};

/**
 * Called with the client of each client front-end ("client",
 * "reduxClient", "reduxClientOwnTags") right after it is created, e.g. to
 * attach developer tools (ADR-0016) and prove that they change nothing:
 * the outcomes are still compared with the (uninstrumented) Redux leg.
 */
export type ClientInstrumentation = (
  client: PhenylClient<any> | ReturnType<typeof createReduxPhenylClient<any>>,
  frontEnd: FrontEnd
) => void;

let instrumentation: ClientInstrumentation | undefined;

/** Sets (or, with `undefined`, removes) the `ClientInstrumentation`. */
export function setClientInstrumentation(
  instrument: ClientInstrumentation | undefined
): void {
  instrumentation = instrument;
}

/** Engine options passed to every front-end. */
export type FrontEndOptions = { operationIdDedup?: "auto" | "on" | "off" };

export async function createSyncEnv(options: ReduxSyncEnvOptions = {}) {
  const base = await createSyncServer(options);
  const { id, inserted, controllable } = base;
  if (options.downstreamMiddleware && currentFrontEnd !== "redux") {
    throw new Error(
      "downstreamMiddleware needs the Redux front-end (itReduxOnly)"
    );
  }
  const actions = new ActionCreator<any>();
  const frontEnd: FrontEndBuilt =
    currentFrontEnd === "redux"
      ? createReduxFrontEnd(
          controllable.client,
          options.downstreamMiddleware,
          options
        )
      : currentFrontEnd === "client"
        ? createClientFrontEnd(controllable.client, options)
        : createReduxClientFrontEnd(
            controllable.client,
            currentFrontEnd === "reduxClientOwnTags",
            options
          );
  const { store } = frontEnd;

  const state = () => store.getState().phenyl;
  const info = (): any =>
    LocalStateFinder.getEntityInfo(state(), { entityName: ENTITY, id } as any);
  const head = () =>
    LocalStateFinder.getHeadEntity(state(), {
      entityName: ENTITY,
      id,
    } as any) as Counter;

  const follow = (
    versionId: string | null = inserted.versionId,
    entity = inserted.entity
  ) => store.dispatch(actions.follow(ENTITY, entity, versionId as any));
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
    store.dispatch(
      actions.commitAndPush({ entityName: ENTITY, id, operation })
    );
  const pushAndCommit = (operation: any) =>
    store.dispatch(
      actions.pushAndCommit({ entityName: ENTITY, id, operation })
    );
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
  const translate = frontEnd.translateOutcome ?? ((o: SyncOutcome) => o);
  createdEnvs.push({ outcome: () => translate(captureOutcome(env)) });
  return env;
}

function createReduxFrontEnd(
  client: any,
  downstream?: Middleware,
  options: FrontEndOptions = {}
) {
  const { reducer, middleware } = createRedux<any>({
    client,
    storeKey: "phenyl",
    operationIdDedup: options.operationIdDedup,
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
 * of `@phenylene/sync-client`, `ReduxPhenylClient` of `@phenylene/redux`).
 */
type ClientLike = PhenylClient<any>;

/**
 * A Redux-store-like `dispatch` over `client`: calls the client method of
 * the action and returns what the method returns. When `tagged(type)`, the
 * call runs with the action's tag made current by `withTag` (the front-end
 * makes it the tag of the request / dispatched action).
 */
function dispatchToClient(
  client: Pick<ClientLike, Exclude<keyof ClientLike, "store">>,
  withTag: <T>(tag: string, run: () => T) => T,
  tagged: (type: string) => boolean
) {
  return (action: any): any => {
    const { payload, tag, type } = action;
    const call = <T>(run: () => T): T =>
      tagged(type) ? withTag(tag, run) : run();
    switch (type) {
      case "phenyl/useEntities":
        return call(() => client.useEntities(payload));
      case "phenyl/commitAndPush":
        return call(() => client.commitAndPush(payload));
      case "phenyl/commit":
        return call(() => client.commit(payload));
      case "phenyl/push":
        return call(() => client.push(payload));
      case "phenyl/repush":
        return call(() => client.repush());
      case "phenyl/delete":
        return call(() => client.delete(payload));
      case "phenyl/follow":
        return call(() => client.follow(payload));
      case "phenyl/followAll":
        return call(() => client.followAll(payload));
      case "phenyl/login":
        return call(() => client.login(payload));
      case "phenyl/logout":
        return call(() => client.logout(payload));
      case "phenyl/patch":
        return call(() => client.patch(payload));
      case "phenyl/pull":
        return call(() => client.pull(payload));
      case "phenyl/pushAndCommit":
        return call(() => client.pushAndCommit(payload));
      case "phenyl/resolveError":
        return call(() => client.resolveError());
      case "phenyl/resolveUnknown":
        return call(() =>
          client.resolveUnknown(
            { entityName: payload.entityName, id: payload.id },
            payload.mode
          )
        );
      case "phenyl/setSession":
        return call(() => client.setSession(payload));
      case "phenyl/unfollow":
        return call(() => client.unfollow(payload));
      case "phenyl/reset":
        return call(() => client.reset());
      case "phenyl/unsetSession":
        return call(() => client.unsetSession());
      case "phenyl/online":
        return call(() => client.online());
      case "phenyl/offline":
        return call(() => client.offline());
      default:
        // phenyl/replace, phenyl/assign: Redux only.
        throw new Error(`No client method for ${type}`);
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
 * The actions whose client methods create a tag (`createTag`) for their
 * request. The other methods run without a current tag, so a method that
 * unexpectedly creates one fails with "No action tag to use".
 */
const CLIENT_TAGGED_TYPES = new Set([
  "phenyl/commitAndPush",
  "phenyl/push",
  "phenyl/repush",
  "phenyl/delete",
  "phenyl/login",
  "phenyl/pushAndCommit",
]);

/**
 * `createClient` + `createLocalStore`, with a Redux-store-like facade:
 * `dispatch(action)` calls the client method of the action (its tag becomes
 * the network request tag) and returns what the method returns.
 */
function createClientFrontEnd(transport: any, options: FrontEndOptions = {}) {
  const slot = tagSlot();
  const client = createClient<any>({
    transport,
    operationIdDedup: options.operationIdDedup,
    createTag: () => {
      const tag = slot.take();
      if (tag === undefined) throw new Error("No action tag to use");
      return tag;
    },
  });
  instrumentation?.(client, "client");
  const store = {
    dispatch: dispatchToClient(client, slot.withTag, (type) =>
      CLIENT_TAGGED_TYPES.has(type)
    ),
    getState: () => ({ phenyl: client.getState() }),
    subscribe: client.subscribe,
  };
  return { store };
}

/**
 * `createReduxPhenylClient` over a Redux store with the phenyl middleware,
 * with the same facade as `createClientFrontEnd`. The client builds its own
 * actions (`ActionCreator`), one per operation.
 *
 * - `ownTags: false`: the store the client is given replaces the tag of each
 *   action it dispatches with the tag of the scenario's action, so that tags
 *   (request tags, `state.error.actionTag`) are those the scenario
 *   dispatched, as on the other legs.
 * - `ownTags: true`: the actions keep the client's tags; each is recorded
 *   with the scenario's tag of the operation that dispatched it, and
 *   `translateOutcome` replaces the client's tags in an outcome with those.
 */
function createReduxClientFrontEnd(
  transport: any,
  ownTags: boolean,
  options: FrontEndOptions = {}
): FrontEndBuilt {
  const { reducer, middleware } = createRedux<any>({
    client: transport,
    storeKey: "phenyl",
    operationIdDedup: options.operationIdDedup,
  });
  const reduxStore: any = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(middleware)
  );
  const slot = tagSlot();
  /** The client's tag of each dispatched action -> the scenario's tag. */
  const scenarioTagOf = new Map<string, string>();
  /** The operation being routed (ownTags): its scenario tag, if any. */
  let routing: { tag: string | undefined } | undefined;
  const withScenarioTag = <T>(tag: string, run: () => T): T => {
    routing = { tag };
    try {
      return run();
    } finally {
      routing = undefined;
    }
  };
  const client = createReduxPhenylClient<any>({
    getState: reduxStore.getState,
    subscribe: reduxStore.subscribe,
    dispatch: (action: any) => {
      if (!ownTags) {
        const tag = slot.take();
        return reduxStore.dispatch(
          tag === undefined ? action : { ...action, tag }
        );
      }
      if (action.type === CONNECT_ACTION_TYPE)
        return reduxStore.dispatch(action);
      if (routing === undefined) {
        throw new Error(
          `${action.type} dispatched outside an operation, or twice by one`
        );
      }
      const { tag } = routing;
      routing = undefined;
      // Actions without a tag (e.g. phenyl/offline) have none on both sides.
      if ((typeof action.tag === "string") !== (tag !== undefined)) {
        throw new Error(`${action.type}: a tag on one side only`);
      }
      if (typeof action.tag === "string") {
        if (action.tag === tag || scenarioTagOf.has(action.tag)) {
          throw new Error(`${action.type} without a fresh tag of its own`);
        }
        scenarioTagOf.set(action.tag, tag!);
      }
      return reduxStore.dispatch(action);
    },
  });
  instrumentation?.(client, ownTags ? "reduxClientOwnTags" : "reduxClient");
  if (!ownTags) {
    const store = {
      dispatch: dispatchToClient(client, slot.withTag, () => true),
      getState: reduxStore.getState,
      subscribe: reduxStore.subscribe,
    };
    return { store };
  }
  const translate = (value: any): any => {
    if (typeof value === "string") return scenarioTagOf.get(value) ?? value;
    if (Array.isArray(value)) return value.map(translate);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, translate(v)])
      );
    }
    return value;
  };
  const translateOutcome = (outcome: SyncOutcome): SyncOutcome =>
    translate(outcome);
  // The scenario reads the state with its own tags (e.g.
  // `state.error.actionTag`): the state seen through the facade is mapped.
  // (Mapped once per state: the same state reads as the same object.)
  let lastRaw: unknown;
  let lastTranslated: unknown;
  const getState = () => {
    const raw = reduxStore.getState();
    if (raw !== lastRaw) {
      lastRaw = raw;
      lastTranslated = translate(raw);
    }
    return lastTranslated;
  };
  const store = {
    dispatch: dispatchToClient(client, withScenarioTag, () => true),
    getState,
    subscribe: reduxStore.subscribe,
  };
  return { store, translateOutcome };
}

/**
 * The Redux-store-like facade of `frontEnd` over `transport` (without the
 * scenario env of `createSyncEnv`; e.g. for property tests that drive the
 * transport themselves). `translateOutcome` (reduxClientOwnTags) maps the
 * client's tags in an outcome to the dispatched actions' tags.
 */
export function createFrontEnd(
  frontEnd: FrontEnd,
  transport: any,
  options: FrontEndOptions = {}
): FrontEndBuilt {
  switch (frontEnd) {
    case "redux":
      return createReduxFrontEnd(transport, undefined, options);
    case "client":
      return createClientFrontEnd(transport, options);
    case "reduxClient":
      return createReduxClientFrontEnd(transport, false, options);
    case "reduxClientOwnTags":
      return createReduxClientFrontEnd(transport, true, options);
  }
}

export const FRONT_ENDS: FrontEnd[] = [
  "redux",
  "client",
  "reduxClient",
  "reduxClientOwnTags",
];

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
  const describeFailure = ({
    frontEnd,
    error,
  }: {
    frontEnd: FrontEnd;
    error: any;
  }) =>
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
  {
    skip: (name: string, fn: TestFn, timeout?: number) =>
      vitestIt.skip(name, fn, timeout),
  }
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
  return {
    entityName: ENTITY,
    id: env.id,
    commitCount: commitIds.length,
    commitIds,
  };
}

/** Operations used throughout: $inc is non-idempotent, so double application is visible. */
export const A = { $inc: { n: 1 } };
export const B = { $inc: { n: 10 } };
export const C = { $inc: { n: 100 } };
