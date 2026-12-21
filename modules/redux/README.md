# @phenylene/redux

State synchronization among Phenyl CentralState(server) and LocalState(client) using Redux.

## usage
Apply phenyl middleware to redux middleware.
PhenylHttpClient instance is required to create phenyl middleware for synchronization with CentralState(server).

```js
import { createMiddleware, reducer } from "@phenylene/redux";
import { createStore, applyMiddleware } from "redux";
import PhenylHttpClient from "@phenylene/http-client";

const httpClient = new PhenylHttpClient({ url: "localhost:8080" });
const middleware = createMiddleware({ client: httpClient });
const enhancer = applyMiddleware(middleware);
const store = createStore(reducer, enhancer);
```

## Using with React Hooks (`createReduxPhenylClient`)

To use the Hooks of `@phenylene/react` while keeping the Redux store as the place that holds the state, create a client from the store and pass it to `PhenylProvider`.
The client has the same API as `PhenylClient` of `@phenylene/sync-client` (`entity(name, id)`, `pushWithOutcome` / `deleteWithOutcome`, `resolveUnknown`, etc.).

```js
import { createRedux } from "@phenylene/redux";
import { createStore, combineReducers, applyMiddleware } from "redux";

const phenylRedux = createRedux({ client: httpClient }); // storeKey defaults to "phenyl"
const store = createStore(
  combineReducers({ phenyl: phenylRedux.reducer, todos }),
  applyMiddleware(phenylRedux.middleware)
);
const client = phenylRedux.connect(store); // = createReduxPhenylClient(store, { storeKey: "phenyl" })

await client.entity("memo", id).commit({ $set: { body: "hi" } }); // dispatches phenyl/commit
const outcome = await client.pushWithOutcome({ entityName: "memo", id }); // dispatches phenyl/push
// outcome.status: "confirmed" | "failed" | "unknown" | "nothing"; outcome.tag is the tag of the dispatched action
```

- The state lives only in `state.phenyl` of the Redux store. `client.getState()` returns that reference, and `client.subscribe` notifies only when `state.phenyl` changes.
- Operations `store.dispatch` the existing actions (the same actions as when you dispatch them directly: middleware placed before the phenyl middleware receives `phenyl/commit` / `phenyl/push`,
  while middleware placed after it, reducers and DevTools receive the engine's write, `phenyl/assign`). The only synchronization logic is the engine inside the middleware.
- `connect` / `createReduxPhenylClient` require a store with the phenyl middleware applied (they throw otherwise). On creation, the client dispatches the internal action
  `phenyl/@@connect` (`CONNECT_ACTION_TYPE`), and the phenyl middleware answers it (it does not reach the reducer; middleware placed before it can see it).
  Middleware placed before the phenyl middleware must pass `phenyl/@@connect` to `next` synchronously (with a middleware that calls `next` after an `await`, it throws with a message stating the cause).
  Connecting still works if a middleware discards the return value of `next`. If the reducer is not placed at `storeKey`, creation throws.
- Operations (including `*WithOutcome`) assume that middleware placed before the phenyl middleware passes the action unchanged to `next` and returns its return value
  (redux-thunk / redux-saga / redux-logger do). If a middleware discards the return value, the operation resolves before it completes and the outcome is `nothing`.
  An enhancer that wraps `dispatch` outside `applyMiddleware` must also return the return value of the inner `dispatch`.
- Design: `docs/adr/0011-redux-backed-client.md`. Screen-by-screen migration steps: "Incremental migration from Redux" in `docs/migration.md`.

## Exceptions and rejections (caution)

If a store subscriber (or a middleware placed after this middleware) throws while the engine is writing,
the Promise of the dispatched `phenyl/push` / `phenyl/commitAndPush` / `phenyl/pushAndCommit` / `phenyl/repush` rejects with that exception after the operation finishes.
**This rejection does not mean "not applied", and says nothing about the result of the push** (the commit may already be applied and the push may already be confirmed on the server).
Committing the same operation again in `.catch(() => retry)` applies it twice. A failure of the push itself does not reject; it is recorded in `state.error`
(with `actionTag` set to the tag of that action). Distinguish the cases by whether the rejection value is identical (`===`) to the exception of your own subscriber / middleware, and
decide whether to retry from the LocalState (unconfirmed commits remain in the entity's `commits`; use push rather than committing again).
For details, see `docs/synchronization.md` §7.

## Local transactions (`phenyl/commitBatch`, ADR-0020)

`createReduxPhenylClient(store).transaction(fn)` is the same as `transaction` of `@phenylene/sync-client` (see its README): the commits
recorded with `tx.commit` are dispatched as **one** `phenyl/commitBatch` action, which the middleware writes as **one** `phenyl/assign`
with every operation (one reducer run, one notification of the store's subscribers), or not at all. The batch can also be dispatched as data:

```js
await store.dispatch(actions.commitBatch({
  commits: [
    { entityName: "list", id: "a", operation: { $pull: { items: { $eq: itemId } } } },
    { entityName: "list", id: "b", operation: { $push: { items: itemId } } },
  ],
}));
// Rejects with TransactionAbortedError (nothing written) when a commit cannot be applied.
```

- The payload is serializable (commits, optional operation IDs, and the `lineage` the client adds for async transactions).
- Nothing is pushed, and there is no atomicity on the server (pushes stay per entity).
- Needs the middleware of this version: an older middleware passes `phenyl/commitBatch` on and nothing is committed. The Redux-backed
  client detects an older middleware and rejects `transaction` instead.

## Push / delete with an unknown result (`phenyl/resolveUnknown`)

For an entity whose push / delete result is unknown (`state.error` satisfies `isPushResultUnknownError` / `isDeleteResultUnknownError`; ADR-0009),
pushes are refused until the result is known. To resolve it explicitly, dispatch one of the following (the same as `resolveUnknown` of `@phenylene/sync-client`).

```js
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "retry"));   // commits remain and can be pushed again (on a server without deduplication, this accepts the risk of double application)
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "discard")); // removes the sent commits, then pulls
```

The block exists only in in-process memory and is lifted when the app restarts.

With a deduplicating server (Phase 6, ADR-0012), a push sends the commits' operation IDs as `operationIds`, and after confirming that the server deduplicates,
the next push resends a push whose result is unknown with the same IDs to confirm it (`createRedux({ client, operationIdDedup })`; default `"auto"`, `"off"` behaves as before. For details, see the README of `@phenylene/sync-client`).

## Conflict notification (ADR-0015)

`onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict` of `createReduxPhenylClient(store)` and the resolution helpers
`keepLocal` / `discardLocal` / `retryPush` read the events of the middleware's engine (see "Conflict classification and notification" in the `@phenylene/sync-client` README).
No actions are dispatched for these events (if you want them in Redux DevTools, dispatch your app's own action inside `onSyncEvent`).
Per-request events (ADR-0016) can be read with `onDevtoolsEvent`. You can pass a Redux-backed client as it is to `createSyncRecorder(client)` or
`connectReduxDevtools(client)` of `@phenylene/devtools` (it is shown as a separate instance from the `phenyl/*` actions in the store's DevTools).
`discardLocal` dispatches `phenyl/follow` (the confirmed origin) and `phenyl/pull`; `keepLocal` / `retryPush` dispatch `phenyl/push` (`retryPush` dispatches `phenyl/resolveUnknown` first only when `acceptDoubleApply: true`).

## Installation

```sh
npm install @phenylene/redux
```
