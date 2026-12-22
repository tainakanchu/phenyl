# Target architecture

This document defines the structure of Phenyl after the overhaul. It clearly distinguishes what is **implemented** from what is **planned (not implemented)**.
For the current structure see `current-architecture.md`; for the details of the synchronization rules see `synchronization.md`.

| Symbol | Meaning |
|---|---|
| ✅ | Implemented (this repository contains code and tests for it) |
| 🚧 | Design only (not implemented) |

## 1. Layers

```mermaid
graph TD
  subgraph Shared
    sp2[sp2<br/>update operators]
    interfaces["@phenylene/interfaces<br/>TypeMap / wire types"]
  end
  subgraph Client side
    core["✅ @phenylene/sync-core<br/>pure transitions"]
    engine["✅ @phenylene/sync-client SyncEngine<br/>per-entity queue / side effects"]
    store["✅ Store interface<br/>createLocalStore"]
    client["✅ createClient / entity()"]
    react["✅ @phenylene/react hooks"]
    devtools["✅ @phenylene/devtools<br/>recorder / DevTools bridge"]
    redux["@phenylene/redux<br/>(adapter)"]
    transport["🚧 Transport<br/>HTTP / WS / in-memory"]
  end
  subgraph Server side
    restapi["@phenylene/rest-api"]
    central["@phenylene/central-state"]
    db["memory-db / mongodb"]
  end

  core --> sp2
  engine --> core
  engine --> store
  engine --> transport
  client --> engine
  react --> client
  devtools --> client
  redux --> engine
  transport --> interfaces
  restapi --> central --> db
  central --> sp2
```

Rules for the direction of dependencies:

1. `sync-core` depends on nothing except `sp2` and `fast-deep-equal` (it does not depend on Redux / React / HTTP / `@phenylene/interfaces`).
2. Side effects (communication, time, ID generation, persistence) exist only in the `sync engine` layer and above.
3. Redux / React are adapters and contain no synchronization rules.

## 2. Core (✅ partly implemented in Phase 1)

A set of pure functions over the synchronization state of one Entity.

```ts
type EntitySyncState<E> = {
  origin: E                     // state confirmed by the server (as of versionId)
  versionId: string | null | undefined
  commits: GeneralUpdateOperation[] // unconfirmed local operations (ordered)
  head: E | null                // update(origin, ...commits); null if commits is empty (legacy convention)
  commitIds?: string[]          // Operation IDs of commits (same length and order; ADR-0007)
}
```

This is structurally identical to the existing `LocalEntityInfo`, so it can work directly on the Redux LocalState.

| Function | Role |
|---|---|
| `follow` | Initializes the state with an Entity fetched from the server |
| `commit` | Stacks a local operation (the operation ID is taken as an argument) |
| `planPush` | Decides the operations (and IDs) to push and the `baseVersionId` at send time |
| `applyPushResult` | Applies a push response (removes only the commits that were confirmed; matches by ID if IDs exist) |
| `applyPullResult` | Applies a pull response (re-applies the unconfirmed commits) |
| `applyVersionDiff` | Applies a VersionDiff from WebSocket or similar |

Each function takes "what was sent at send time" as an argument and checks it against the state at the time the response arrives (ADR-0002, ADR-0003).

### On the `transition(state, event)` in the prompt draft

Unifying everything into a single `transition(state, event)` is done in the Phase 2 sync engine.
In Phase 1, keeping the functions separate makes testing and reading easier, and the event union is expected to be a thin layer
on the engine side that just dispatches to these functions.

## 3. Sync Engine (✅ extracted in Phase 2; partly 🚧)

The layer that performs side effects using Core. Responsibilities:

- **Serializing communication for the same Entity** (push / pull / delete run in order on a per-entity queue).
  Local commits are reflected immediately, independently of the queue.
- Keeping the send snapshot (`baseVersionId`, the operations sent) and checking it against the response.
- Automatic pull upon `needsPull`.
- Managing the session generation (session epoch): advance the generation on logout / reset and discard responses from older generations.
- ✅ A push that timed out is treated as "result unknown" (opt-in `requestTimeoutMs`, ADR-0009). The commits are kept, but they are not resent until a late response arrives or the Entity is followed again.
  ✅ Confirming an unknown result and idempotent resending are in Phase 6 (ADR-0012): with a server that deduplicates, the commits are resent with the same operation ID and confirmed.
- ✅ Conflict classification and notification (Phase 6, ADR-0015): the engine classifies results it already observes (push / pull responses and failures, VersionDiffs), and
  delivers `samePath` (overlapping change paths; echoes of its own operations are excluded) / `rebased` / `deleted` / `unauthorized` / `invalid` / `unknown` events
  right after the corresponding write (`onSyncEvent`). Current conflicts are kept in memory per Entity (`getConflicts` / `subscribeConflicts`; no LocalState or actions are added).
  It does not pick a winner (no LWW): the order in which the server received the operations is the result. Computing paths, overlaps and classification is done by pure functions in sync-core (`changedPaths` / `overlappingPaths` / `classifyRebase`).
- ✅ Observation for development (Phase 6, ADR-0016): `onDevtoolsEvent` / `getDevtoolsSnapshot` deliver events for operations that waited on the queue, request sending and results, timeouts,
  lineage updates, unknown-result blocks, confirmed IDs, outcomes and conflicts. This is observation only and does not change requests, writes or timing
  (nothing is created if there is no listener; no await is added to the engine's flow, and events are delivered at points where the engine is not reading the state).
  Session IDs and credentials are not included; bodies and operations appear only under `data`. The user-facing tool is `@phenylene/devtools` (§6).

Implementation (Phase 2): the synchronization logic that was in `MiddlewareHandler` of `@phenylene/redux` was moved, without changing behavior,
into `SyncEngine<TM, W>` of `@phenylene/sync-client`. The Redux middleware is a thin adapter that calls it,
and the synchronization logic is not duplicated.

```ts
type SyncTransport<TM> = Pick<RestApiClient<TM>, "push" | "pull" | "login" | "logout" | "delete">
interface SyncWriter<W> {
  apply(ops: GeneralUpdateOperation[]): W // updates the state synchronously (called even with an empty array; whether to notify is up to the Store: ADR-0008)
  reset(): W
}
new SyncEngine<TM, W>({ transport, getState, writer })
```

- Each engine operation takes a payload (and the network request tag) rather than an action, and returns the `writer`'s return value
  `W` as is (in Redux, the `phenyl/assign` / `phenyl/reset` action).
- A push with nothing to send returns the return value of `notPushed()` from `push(payload, tag, notPushed)`
  (the Redux adapter passes the original `phenyl/push` action to `next`). The application's own
  reset is `reset(write)`, which discards the lineage and then calls `write()`.
- The rule of not putting an await between reading the state and writing it, the per-entity queue, and the lineage / epoch rules are
  the same as before the move (`synchronization.md` §3, §7).
- The only session boundaries are logout / reset (setSession / login are not boundaries; see `synchronization.md`).
- `LocalStateUpdater` / `LocalStateFinder` also moved to `@phenylene/sync-client`, and `@phenylene/redux` re-exports them with the same API.

## 4. Store (✅ Phase 2; the client that keeps its state in a Redux store is ✅ Phase 3)

```ts
interface Store<S> {
  getState(): S
  subscribe(listener: () => void): () => void
}

// ✅ Standalone Store the engine writes to (createLocalStore in @phenylene/sync-client)
interface LocalStore<TM> extends Store<LocalStateOf<TM>> {
  apply(ops: GeneralUpdateOperation[]): LocalStateOf<TM> // sp2 update, synchronous
  reset(): LocalStateOf<TM>
}
```

- The write entry point is `apply(ops)` with sp2 operations, not `setState(updater)` (ADR-0008). The engine's writes
  go through the same operations and the same `update` in Redux (`phenyl/assign` → `update` in the reducer) and in the standalone Store.
  `createInitialState` is also placed in `@phenylene/sync-client`, and `@phenylene/redux` re-exports it.
- ✅ Compatible with `useSyncExternalStore`: `getState` returns the same reference for the same state.
- ✅ Writes are synchronous, and listeners are called after the state is set. A write with no change (no operations, or a result that is deep equal) keeps
  the same reference and does not notify. Parts that were not written keep their references (structural sharing: for parts of the sp2 result that are deep equal, the previous reference is reused).
- ✅ Re-entrant writes from listeners are allowed. Notification does not recurse; if there is a change during notification, all listeners are run through once more (no missed notifications, and no stack is consumed as long as the loop terminates).
  A listener that writes a change every time never lets notification end (infinite loop; the same as a Redux subscriber that dispatches every time).
- ✅ Listener exceptions are not propagated to the writer: even if a listener throws, the remaining listeners and subsequent rounds continue (all listeners see the final state),
  and `apply` / `reset` return normally. After notification ends, the exceptions are passed, in the order they were thrown, to `onListenerError` (`createLocalStore(initial, { onListenerError })`).
  The default (`reportListenerError`) is `console.error` (not fatal in any runtime).
  `globalThis.reportError` is the standard non-fatal reporting mechanism in browsers, but in test environments (jsdom / happy-dom on vitest, etc.)
  it can be treated as a test failure, and its handling in React Native and elsewhere depends on the environment, so it is the opt-in `reportListenerErrorToHost`
  (`console.error` if `reportError` does not exist).
  The previous default (rethrow asynchronously with `queueMicrotask`) ends the process via `uncaughtException` in Node and is also fatal in React Native release builds, so
  it is exported as the opt-in `rethrowListenerError` (`setTimeout` in environments without `queueMicrotask`).
  Exceptions thrown by `onListenerError` itself are also not propagated to the writer; they are reported with `reportListenerError` together with the original listener exception, and processing of the remaining exceptions continues.
  The reason is that the engine writes in the middle of an operation,
  and an operation whose write has already been applied (`client.commit()` etc.) must not reject because of a listener exception. Through Redux,
  Redux's own contract applies (subscriber exceptions propagate to `dispatch`) and this has not been changed. The engine distinguishes write exceptions between "after applied" (the write's own effect,
  i.e. the increase or decrease of network request tags, remains in the state) and "before applied"; for an exception after applied, it continues the operation, does not record it in `state.error`, and rejects with that exception after the operation ends (synchronization.md §7).
- ✅ `reset()` goes back to `createInitialState()` (an empty LocalState), not to the `initial` of `createLocalStore(initial)`.
- ✅ Per-Entity subscription is `subscribe` + reference comparison (`client.entity(name, id).subscribe` calls back only when the info reference changes). A dedicated subscription tree is not built until it is needed.
  `client.entity(name, id)` returns the same handle for the same Entity (so `subscribe` etc. are referentially stable).
- ✅ During the Redux compatibility period, use the client that keeps its only state in the Redux store (`createReduxPhenylClient`, §7, ADR-0011).
  `getState` is the phenyl slice (`reduxStore.getState()[storeKey]`), and `subscribe` notifies only when the slice reference changes.
  The new Hooks and the existing `connect` / `useSelector` see the same state.

- ✅ Persistence (ADR-0014): only `entities` (excluding `head`), `unreachedCommits` and, if chosen, `session` are persisted.
  `toPersistedState(state, { session })` creates a versioned snapshot (`{ format: 1, state }`), and `restoreLocalState(snapshot)` validates it and
  turns it back into a `LocalState` (pure and does not throw; `network` is the initial value, no `error`, `head` is recomputed, broken parts are dropped and recorded in a report).
  `createPersistence({ adapter, store, session, throttleMs })` subscribes to the Store and saves only when the durable part changes, throttled and one save at a time
  (does not block writes, last write wins, `flush()`). The application provides the adapter (`load` / `save` / `clear?`) (an example is in the client README).

## 5. Client / Transport (✅ client API and Transport)

```ts
const client = createClient<TypeMap>({ transport: phenylHttpClient, store: createLocalStore<TypeMap>() })
const user = client.entity('user', userId)
await user.pull()
user.commit({ $set: { name: 'Alice' } })
await user.push()
```

- ✅ `createClient` just has the same `SyncEngine` as the Redux adapter write into `createLocalStore`, and contains no synchronization logic.
  Its methods take the engine's operations (the same set as the Redux actions) as payloads, and tags are generated internally. The return value is a `Promise<void>` that resolves when the operation completes (`W` is not exposed).
- ✅ Of the synchronization reliability scenarios (`modules/redux/test/spec/sync-reliability*.test.ts`, 118 cases), 116 are run both through Redux and
  through `createClient` + `createLocalStore`, verifying that the final LocalState, server state and sequence of sent requests match
  (`it` in `modules/redux/test/sync-helper.ts`. Both paths are always run to the end, and all failing paths are reported.
  id / versionId / tag are normalized to placeholders in order of appearance, only for values collected from known positions).
  Verification of operation return values is split per path with `expectAssignResult` / `expectResolvedResult`
  (Redux resolves with an action such as `phenyl/assign`, `createClient` resolves with `undefined`).
  The remaining 2 cases run through Redux only (`itReduxOnly`): one that uses `phenyl/replace` (the client has no equivalent operation), and
  one that checks that a queued empty push resolves with the very action that was dispatched (`next(action)`).
  The server and a controllable transport are in `modules/client/test/sync-env.ts`, and the tests of both packages use them.
- ✅ The Transport is `SyncTransport<TM>`, a subset of the existing `RestApiClient<TM>` (push / pull / login / logout / delete). Compatibility with existing REST API servers has the highest priority.
  - `PhenylHttpClient` (`@phenylene/http-client`) satisfies `SyncTransport` as is (type test in `modules/redux/test/integration/transport-equivalence.test.ts`).
  - ✅ `createInMemoryTransport(restApi, { latencyMs })` (`@phenylene/sync-client/in-memory`; for tests and offline demos): delivers to a `PhenylRestApi` in the same process with the same encoding as HTTP
    (`encodeRequest` of `@phenylene/http-rules` → JSON round trip → `ServerLogic` → `decodeResponse`). Values that cannot become JSON and server errors take the same shape as over HTTP.
    The same scenarios are run with `PhenylHttpClient` + a real HTTP server, verifying that results, errors and server state match (same test).
  - ✅ Opt-in request timeout `requestTimeoutMs` (engine / `createClient` / `createRedux`). It removes the head-of-line blocking caused by requests that never get a response.
    A push timeout is not a "send failure" but "result unknown": the commits are kept, not put in `unreachedCommits`, and the Entity is not pushed until the late response is processed (or the Entity is followed again).
    A late response goes through the same processing as an in-time response. A pull timeout is simply a failure (ADR-0009).
- ✅ Recovery after restart / from offline (ADR-0014): `client.resume()` sends all Entities that have commits with a normal push (including commits that were in flight.
  With IDs if there are trusted IDs; applied once with a server that deduplicates, while H7 remains with an old server). `resumeOnOnline` calls it from `online()`.
  `createPersistedClient` combines load → restore → client → start saving (it rejects, without overwriting, a snapshot it cannot read).
- WebSocket is treated as the path for receiving VersionDiffs. The current VersionDiff does not include `operation` for push / id update, so
  the basic approach is to treat it on receipt as "a trigger to pull" (see `synchronization.md`).
  ✅ `subscribeVersionDiffs(source, client | engine, { pullOnNeedsPull, onError })`: feeds diffs from a `VersionDiffSubscriber` (`PhenylWebSocketClient` etc.) into `patch`, and,
  opt-in, pulls Entities whose diff could not be applied and whose versionId is still behind (merged per Entity).
- ✅ Conflict notification and resolution helpers (ADR-0015): `onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict`, `keepLocal` / `discardLocal` / `retryPush`
  (combinations of existing operations; the Redux-backed client has the same API and reads the events of the middleware's engine).

## 6. React Integration (✅ Phase 4 `@phenylene/react`; use through the Redux-backed client is also ✅ Phase 3)

```tsx
const { PhenylProvider, useEntity, useQuery } = createPhenylHooks<TypeMap, PhenylClient<TypeMap>>()
const user = useEntity('user', userId)          // subscription only
useQuery(c => fetchAndFollow(c, userId), [userId]) // fetching is explicit
if (!user.data) return <Loading />
<TextInput value={user.data.name} onChangeText={name => user.commit({ $set: { name } })} onBlur={() => user.push()} />
```

- ✅ Subscription (no communication): `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`. All use `useSyncExternalStore`.
  `useEntity` uses `subscribe` / `info` of the `client.entity(name, id)` handle (the same handle for the same Entity), and re-renders only when the reference of that Entity's info changes.
  The selector hooks cache the snapshot per state reference and return the previous reference if the result is `isEqual` (`useEntities` returns a structurally shared array).
- ✅ Communication (explicit): `useQuery(fn, deps)` (runs inside an effect and discards results of old runs; the result is derived keyed by the current `deps`, and results for previous `deps` are not shown) /
  `useCommand(fn)` (`[run, state]`; `run` does not reject). The client's push / delete / login do not reject on failure but record it in `state.error`, so
  even when wrapped in `useCommand`, a failure becomes `success`. Per-call success or failure is given by `usePush` / `useDelete` (the results of the client's `pushWithOutcome` / `deleteWithOutcome`: ADR-0010). An Entity with an unknown result is resolved explicitly with `useResolveUnknown` (ADR-0009).
  Conflicts are subscribed to with `useConflicts(entityName?, id?)` (ADR-0015).
  Because `SyncTransport` has no find / customQuery and the client does not expose its transport, `fn` is a user function that receives the client.
- ✅ The Hooks depend only on `PhenylReactClient<TM>` (`getState` / `subscribe` / `entity`) (ADR-0010). `PhenylClient` satisfies it,
  and `ReduxPhenylClient`, which keeps its state in a Redux store (§7, ADR-0011), also satisfies it and has the same public API as `PhenylClient` (`*WithOutcome` / `resolveUnknown`).
  The Hooks tests run with both clients (`modules/react/vitest.redux.config.mts`).
- ✅ `createPhenylHooks<TM, C>()` checks Entity names and infers Entity types (with type tests).
- ✅ React Native compatible: `src` does not use DOM APIs / `react-dom` (checked by a build without DOM types, oxlint and tests). Verification on real devices is 🚧.
- ✅ Tests run on both React 18 and 19 (`modules/react-react18`).
- ✅ DevTools (`@phenylene/devtools`, ADR-0016): `createSyncRecorder` (a timeline of engine events and the per-Entity synchronization state, with formatted export),
  `connectReduxDevtools` (view a `createClient` app in the Redux DevTools extension; read-only), `usePhenylDevtools` (`@phenylene/devtools/react`, works with RN),
  and `PhenylDevtoolsPanel` for the web (`@phenylene/devtools/web`). React is an optional peer, and the main entry does not load React.
- Separating subscription from fetching keeps the behavior simple when offline and when used together with Redux.

## 7. Redux compatibility (started in Phase 1, completed in Phase 3)

- The public API name is `createRedux` (an alias export of the internal implementation `createPhenylRedux`; see `modules/redux/src/index.ts` and `compatibility.md`).
- Phase 1: the middleware was changed to use `sync-core` for computation (✅). The action format, dispatch return values and LocalState format are kept.
- Phase 3: make the middleware a thin adapter on top of the sync engine (✅ `SyncEngine` was extracted in Phase 2, and the middleware now only dispatches actions).
- ✅ Phase 3: a client that keeps its state in a Redux store (ADR-0011).

```tsx
const phenylRedux = createRedux<TypeMap>({ client: httpClient })
const store = createStore(combineReducers({ phenyl: phenylRedux.reducer, ...others }), applyMiddleware(phenylRedux.middleware))
const client = phenylRedux.connect(store) // = createReduxPhenylClient<TypeMap>(store, { storeKey: "phenyl" })
<Provider store={store}><PhenylProvider client={client}>...</PhenylProvider></Provider>
```

  - The only synchronization logic is the engine that the middleware holds per store. The client's operations (`entity(...).commit` / `push` / `pushWithOutcome` / ...)
    `store.dispatch` the existing `ActionCreator` actions. Middleware before the phenyl middleware (a logger etc.) sees `phenyl/commit` / `phenyl/push`,
    and middleware after it, the reducer (and DevTools placed inside `applyMiddleware`) see the engine's write `phenyl/assign`. Both see the same sequence of actions as when dispatching directly (compared in tests).
  - On creation, the client dispatches the internal action `phenyl/@@connect`; the phenyl middleware with the same storeKey does not pass it to `next`, and
    returns the outcome tracking (`trackOutcome` / `takeOutcome`) of that store's engine. `*WithOutcome` tracks the action's tag before dispatching and reads the outcome after completion.
  - `getState` / `subscribe` are as in §4. Entity handles use the same `createEntityHandles` (`@phenylene/sync-client`) as `PhenylClient`.
  - The existing action format, dispatch return values, LocalState and reducer do not change (additions only).

## 8. Server (🟡 Phase 5)

Existing concepts (EntityDefinition, UserDefinition, CustomQuery, CustomCommand, FunctionalGroup, Authorization, VersionDiff) are kept.
Authorization and validation remain the server's responsibility. The Phase 6 protocol extension (operation ID) comes with server-side deduplication (✅ ADR-0012: `PushCommand.operationIds`, `_PhenylMeta.versions[].opId`).

- **The wire protocol is pinned by golden tests** (`modules/express/test/wire-protocol.golden.test.ts`, expected values in `wire-protocol/expected.ts`).
  The 3 fronts (the 2 express middlewares and `@phenylene/http-server`) return the same `PhenylRestApi` response with the same status and body
  (headers differ: express adds `charset=utf-8` to content-type). A change in expected values is a change in the wire, and a row is added to `migration.md`.
- Layers: front (HTTP ↔ `EncodedHttpRequest`) → `http-rules` (decode / encode, `getStatusCode`) → `PhenylRestApi` (session → executor's
  authorize → normalize → validate → `DefinitionExecutor#run`; failures get `detail.writeResult`, ADR-0009) → `PhenylEntityClient`
  (adding / removing `_PhenylMeta`, writing a push atomically, ADR-0022) → `DbClient` (memory-db / mongodb). Decode failures never reach `PhenylRestApi` and
  become errors without `writeResult`.
- `_PhenylMeta` is server-internal information and is not included in responses (`hasEntity: 1` fixed by D9). A version's `op` is exactly the operation that was pushed
  (server-internal operations such as releasing the lock are not included; D36. For versions saved before the fix, they are removed when read). The storage format (the latest 100 entries, JSON strings) does not change.
- A push with multiple operations creates one version per operation (merging them into 1 version would change the meaning of stored data, so this is to be considered together with operation IDs in Phase 6).

## 9. Review of the prompt (initial design draft)

| Topic | Finding | Response |
|---|---|---|
| Return value of `createRedux` | Matches the `{ actions, reducer, middleware }` in the request document's example. However, the README example puts the reducer at the root of the store, which does not work because the middleware reads `getState()[storeKey]` | Define compatibility assuming `combineReducers({ phenyl: reducer })` |
| WebSocket VersionDiff | VersionDiffs from push / id update have no `operation` | Treat VersionDiff as a trigger to pull |
| Avoiding Last Write Wins | The current server does not detect conflicts by versionId and always applies the received operations to the latest Entity (server-side rebase). The client alone cannot enforce handling of "same-property conflicts" | On the client, go as far as **detecting and notifying** conflicts at rebase time. Conflict resolution involving rejection is treated as a protocol extension (Phase 6) |
| Preventing double application | "Resending after a lost response" cannot be determined with the current protocol | State the constraint explicitly (ADR-0004) and expose the result-unknown state in the API |
| Placing Operation ID in Phase 6 | It affects Core's internal representation, so client-internal IDs (not put on the wire) should be introduced in Phase 2 | Roadmap revised |
| Unifying into `transition(state, event)` | Using an event union from Phase 1 makes verifying Redux compatibility hard | Extract per function and unify on the engine side |
| Per-Entity subscription in the Store | Building a dedicated subscription mechanism from the start is overkill | Start with selector + reference comparison, and optimize after measuring |
| Toolchain overhaul | Doing it at the same time makes verifying diffs hard | Separate it (ADR-0005) |
| Conflicts between WebSocket and HTTP | Most current VersionDiffs have no `operation`, so they cannot be "applied" | Treat VersionDiff as a trigger to pull |
