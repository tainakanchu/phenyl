# ADR-0011: A client that uses the Redux store to hold state (`createReduxPhenylClient`)

- Status: Implemented (Phase 3)
- Date: 2026-12-18
- Related: ADR-0008, ADR-0009, ADR-0010

## Context

Allow existing Redux apps to migrate screen by screen while using the `@phenyl/react` Hooks alongside (`migration.md` "Incremental migration from Redux"). Requirements:

1. The Redux store is the only place state is held. `connect` / react-redux's `useSelector` and the Hooks see the same LocalState.
2. Do not duplicate the synchronization logic. Operations go through the `MiddlewareHandler` (and the `SyncEngine` inside it) that the middleware creates per store.
3. Dispatch operations as Redux actions wherever possible (the same actions as when the app dispatches them directly pass through the middleware chain:
   middlewares before the phenyl middleware see the operation's action; middlewares after it, reducers and DevTools see the engine's write, `phenyl/assign`).
4. Provide `pushWithOutcome` / `deleteWithOutcome` / `resolveUnknown`, used by the Hooks `usePush` / `useDelete` / `useResolveUnknown`.
5. Do not change the existing action format, the return value of dispatch, or LocalState (additions only).

The problem is 2 and 4: the middleware creates a handler (engine) per store inside `applyMiddleware`, but there is no way to reach it from outside.
The `store` the middleware receives is Redux's `middlewareAPI` (a new `{ getState, dispatch }` object), which is different from the store the app holds.
Also, the outcome (`OperationOutcome`) is recorded per tag where the engine branched (`trackOutcome` / `takeOutcome`), and cannot be expressed through an action's return value
(the return value of dispatch is, as before, an action such as `phenyl/assign`, and cannot be changed).

## Decision

Add `createReduxPhenylClient<TM>(reduxStore, { storeKey })` (and `createRedux(...).connect(reduxStore)`, which returns the same thing) to `@phenyl/redux`.
The returned `ReduxPhenylClient<TM>` has the same public API as `PhenylClient` (it satisfies `PhenylReactClient<TM>`; type test).

### Reaching the engine: a probe action

On creation, the client does `reduxStore.dispatch` of an internal action `{ type: "phenyl/@@connect", payload: { storeKey, token } }` (`CONNECT_ACTION_TYPE`).
A phenyl middleware with the same `storeKey` does not pass it to `next`; it synchronously registers a `PhenylReduxConnection` (the `storeKey` and that store's engine's
`trackOutcome` / `takeOutcome`) in the registry under `token`, and also returns it as the return value of dispatch. A phenyl middleware with a different storeKey passes it to `next`.

- The registry is `globalThis[Symbol.for("phenyl.reduxConnectRegistry")]` (`token` → connection). The client opens the `token` before dispatching,
  and closes it when dispatch returns. Because a registry is used, even if a middleware before the phenyl middleware discards the return value of `next` (`a => { next(a) }`),
  or the return value becomes a Promise via `async` (`next => async a => next(a)`), the connection works as long as `next` is called synchronously.
- The payload contains only strings (no functions), so Redux Toolkit's `serializableCheck` does not warn (tested).
- With a middleware that delays `next` asynchronously (calls `next` after an `await`), there is no registration when dispatch returns. In that case client creation
  throws, stating the cause: "a middleware before the phenyl middleware did not pass `phenyl/@@connect` synchronously" (no asynchronous `connect` is
  provided, because the client passed to `PhenylProvider` must be creatable synchronously). A probe that arrives late is not registered under the closed `token`, nor passed to `next`.
- If the return value of dispatch is a connection (branded) with the same storeKey, the return value takes precedence over the registry. If a middleware before phenyl
  synchronously forwards the probe to another store that has a phenyl middleware with the same storeKey before passing it to `next` (`b.dispatch(a); return next(a)`),
  the other store's connection is registered first (with a first-wins registry alone, outcomes would be tracked in another engine and `*WithOutcome` would silently become `nothing`).
  If there is no return value and two or more different connections are registered under the same `token`, it throws as an "ambiguous connection".
- In environments where the registry slot on `globalThis` cannot be written (frozen globals, SES, etc.), the registry is not used and the connection is made from the return value alone (it does not fail with a TypeError).
- If there is neither a registration nor a return value (no phenyl middleware, a different storeKey, a preceding middleware delays `next` and returns nothing), it throws.
  The message also mentions the possibility of a delay (a batching enhancer, `setTimeout(next)`). Even if the connection succeeds, if `state[storeKey]` has no phenyl state
  (an object with `entities`) (e.g. the reducer was placed under another key), it throws at creation rather than at the first read.
- Connections are identified not by `instanceof` but by the brand `Symbol.for("phenyl.reduxConnection")` (even if `@phenyl/redux` is loaded twice,
  the registry and the brand are shared).
- A `storeKey` of `""` is treated as `"phenyl"`, as in the middleware (`options.storeKey || "phenyl"`).

Alternatives considered:

- A. A WeakMap from store → engine (registered when the middleware is applied). There is no identity that can serve as the key. `middlewareAPI` is not the store, and
  `middlewareAPI.getState` is the inner store's `getState`, but if an enhancer placed outside `applyMiddleware` replaces `getState`, they do not match (it depends on how the enhancers are composed).
- B. Create the client together with the middleware (`createRedux` also returns the client). The client would exist before the store is created, and
  when the result of one `createRedux` is applied to several stores (in tests etc.), it would not be determined which store's engine it is.
- C. A probe action (adopted). dispatch always goes through the middleware chain, so it does not depend on how the enhancers are composed. It does not reach middlewares after the phenyl middleware,
  reducers or DevTools (placed inside `applyMiddleware`). Middlewares placed before it (a logger etc.) see it once per client creation.

### Operations: dispatch the existing actions

The handles of `entity(name, id)` (`createEntityHandles`, a function in `@phenyl/client` shared with `PhenylClient`) and each client method
pass the conventional actions created by `ActionCreator` (`phenyl/commit` / `phenyl/push` / `phenyl/follow` / ...) to `reduxStore.dispatch`.
The action format (the tag, and `until: -1` for `push`) is the same as when the app dispatches `actions.push(...)` (tests compare the action sequences).
Methods resolve with `undefined` once the return value of dispatch (the engine's promise) settles (same as `PhenylClient`).
There was no action creator for `phenyl/patch`, so `ActionCreator.patch` was added.

### outcome: read from the engine by the action's tag

`pushWithOutcome` etc. create the action, call `connection.trackOutcome(tag)` with its tag, dispatch it, and after the promise settles
return `takeOutcome(tag)` (the same procedure as `PhenylClient.withOutcome`). The engine uses the action's tag as the request tag even via Redux, so
the outcome's `tag` matches both the tag of the dispatched action and `state.error.actionTag`. `trackOutcome` / `takeOutcome` were added to
`MiddlewareHandler` (the engine itself is not exposed).
For `resolveUnknown`, the existing `phenyl/resolveUnknown` action is enough.

### Subscription

- `getState()` is `reduxStore.getState()[storeKey]`. The reducer returns the same reference for non-phenyl actions, and `combineReducers` also keeps references.
- `subscribe(listener)` wraps Redux's `subscribe` and calls the listener only when the slice's reference differs from the one that subscription last saw (compared per subscription).
  It is not called for other reducers' actions.
- A handle's `subscribe` is called only when the reference of the Entity's info changes (the same implementation as `PhenylClient`). The Redux reducer uses the result of sp2's
  `update` as is, and does not reuse references of deep-equal parts as `createLocalStore` does (ADR-0008), but
  the info of Entities that were not written keeps its reference, so the Hooks' re-render decisions do not change.

## Consequences

- There is only one piece of synchronization logic: the middleware's engine. The client only creates actions and reads the slice.
- The existing action format, the return value of dispatch, LocalState and the reducer do not change (additions: `createReduxPhenylClient` / `ReduxPhenylClient` /
  `createRedux(...).connect` / `CONNECT_ACTION_TYPE` / `ActionCreator.patch` / the third argument `versionId` of `ActionCreator.setSession` / `MiddlewareHandler.trackOutcome` / `takeOutcome`,
  and `createEntityHandles` / `EntityHandleTarget` in `@phenyl/client`). `redux` is not made a runtime dependency (the store type is the structural `ReduxStoreLike`).
- Operations (`commit` / `push` / ... and their `*WithOutcome`) assume that middlewares before the phenyl middleware pass the action, with its tag, to `next`,
  and return the return value of `next` (the operation's Promise) (redux-thunk / redux-saga / redux-logger do). If there is a middleware that discards the return value,
  the connection works, but operations resolve before they complete, and the outcome of `*WithOutcome` becomes `nothing`. The same applies to middlewares that discard or replace actions.
  An enhancer that wraps `dispatch` outside `applyMiddleware` must also return the return value of the inner `dispatch`.
- Middlewares before the phenyl middleware see `phenyl/@@connect` once per client creation (it shows up in logs). It does not reach reducers.
- The `@phenyl/react` tests (`modules/react/test`) are run with both `createClient` and the Redux-backed client
  (`vitest.redux.config.mts`, also on React 18). Redux-specific properties (no re-render on other reducers' actions (because the references of the slice and of the Entity's info are kept; that `client.subscribe` does not call
  the listener cannot be observed from the Hooks, so it is checked by the adapter's unit tests), seeing the same state as components that read Redux directly,
  the actions `usePush` dispatches and the outcome's tag) are in `redux-backed.test.tsx`; the adapter's unit tests are in
  `modules/redux/test/spec/redux-client.test.ts`.
- If two phenyl middlewares with the same storeKey are applied to one store, the client connects to the earlier one (such a configuration is not expected).
