/**
 * Helpers for sync-reliability tests.
 *
 * The server and the controllable transport come from
 * `@phenyl/client/test/sync-env` (see there). This module adds the two
 * front-ends a scenario can run through:
 *
 * - "redux": `createRedux` (the middleware adapter over `SyncEngine`) in a
 *   Redux store;
 * - "client": `createClient` + `createLocalStore` of `@phenyl/client` (the
 *   same `SyncEngine`, without Redux).
 *
 * `createSyncEnv()` builds the env of the current front-end; both expose the
 * same shape (`store.dispatch` of the client front-end routes the phenyl
 * actions to the client's methods, passing the action's tag).
 *
 * `it` (exported here) runs a scenario once per front-end and then asserts
 * that both left the same final LocalState, server state and request
 * sequence (modulo ids / versionIds / tags, see `normalizeForComparison`).
 * `itReduxOnly` runs it through Redux only (scenarios that depend on Redux
 * specifics: dispatch return values, actions the client does not have).
 */
import { it as vitestIt, expect } from "vitest";
import { createStore, combineReducers, applyMiddleware } from "redux";
import { createClient } from "@phenyl/client";
import {
  captureOutcome,
  createSyncServer,
  normalizeForComparison,
  SyncEnvOptions,
  SyncOutcome,
  Counter,
  ENTITY,
} from "@phenyl/client/test/sync-env";
import { createRedux, LocalStateFinder, ActionCreator } from "../src";

export {
  PendingCall,
  createControllableClient,
  networkFailed,
  flush,
  ENTITY,
} from "@phenyl/client/test/sync-env";
export type { Counter, SyncEnvOptions } from "@phenyl/client/test/sync-env";

export type FrontEnd = "redux" | "client";

let currentFrontEnd: FrontEnd = "redux";
let createdEnvs: { outcome(): SyncOutcome }[] = [];

export async function createSyncEnv(options: SyncEnvOptions = {}) {
  const base = await createSyncServer(options);
  const { id, inserted, controllable } = base;
  const actions = new ActionCreator<any>();
  const frontEnd =
    currentFrontEnd === "redux"
      ? createReduxFrontEnd(controllable.client)
      : createClientFrontEnd(controllable.client);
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

function createReduxFrontEnd(client: any) {
  const { reducer, middleware } = createRedux<any>({
    client,
    storeKey: "phenyl",
  });
  const store: any = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(middleware)
  );
  return { store };
}

/**
 * `createClient` + `createLocalStore`, with a Redux-store-like facade:
 * `dispatch(action)` calls the client method of the action (its tag becomes
 * the network request tag) and returns what the method returns.
 */
function createClientFrontEnd(transport: any) {
  let nextTag: string | undefined;
  const client = createClient<any>({
    transport,
    createTag: () => {
      const tag = nextTag;
      nextTag = undefined;
      if (tag === undefined) throw new Error("No action tag to use");
      return tag;
    },
  });
  const withTag = <T>(tag: string, run: () => T): T => {
    nextTag = tag;
    try {
      return run();
    } finally {
      nextTag = undefined;
    }
  };
  const dispatch = (action: any): any => {
    const { payload, tag } = action;
    switch (action.type) {
      case "phenyl/useEntities":
        return client.useEntities(payload);
      case "phenyl/commitAndPush":
        return withTag(tag, () => client.commitAndPush(payload));
      case "phenyl/commit":
        return client.commit(payload);
      case "phenyl/push":
        return withTag(tag, () => client.push(payload));
      case "phenyl/repush":
        return withTag(tag, () => client.repush());
      case "phenyl/delete":
        return withTag(tag, () => client.delete(payload));
      case "phenyl/follow":
        return client.follow(payload);
      case "phenyl/followAll":
        return client.followAll(payload);
      case "phenyl/login":
        return withTag(tag, () => client.login(payload));
      case "phenyl/logout":
        return client.logout(payload);
      case "phenyl/patch":
        return client.patch(payload);
      case "phenyl/pull":
        return client.pull(payload);
      case "phenyl/pushAndCommit":
        return withTag(tag, () => client.pushAndCommit(payload));
      case "phenyl/resolveError":
        return client.resolveError();
      case "phenyl/setSession":
        return client.setSession(payload);
      case "phenyl/unfollow":
        return client.unfollow(payload);
      case "phenyl/reset":
        return client.reset();
      case "phenyl/unsetSession":
        return client.unsetSession();
      case "phenyl/online":
        return client.online();
      case "phenyl/offline":
        return client.offline();
      default:
        // phenyl/replace, phenyl/assign: Redux only.
        throw new Error(`No client method for ${action.type}`);
    }
  };
  const store = {
    dispatch,
    getState: () => ({ phenyl: client.getState() }),
    subscribe: client.subscribe,
  };
  return { store };
}

const FRONT_ENDS: FrontEnd[] = ["redux", "client"];

/** Number of scenarios registered with `it` (run on both front-ends). */
export const bothFrontEndsCount = { value: 0 };

/**
 * Runs the scenario through each front-end, then compares their outcomes.
 * A failure inside the client run is prefixed with "[client front-end]".
 */
function itOnBothFrontEnds(name: string, fn: TestFn, timeout?: number) {
  bothFrontEndsCount.value++;
  vitestIt(
    name,
    async () => {
      const outcomes: SyncOutcome[][] = [];
      for (const frontEnd of FRONT_ENDS) {
        currentFrontEnd = frontEnd;
        createdEnvs = [];
        try {
          await fn();
          outcomes.push(createdEnvs.map((env) => env.outcome()));
        } catch (e: any) {
          if (e && typeof e.message === "string") {
            e.message = `[${frontEnd} front-end] ${e.message}`;
          }
          throw e;
        } finally {
          currentFrontEnd = "redux";
          createdEnvs = [];
        }
      }
      expect(
        normalizeForComparison(outcomes[1]),
        "client front-end vs redux front-end: final LocalState / server state / requests"
      ).toEqual(normalizeForComparison(outcomes[0]));
    },
    timeout
  );
}

type TestFn = () => Promise<void> | void;
type ItFunction = (name: string, fn: TestFn, timeout?: number) => void;

export const it: ItFunction & { skip: ItFunction } = Object.assign(
  itOnBothFrontEnds,
  { skip: (name: string, fn: TestFn, timeout?: number) => vitestIt.skip(name, fn, timeout) }
);

/** A scenario that depends on Redux specifics; runs through Redux only. */
export const itReduxOnly: ItFunction = (name, fn, timeout) =>
  vitestIt(name, fn, timeout);

/** Operations used throughout: $inc is non-idempotent, so double application is visible. */
export const A = { $inc: { n: 1 } };
export const B = { $inc: { n: 10 } };
export const C = { $inc: { n: 100 } };
