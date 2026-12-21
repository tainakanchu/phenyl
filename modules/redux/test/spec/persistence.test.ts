/**
 * Persistence and restart through Redux (ADR-0014): the LocalState saved
 * from the Redux-backed client while a push was in flight, restored as the
 * preloaded state or with `phenyl/replace`, and resumed with
 * `ReduxPhenylClient.resume()`: applied exactly once by a deduplicating
 * server.
 */
import { describe, expect, it } from "vitest";
import { applyMiddleware, combineReducers, createStore } from "redux";
import {
  createInMemoryPersistenceAdapter,
  createPersistence,
  restoreLocalState,
} from "@phenylene/sync-client";
import { ActionCreator, createRedux, createReduxPhenylClient } from "../../src";
import {
  createControllableClient,
  createSyncServer,
  ENTITY,
  flush,
} from "../../../client/test/sync-env";

const A = { $inc: { n: 1 } };

function createReduxStore(transport: any, preloaded?: any) {
  const { reducer, middleware } = createRedux<any>({ client: transport });
  return createStore(
    combineReducers({ phenyl: reducer as any }),
    preloaded,
    applyMiddleware(middleware)
  ) as any;
}

/** A push applied by the server whose response never arrives (crash), saved mid-flight. */
async function crashWithPushInFlight() {
  const env = await createSyncServer();
  const store = createReduxStore(env.controllable.client);
  const client = createReduxPhenylClient<any>(store);
  const adapter = createInMemoryPersistenceAdapter();
  const persistence = createPersistence<any>({
    adapter,
    store: client,
    session: false,
    throttleMs: 0,
  });
  await client.useEntities([ENTITY]);
  await client.follow({
    entityName: ENTITY,
    entity: env.inserted.entity,
    versionId: env.inserted.versionId,
  });
  void client.commitAndPush({ entityName: ENTITY, id: env.id, operation: A });
  await flush();
  const call = env.take("push");
  expect(await persistence.flush()).toBe(true);
  await call.executeOnServer();
  await persistence.stop();
  return { env, adapter, sentIds: call.payload.operationIds };
}

async function resumeDelivering(client: any, transport: any) {
  const resumed = client.resume();
  await flush();
  while (transport.pending.length > 0) {
    await transport.take().deliver();
    await flush();
  }
  return resumed;
}

describe("restart through Redux", () => {
  it("restored as the preloaded state, resumed: applied once", async () => {
    const { env, adapter, sentIds } = await crashWithPushInFlight();
    const { state } = restoreLocalState<any>(await adapter.load());
    const transport = createControllableClient(env.server);
    const store = createReduxStore(transport.client, { phenyl: state });
    const client = createReduxPhenylClient<any>(store);
    const [resumed] = await resumeDelivering(client, transport);
    expect(resumed.outcome.status).toBe("confirmed");
    expect(transport.all[0].payload.operationIds).toEqual(sentIds);
    expect((await env.serverEntity()).n).toBe(1);
    const phenyl = store.getState().phenyl;
    expect(phenyl.entities[ENTITY][env.id].commits).toEqual([]);
    expect(phenyl.entities[ENTITY][env.id].origin.n).toBe(1);
    expect(phenyl.network.requests).toEqual([]);
  });

  it("restored with phenyl/replace at startup, resumed: applied once", async () => {
    const { env, adapter } = await crashWithPushInFlight();
    const { state } = restoreLocalState<any>(await adapter.load());
    const transport = createControllableClient(env.server);
    const store = createReduxStore(transport.client);
    store.dispatch(new ActionCreator<any>().replace(state));
    const client = createReduxPhenylClient<any>(store);
    await resumeDelivering(client, transport);
    expect((await env.serverEntity()).n).toBe(1);
    expect(store.getState().phenyl.entities[ENTITY][env.id].commits).toEqual(
      []
    );
  });

  it("phenyl/replace merges: keys absent from the restored state (error, session) are kept unless the state is reset first", async () => {
    const { env, adapter } = await crashWithPushInFlight();
    const { state } = restoreLocalState<any>(await adapter.load());
    const actions = new ActionCreator<any>();
    const error = {
      type: "NetworkFailed",
      at: "local",
      message: "x",
      actionTag: "t",
    };
    const session = { id: "s", entityName: "user", userId: "u", expiredAt: "" };
    const store = createReduxStore(
      createControllableClient(env.server).client,
      {
        phenyl: { ...state, error, session },
      }
    );
    store.dispatch(actions.replace(state));
    expect(store.getState().phenyl).toMatchObject({ error, session });
    store.dispatch(actions.reset());
    store.dispatch(actions.replace(state));
    expect(store.getState().phenyl).toEqual(state);
  });
});
