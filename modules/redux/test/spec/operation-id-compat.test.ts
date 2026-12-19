/**
 * Operation ids on the wire (ADR-0012) through Redux: the compatibility of
 * the frozen v4.2.0 middleware with a deduplicating server, and a push lost
 * after it was applied, resent after an app restart (the LocalState
 * persisted as JSON and loaded into a new store).
 */
import { describe, expect, it } from "vitest";
import { applyMiddleware, combineReducers, createStore } from "redux";
import { ActionCreator, createRedux } from "../../src";
import {
  createControllableClient,
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
} from "../../../client/test/sync-env";
import { createMiddleware as createLegacyMiddleware } from "../differential/legacy/legacy-middleware";

const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };

function createReduxStore(transport: any, preloaded?: any, legacy = false) {
  const { reducer, middleware } = createRedux<any>({ client: transport });
  return createStore(
    combineReducers({ phenyl: reducer as any }),
    preloaded,
    applyMiddleware(
      legacy ? createLegacyMiddleware<any>({ client: transport }) : middleware
    )
  ) as any;
}

describe("operation ids through Redux (ADR-0012)", () => {
  it("the v4.2.0 middleware with a deduplicating server: no ids sent, nothing changes", async () => {
    const env = await createSyncServer();
    const actions = new ActionCreator<any>();
    const store = createReduxStore(env.controllable.client, undefined, true);
    await store.dispatch(actions.useEntities([ENTITY]));
    await store.dispatch(
      actions.follow(ENTITY, env.inserted.entity, env.inserted.versionId)
    );
    const where = { entityName: ENTITY, id: env.id };
    store.dispatch(actions.commit({ ...where, operation: A }));
    store.dispatch(actions.commit({ ...where, operation: B }));
    const push = store.dispatch(actions.push(where));
    await flush();
    const call = env.take("push");
    expect(call.payload).not.toHaveProperty("operationIds");
    await call.deliver();
    await push;
    expect(call.serverResult).not.toHaveProperty("appliedOperationIds");
    expect(call.serverResult).not.toHaveProperty("duplicateOperationIds");
    expect(call.serverResult.hasEntity).toBe(0);
    const stored = (env.dbClient.entityState as any).pool[ENTITY][env.id];
    for (const version of stored._PhenylMeta.versions) {
      expect(version).not.toHaveProperty("opId");
    }
    expect(store.getState().phenyl.entities[ENTITY][env.id].origin.n).toBe(11);
  });

  it("a push lost after it was applied, resent after a restart (a new store over a JSON copy): applied once", async () => {
    const env = await createSyncServer();
    const actions = new ActionCreator<any>();
    const store = createReduxStore(env.controllable.client);
    await store.dispatch(actions.useEntities([ENTITY]));
    await store.dispatch(
      actions.follow(ENTITY, env.inserted.entity, env.inserted.versionId)
    );
    const where = { entityName: ENTITY, id: env.id };
    const push = store.dispatch(
      actions.commitAndPush({ ...where, operation: A })
    );
    await flush();
    const call = env.take("push");
    expect(call.payload.operationIds).toEqual(
      store.getState().phenyl.entities[ENTITY][env.id].commitIds
    );
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;

    const saved = JSON.parse(JSON.stringify(store.getState()));
    const controllable = createControllableClient(env.server);
    const restarted = createReduxStore(controllable.client, saved);
    const again = restarted.dispatch(actions.repush());
    await flush();
    const resent = controllable.take("push");
    expect(resent.payload.operationIds).toEqual(call.payload.operationIds);
    await resent.deliver();
    await again;
    expect(resent.serverResult).toMatchObject({
      hasEntity: 1,
      appliedOperationIds: [],
    });
    expect((await env.serverEntity()).n).toBe(1);
    const info = restarted.getState().phenyl.entities[ENTITY][env.id];
    expect(info.commits).toEqual([]);
    expect(info.origin.n).toBe(1);
    expect(restarted.getState().phenyl.unreachedCommits).toEqual([]);
  });
});
