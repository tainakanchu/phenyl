/**
 * Local transactions (ADR-0020) through Redux: `phenyl/commitBatch` is
 * written as one `phenyl/assign`, the Redux-backed client's `transaction`
 * behaves as `PhenylClient.transaction` (same outcome over the real
 * in-memory server), and an older middleware is refused.
 */
import { describe, expect, it } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
  Middleware,
} from "redux";
import { createClient, TransactionAbortedError } from "@phenylene/sync-client";
import { createRedux, createReduxPhenylClient } from "../../src";
import {
  captureOutcome,
  createSyncServer,
  ENTITY,
  flush,
  normalizeForComparison,
} from "../../../client/test/sync-env";

function idGenerator() {
  let n = 0;
  return () => `operation-${++n}-${"0".repeat(16)}`;
}

function recorder() {
  const actions: AnyAction[] = [];
  const middleware: Middleware = () => (next) => (action) => {
    actions.push(action as AnyAction);
    return next(action);
  };
  return { actions, middleware };
}

async function createEnv(frontEnd: "client" | "reduxClient") {
  const env = await createSyncServer({ respondWithOperationIds: true });
  const second = await env.server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const ids = [env.id, second.entity.id as string];
  const before = recorder();
  const after = recorder();
  let client: any;
  let state: () => any;
  let notifications = 0;
  if (frontEnd === "client") {
    client = createClient<any>({
      transport: env.controllable.client,
      createOperationId: idGenerator(),
    });
    state = () => client.getState();
  } else {
    const phenylRedux = createRedux<any>({
      client: env.controllable.client,
      createOperationId: idGenerator(),
    });
    const store = createStore(
      combineReducers({
        phenyl: (s: any, a: AnyAction) => phenylRedux.reducer(s, a as any),
      }),
      applyMiddleware(
        before.middleware,
        phenylRedux.middleware,
        after.middleware
      )
    );
    client = createReduxPhenylClient<any>(store);
    state = () => store.getState().phenyl;
  }
  client.subscribe(() => notifications++);
  await client.useEntities([ENTITY]);
  for (const id of ids) {
    const { entity, versionId } = await env.server.get({
      entityName: ENTITY,
      id,
    });
    await client.follow({ entityName: ENTITY, entity, versionId });
  }
  return {
    ...env,
    ids,
    client,
    before,
    after,
    notifications: () => notifications,
    outcome: () => captureOutcome({ ...env, state }),
  };
}

/** Commits, a push in flight, a transaction over both entities held open, deliveries, pushes. */
async function scenario(frontEnd: "client" | "reduxClient") {
  const env = await createEnv(frontEnd);
  const { client, ids } = env;
  await client.commit({
    entityName: ENTITY,
    id: ids[0],
    operation: { $inc: { n: 1 } },
  });
  const pushed = client.push({ entityName: ENTITY, id: ids[0] });
  await flush();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const transaction = client.transaction(async (tx: any) => {
    tx.commit({
      entityName: ENTITY,
      id: ids[0],
      operation: { $inc: { n: 10 } },
    });
    await gate;
    tx.commit({
      entityName: ENTITY,
      id: ids[1],
      operation: { $push: { tags: "t" } },
    });
    return tx.get(ENTITY, ids[1]).tags;
  });
  await env.take("push").deliver();
  await pushed;
  const notifications = env.notifications();
  release();
  const result = await transaction;
  expect(env.notifications() - notifications).toBe(1);
  expect(result.value).toEqual(["t"]);
  for (const id of ids) {
    const p = client.push({ entityName: ENTITY, id });
    await flush();
    await env.take("push").deliver();
    await p;
  }
  for (const id of ids) {
    expect(env.outcome().local).toMatchObject({
      entities: { [ENTITY]: { [id]: { commits: [] } } },
    });
  }
  return env;
}

describe("transaction through Redux", () => {
  it("the Redux-backed client ends as PhenylClient does", async () => {
    const client = await scenario("client");
    const redux = await scenario("reduxClient");
    expect(normalizeForComparison([redux.outcome()])).toEqual(
      normalizeForComparison([client.outcome()])
    );
  });

  it("dispatches one phenyl/commitBatch, written as one phenyl/assign", async () => {
    const env = await createEnv("reduxClient");
    const { client, ids } = env;
    env.before.actions.length = 0;
    env.after.actions.length = 0;
    const result = await client.transaction((tx: any) => {
      tx.commit({
        entityName: ENTITY,
        id: ids[0],
        operation: { $inc: { n: 1 } },
      });
      tx.commit({
        entityName: ENTITY,
        id: ids[1],
        operation: { $inc: { n: 2 } },
      });
      tx.commit({
        entityName: ENTITY,
        id: ids[1],
        operation: { $inc: { n: 3 } },
      });
    });
    expect(env.before.actions.map((a) => a.type)).toEqual([
      "phenyl/commitBatch",
    ]);
    expect(env.before.actions[0].payload).toEqual({
      commits: result.commits.map((c: any, i: number) => ({
        entityName: ENTITY,
        id: c.id,
        operation: [{ $inc: { n: 1 } }, { $inc: { n: 2 } }, { $inc: { n: 3 } }][
          i
        ],
        operationId: c.operationId,
      })),
      lineage: { session: 0, entities: expect.any(Array) },
    });
    // Serializable: JSON round trip keeps it.
    expect(JSON.parse(JSON.stringify(env.before.actions[0]))).toEqual(
      env.before.actions[0]
    );
    expect(env.after.actions.map((a) => a.type)).toEqual(["phenyl/assign"]);
    expect(env.after.actions[0].payload).toHaveLength(3);
  });

  it("phenyl/commitBatch can be dispatched as data; a refused batch writes nothing", async () => {
    const env = await createEnv("reduxClient");
    const { client, ids } = env;
    const store = client.reduxStore;
    const state = store.getState().phenyl;
    await expect(
      store.dispatch({
        type: "phenyl/commitBatch",
        payload: {
          commits: [
            { entityName: ENTITY, id: ids[0], operation: { $inc: { n: 1 } } },
            {
              entityName: ENTITY,
              id: "missing",
              operation: { $inc: { n: 1 } },
            },
          ],
        },
        tag: "t",
      })
    ).rejects.toBeInstanceOf(TransactionAbortedError);
    expect(store.getState().phenyl).toBe(state);
    await store.dispatch({
      type: "phenyl/commitBatch",
      payload: {
        commits: [
          { entityName: ENTITY, id: ids[0], operation: { $inc: { n: 1 } } },
          { entityName: ENTITY, id: ids[1], operation: { $inc: { n: 1 } } },
        ],
      },
      tag: "t",
    });
    for (const id of ids) {
      expect(store.getState().phenyl.entities[ENTITY][id].head.n).toBe(1);
    }
  });

  it("an empty phenyl/commitBatch writes nothing (no phenyl/assign)", async () => {
    const env = await createEnv("reduxClient");
    const store = env.client.reduxStore;
    const state = store.getState().phenyl;
    env.after.actions.length = 0;
    await store.dispatch({
      type: "phenyl/commitBatch",
      payload: { commits: [] },
      tag: "t",
    });
    expect(env.after.actions.map((a) => a.type)).toEqual([
      "phenyl/commitBatch",
    ]);
    expect(store.getState().phenyl).toBe(state);
  });

  it("is refused (lineage) after a reset during an async callback", async () => {
    const env = await createEnv("reduxClient");
    const { client, ids } = env;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pending = client.transaction(async (tx: any) => {
      tx.commit({
        entityName: ENTITY,
        id: ids[0],
        operation: { $inc: { n: 1 } },
      });
      await gate;
    });
    client.reset();
    await client.useEntities([ENTITY]);
    const { entity, versionId } = await env.server.get({
      entityName: ENTITY,
      id: ids[0],
    });
    await client.follow({ entityName: ENTITY, entity, versionId });
    release();
    await expect(pending).rejects.toMatchObject({ reason: "lineage" });
    expect(client.getState().entities[ENTITY][ids[0]].commits).toEqual([]);
  });

  it("rejects with a middleware of an older @phenylene/redux (no transactions member)", async () => {
    const env = await createEnv("reduxClient");
    const { client, ids } = env;
    const connection = (client as any).connection;
    Object.defineProperty(client, "connection", {
      value: { ...connection, transactions: undefined },
    });
    let ran = false;
    await expect(
      client.transaction((tx: any) => {
        ran = true;
        tx.commit({
          entityName: ENTITY,
          id: ids[0],
          operation: { $inc: { n: 1 } },
        });
      })
    ).rejects.toThrow(/does not support transactions/);
    expect(ran).toBe(false);
  });

  it("the connection of this middleware carries the transactions member", async () => {
    const env = await createEnv("reduxClient");
    expect(typeof (env.client as any).connection.transactions.lineageOf).toBe(
      "function"
    );
  });
});
