/**
 * `createOperationId` option of `createRedux` / `createMiddleware` (ADR-0007):
 * the generator of the client-internal operation ids of commits.
 */
import { describe, it, expect } from "vitest";
import { createStore, combineReducers, applyMiddleware } from "redux";
import { createSyncServer, ENTITY } from "../../../client/test/sync-env";
import {
  createRedux,
  createMiddleware,
  createReducer,
  ActionCreator,
} from "../../src";

async function storeWith(middleware: (client: any) => any) {
  const { controllable, inserted, id } = await createSyncServer();
  const store: any = createStore(
    combineReducers({ phenyl: createReducer<any>() as any }),
    applyMiddleware(middleware(controllable.client))
  );
  const actions = new ActionCreator<any>();
  store.dispatch(actions.useEntities([ENTITY]));
  store.dispatch(
    actions.follow(ENTITY, inserted.entity, inserted.versionId as any)
  );
  const commit = (n: number) =>
    store.dispatch(
      actions.commit({ entityName: ENTITY, id, operation: { $inc: { n } } })
    );
  const commitIds = () =>
    store.getState().phenyl.entities[ENTITY][id].commitIds;
  return { commit, commitIds };
}

describe("createOperationId option", () => {
  it("createRedux uses the given generator for the ids of commits", async () => {
    let n = 0;
    const { commit, commitIds } = await storeWith(
      (client) =>
        createRedux<any>({
          client,
          storeKey: "phenyl",
          createOperationId: () => `op-${n++}`,
        }).middleware
    );
    commit(1);
    commit(2);
    expect(commitIds()).toEqual(["op-0", "op-1"]);
  });

  it("createMiddleware accepts it as well", async () => {
    const { commit, commitIds } = await storeWith((client) =>
      createMiddleware<any>({
        client,
        storeKey: "phenyl",
        createOperationId: () => "only",
      })
    );
    commit(1);
    expect(commitIds()).toEqual(["only"]);
  });

  it("is a function returning a string (type-checked)", () => {
    const client = {} as any;
    // @ts-expect-error not a generator
    createMiddleware<any>({ client, createOperationId: "op" });
    // @ts-expect-error must return a string
    createMiddleware<any>({ client, createOperationId: () => 1 });
    createMiddleware<any>({ client, createOperationId: () => "op" });
  });
});
