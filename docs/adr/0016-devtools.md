# ADR-0016: Sync DevTools (observation events and `@phenyl/devtools`)

- Status: Implemented (Phase 6)
- Date: 2026-12-19
- Related: ADR-0009 (unknown push / delete results), ADR-0011 (Redux-backed client), ADR-0012 (deduplication by operation ID),
  ADR-0014 (persistence), ADR-0015 (conflict classification and notification)

## Context

Synchronization behaviour (which operation waited in an Entity's queue, which request was sent when and what it returned, timeouts, unknown-result blocks,
responses discarded due to lineage renewal, deduplication) is inside the engine; what app developers could see was only LocalState, `state.error`,
`*WithOutcome` and `onSyncEvent`. Apps using Redux can see `phenyl/*` actions in Redux DevTools, but
actions are not per request (one `phenyl/push` includes the push, the catch-up pull and the writes). Apps using `createClient` have
no Redux store, so they see nothing.

Requirements:

- Per-request events can be observed with both `createClient` and the Redux-backed client (`createReduxPhenylClient`).
- Observation does not change behaviour (the same requests, writes, actions and timing). The cost when unused is close to zero.
- Session IDs, credentials and Entity bodies are not recorded by default.
- Usable on React Native too (no dependency on the DOM). No added UI dependencies.

## Decision

### The engine's observation channel (`onDevtoolsEvent`, additive only)

`SyncEngine` gets a `DevtoolsHub`, exposed via `PhenylClient.onDevtoolsEvent(listener)` / `getDevtoolsSnapshot()`.
The Redux-backed client reads the one in the middleware's engine (an optional member of the connection; with an old `@phenyl/redux` middleware
nothing arrives and the snapshot is empty). Events (`DevtoolsEvent`):

| `type` | Content | Where it is emitted |
|---|---|---|
| `operation` (`start` / `run` / `end`) | Communication operations that go into an Entity's queue (push, commitAndPush, pushAndCommit, each repush entry, pull, delete, resolveUnknown). `queued` on `start` says whether it waits for a preceding operation; `failed` on `end` says whether the promise rejected | Enqueueing, task start, the queue's `finally` |
| `request` (`sent` / `settled` / `timeout`) | Transport calls (push / pull / delete / login / logout). `sent`: `baseVersionId`, the push's operation count, operation IDs, whether IDs were put on the wire. `settled`: success or failure, the formatted error (including the `writeResult` marker), the shape of the result (`hasEntity`, operation count, `versionId`, `appliedOperationIds` / `duplicateOperationIds`). `timeout`: `requestTimeoutMs` | The transport call, and the settling of its promise |
| `lineage` | Renewal of an Entity's lineage (without `entityName`, everything: logout / reset) | `Lineages` |
| `unknownBlock` (`set` / `cleared`) | Registration and removal of unknown push / delete results (`resolvedByResend`: confirmed by a re-send) | `UnknownPushes` |
| `registry` | Recording of operation IDs known to have been applied by the server (ADR-0007) | `recordConfirmed` |
| `outcome` | The outcome of an operation (including untracked tags) | `report` |
| `sync` | The events of ADR-0015 (put into the same ordered stream) | `SyncEventHub` |
| `transaction` (`applied` / `aborted`) | A local transaction's batch (ADR-0020): its commits (entity, operation ID), `reason` and `error` when refused, the operations only under `data`. Added later by ADR-0020 | `SyncEngine.commitBatch` |

`getDevtoolsSnapshot()` is a read-only copy of the engine's in-memory records (unknown-result blocks, pushes being sent, the proof of deduplication).
Blocks are not in LocalState, so per-Entity status is built from this copy rather than from the event history (which can drop out of the ring buffer, and a recorder attached later knows nothing of the past).

Persistence (ADR-0014) is outside the engine, so an optional `onDevtoolsEvent` (`start` / `done` / `failed` of `save` / `clear`) is added to the return value of `createPersistence`.
Restore happens before the client exists, so a `RestoreReport` is passed to the recorder (`recordRestore`).

### Not changing behaviour (timing)

- When there is no listener, the engine does not build events and does not read the time (it checks `active` before building). Transport calls are
  unchanged, and the queue is `entityQueue.run` unchanged.
- The engine does not deal with time (the recorder computes durations with its own clock, from the difference between `sent` and `settled`).
- No awaits, `.then`s or writes are added to the engine's flow. A request's `settled` is observed with a reaction attached to the transport's promise as **a separate branch**,
  and the promise the engine awaits is the transport's own. An operation's `end` is called from the queue's existing `finally`.
  The separate branch is attached with `Promise.prototype.then`, catches all exceptions inside, and also `.catch`es the end of the branch, so it creates no
  unhandled rejections. If the transport returns **a thenable that is not a native promise** or **a subclass of `Promise`**, no branch is attached
  (calling `then` on a lazily evaluated thenable could start the request again. With a subclass, `Promise.prototype.then` creates the derived promise with
  the subclass's constructor (species), so a lazily evaluated subclass could start the request again, or, if its constructor does not call the executor,
  throw. A subclass that overrides `then` may itself never settle): such requests have no `settled`
  (only `sent` and timeouts). Branches are attached only to instances of `Promise` itself (whose prototype is `Promise.prototype`).
- Instrumentation (building events, summarizing errors, summarizing results) does not let exceptions into the engine: the summaries are total functions (they do not throw even on
  null-prototype errors or getters that throw), and each instrumentation point catches and reports to `onSyncListenerError`.
  Tests confirm that the presence of a listener does not change operation results, `state.error`, or the number of ticks until promises settle.
- Events are queued and delivered at points where the engine holds no state it has read: right after a write (the same `finally` of `writer` as in ADR-0015),
  at the end of an operation, at the settling of a request, and otherwise in the event's own microtask. A listener never runs
  between the engine's read and write (and so never starts another operation there). Persistence events are likewise delivered in a microtask (even if a listener
  calls `flush()` during a save, the adapter is not called concurrently).
- Listener exceptions are reported to `onSyncListenerError` (default `console.error`), and the operation continues.

This is demonstrated by tests: the `@phenyl/redux` sync scenarios (sync-reliability, comparing both front-ends) and the random differential tests
(fast-check) are run with a recorder attached to every client front-end (and the other with a listener that throws, a recorder subscriber and
the Redux DevTools extension attached), and the final LocalState, server state and request sequence (in the differential tests, the state at each step)
are checked to match **the uninstrumented Redux path** (`modules/devtools/test/harness-*.test.ts`,
`differential-with-recorder.test.ts`). These do not use `requestTimeoutMs`, so timed-out push / pull / delete and
late responses are checked by a separate test that compares the result of each step with and without a recorder (`timeouts-with-recorder.test.ts`).
A change that inserts one extra microtask into queued operations was detected by the sync scenario comparison (confirmed; the random differential tests
did not fail with this change).

### Privacy

- Engine events **do not include** session IDs, the login command (credentials), or the results of login / logout. Errors are
  `SyncErrorSummary` (`type` / `at` / `message` / `writeResult`; no stack or `detail`).
- The text of an error's `message` (which may quote server or app data) is kept by the recorder only with `includeData`. By default only
  `type` / `at` / `writeResult` / `actionTag` and `kind`, the library's own classification of its errors (`pushResultUnknown` /
  `deleteResultUnknown` / `pushResultWriteUnknown` / `followUpPull` / `requestTimeout` / `validationFailed`; determined by known message
  prefixes) are kept (`RecordedErrorSummary`; in all request, outcome, persistence and sync events, in `getState().error`, and in
  `export()`). The raw listener (`onDevtoolsEvent`) receives the engine's `SyncErrorSummary` as is.
- Entity bodies and operations are placed only under `data` (as references; raw listeners handle them themselves).
- `createSyncRecorder` discards `data` by default, and keeps it, copied via JSON, only with `includeData: true`. It also formats LocalState
  (`SanitizedLocalState`: versionId, commit count, operation IDs, the number of unreachedCommits, the number of requests in flight, whether online,
  `type` / `at` / `actionTag` / `kind` of `state.error` (`message` only with `includeData`), whether there is a session. Bodies (origin / head / commits) only
  with `includeData`). `getState()` is computed only once per LocalState (the same object for the same LocalState).
  Session IDs are not kept even with `includeData`. The `issues[].dropped` of a restore (which may contain bodies or sessions) are not recorded, and
  `problem` (which may contain error messages about the data) is recorded only with `includeData` (by default only `path`).
- Exceptions from recorder subscribers and from the Redux DevTools extension are only reported (`reportListenerError`), not thrown to the client (a Redux store
  throws subscriber exceptions from `dispatch`, which would make the engine's write fail).
- Sending to Redux DevTools, the web panel and `export()` all use the recorder's formatted values.

### `@phenyl/devtools`

A new package intended to be installed as a devDependency. Nothing runs unless the app calls it (`sideEffects: false`; importing it alone
subscribes to nothing). Its dependency is `@phenyl/client` (types, and runtime imports: `reportListenerError` and error predicates such as
`isPushResultUnknownError`), and React is an optional peer.

| entry | Content | Environment |
|---|---|---|
| `@phenyl/devtools` | `createSyncRecorder(client, { limit, includeData, persistence, restoreReport, now })`: a ring-buffer timeline (`getEvents`, the same frozen array until it changes), per-Entity sync status (`getEntities`: versionId, commit count, unreachedCommits, sending, unknown-result blocks, conflicts), `subscribe` / `clear` / `export()` (`format: 1`) / `dispose`. `connectReduxDevtools(client, { name })` | Does not load React. No DOM dependency (RN and Node OK) |
| `@phenyl/devtools/react` | `usePhenylDevtools(recorder)`: the timeline and Entity status (`useSyncExternalStore`). For in-app debug screens | No DOM dependency (RN OK) |
| `@phenyl/devtools/web` | `<PhenylDevtoolsPanel recorder />`: a table of Entity status and recent events. No styling dependency | react-dom only |

The `export()` format (`format: 1`): `{ format, exportedAt, limit, includeData, droppedCount, events, entities, state, snapshot }`.
Each element of `events` is the event plus `seq` (recording order; not reset by `clear`), `time`, `durationMs` (for `settled` / `timeout` of a request, and `end` of an operation)
and `waitedMs` (for `run` of an operation: time spent waiting in the queue). When the format changes, `format` is bumped.

### Redux DevTools

- Apps using `createClient`: `connectReduxDevtools(client, { name })` connects to the Redux DevTools extension (the global
  `__REDUX_DEVTOOLS_EXTENSION__`, or the `extension` option), and sends each recorder event as a
  `phenyl/devtools/<type>[/<method>][/<phase>]` action, and LocalState changes as `phenyl/devtools/state`,
  together with the formatted LocalState. If there is no extension, it does nothing (`connected: false`; safe on RN, Node and in production).
  The extension's `connect` is called before the recorder is created; if it throws (reported) or does not return a connection, the result is also `connected: false`, and
  nothing is created or subscribed.
  The global is referenced in only one place, guarded by typeof.
- **Read-only**: time travel (jump / skip / reorder), import, dispatch and persist are disabled, and messages from the extension are
  not subscribed to (they are ignored), because the engine's state (queues, lineage, blocks) cannot be rewound.
- Redux apps: the store's DevTools already show `phenyl/*` actions. To add per-request events,
  call `connectReduxDevtools` on `createReduxPhenylClient(store)` (shown as a separate instance), or
  dispatch the app's own actions inside `onDevtoolsEvent` (phenyl does not dispatch actions for events: same as ADR-0015).

## Consequences

- Additive only: the wire protocol, LocalState, the Redux actions, `state.error` and outcomes do not change. `Persistence.onDevtoolsEvent` is
  an optional member of the interface (custom `Persistence` implementations still type-check as they are).
- Events are kept only in in-process memory. `export()` is taken out explicitly by the user.
- A request's `settled` may be delivered before the engine processes the response (it records the arrival of the response). The result of processing is visible from the subsequent
  `outcome` / `registry` / `unknownBlock` / `sync` events and LocalState.
- Late responses to timed-out requests are also recorded as `settled` (after `timeout`).
- No `settled` is recorded for requests of a transport that returns anything other than a native `Promise` instance: neither other thenables nor subclasses of `Promise` (including lazily evaluated ones).
- Raw listeners (`onDevtoolsEvent`) receive `data` by reference. Copy it if you keep it (the recorder copies).
- Internal catch-up and verification pulls also appear as `request`s (`operation` is per public operation).
