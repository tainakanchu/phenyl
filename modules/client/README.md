# @phenylene/sync-client

A framework-independent client that synchronizes a local state (`LocalState`) with a Phenyl server.
The pure state transitions live in `@phenylene/sync-core`; this package contains the side-effecting part (`SyncEngine`), which handles communication, per-entity queues,
lineage (generation) management, etc., plus a Store / client API that can be used on its own.
The middleware of `@phenylene/redux` is also a thin adapter over the same `SyncEngine`, so there is only one synchronization logic.

## Usage

```ts
import { createClient, createLocalStore } from "@phenylene/sync-client";
import PhenylHttpClient from "@phenylene/http-client";

const client = createClient<TypeMap>({
  transport: new PhenylHttpClient<TypeMap>({ url }), // uses push / pull / login / logout / delete
  store: createLocalStore<TypeMap>(), // defaults to a new createLocalStore()
});

await client.useEntities(["user"]);

const user = client.entity("user", userId);
await user.follow(entity, versionId); // registers an entity already fetched from the server
user.commit({ $set: { name: "Alice" } }); // reflected locally and synchronously
user.get(); // => { id, name: "Alice", ... } (head ?? origin; undefined if not followed)
await user.push();
await user.pull();

const unsubscribe = user.subscribe(() => {
  // called only when the reference of this entity's info (origin / commits / head / versionId) changes
});

// React: useSyncExternalStore(client.subscribe, client.getState)
```

### Client methods

`follow` / `followAll` / `unfollow` / `commit` / `push` / `pull` / `commitAndPush` / `pushAndCommit` /
`repush` / `delete` / `login` / `logout` / `setSession` / `unsetSession` / `patch` / `resolveError` /
`online` / `offline` / `useEntities` take as their argument the payload of the `@phenylene/redux` action of the same name, as it is
(the network request tag is generated internally). In addition there are `reset()` (synchronous), `getState()`, `subscribe()`, `entity()` and `resume()` (see "Persistence and recovery after restart" below).

- Every return value is a `Promise<void>` that resolves when the operation completes (including communication and the follow-up pull). The local write is finished synchronously before the method returns.
- Failures are handled as in Redux: failures of the push family, delete and login are recorded in `state.error` and the promise resolves; pull and logout reject.
  `commit` / `push` / `pull` / `commitAndPush` / `pushAndCommit` on an entity that has never been followed reject; `patch` does nothing (no-op).
- An exception from a listener (`subscribe`) never makes an operation reject (see the Store section).
  If a custom `SyncWriter` (such as Redux) throws after applying a write, the operation continues, nothing is recorded in `state.error`, and
  the operation rejects with that exception after it finishes. If it throws before applying, the operation fails (docs/synchronization.md §7).
  **This rejection does not mean "not applied", and says nothing about the result of the push**: even if `commitAndPush` / `push` / `pushAndCommit` rejects with that exception,
  the commit may already be applied and the push may already be applied and confirmed on the server (it may also be unsent, or sent and failed). Committing / pushing the same operation again in `.catch(() => retry)` applies it twice.
  A failure of the push itself does not reject; it is recorded in `state.error` (with `actionTag` set to the tag of that operation). Distinguish the cases by whether the rejection value is
  identical (`===`) to the exception of your own writer / subscriber, and decide whether to retry from the LocalState (unconfirmed commits remain in `commits`; use `push` rather than committing again).
- `client.entity(name, id)` returns the same handle for the same entity (`handle.subscribe` etc. are referentially stable and can be passed directly to `useSyncExternalStore`).
  `handle.follow(entity, versionId)` rejects if `entity.id` differs from the handle's id (it does not throw synchronously and writes nothing).
  Handles are cached for the lifetime of the client and are not discarded after unfollow / delete / reset (they grow with the number of distinct entities queried.
  A handle is a small stateless object. For uses where the number of distinct entities grows without bound, create a client per session).
- `client.store` is read-only (`Store<LocalStateOf<TM>>`). At runtime too, it is a frozen view with only `getState` / `subscribe`, and
  not the `LocalStore` you passed. All writes go through the client; to reset the LocalState, use `client.reset()`.
  Do not write to the `LocalStore` passed with the `store` option from anywhere other than the client either (it would bypass the engine's lineage management).

### Local transactions (`transaction`, ADR-0020)

`client.transaction(fn)` applies several commits, on one or several entities, to the LocalState **together** (one write, one
notification of the subscribers, one persisted snapshot), or none of them:

```ts
const { value, commits, entities } = await client.transaction((tx) => {
  tx.commit({ entityName: "list", id: "a", operation: { $pull: { items: { $eq: itemId } } } });
  tx.commit({ entityName: "list", id: "b", operation: { $push: { items: itemId } } });
  return tx.get("list", "b")?.items.length; // the entity with this transaction's commits applied
});
// Nothing is pushed: push the entities yourself when you want.
await Promise.all(entities.map((e) => client.push(e)));
```

- The commits are applied once, when `fn` has settled. `fn` may be synchronous (applied before `transaction` returns) or async; the recorded
  operations are replayed on the state at that time, as if the commits were made at the end.
- **No isolation.** An operation derived from a value read before an `await` (e.g. `$set: { n: tx.get(...).n + 1 }`) overwrites whatever changed
  that value meanwhile (a pull bringing another client's `+100`), exactly as a plain `commit` would. Use commutative operators (`$inc`, `$push`, ...),
  keep `fn` synchronous, or check the state again after the transaction has settled.
- `tx.commit(payload)` takes the payload of `commit` and returns the commit's operation ID; it throws (and records nothing) when the entity is
  not followed or the operation does not apply. `tx.get(name, id)` reads the in-transaction view. `tx` is closed once `fn` has settled.
- Nothing is applied (the state keeps its reference, nobody is notified) when `fn` throws or rejects (the transaction rejects with that error),
  or with `TransactionAbortedError` when a commit no longer applies at the end (`reason: "invalid"`) or when a logout / reset happened, or an
  entity the transaction touched was followed again / unfollowed / deleted, while it was open (`reason: "lineage"`).
  A writer exception (e.g. a throwing Redux subscriber) rejects with `TransactionWriteError`, whose `applied` tells whether the batch landed.
- Allowed while a push of the entity is in flight or blocked as unknown, as `commit` is: the commits are queued behind the sent ones.
- **No atomicity on the server**: pushes stay per entity. One entity's push may be accepted and another's rejected; you get the usual outcome,
  `state.error` and conflicts for each (`pushWithOutcome`, `getConflicts`, `discardLocal` / `keepLocal` / `retryPush`).
- No nesting: a `transaction` called inside `fn` is another, independent transaction. `options.push` is reserved (only `"none"` for now).
- `SyncEngine.commitBatch({ commits, lineage? })` is the data-level primitive (the payload of `@phenylene/redux`'s `phenyl/commitBatch`).
  Developer tools receive one `transaction` event per batch (`applied` / `aborted`).

### Operation results (`pushWithOutcome`, etc.)

`pushWithOutcome` / `commitAndPushWithOutcome` / `pushAndCommitWithOutcome` / `deleteWithOutcome` / `loginWithOutcome`
do the same as the operation of the same name (including the writes to the LocalState and the recording in `state.error`), and resolve with the result, an `OperationOutcome`, instead of `Promise<void>`
(an additional API; the return values of `push()` etc. and of `@phenylene/redux`'s dispatch do not change). They reject under the same conditions as the operation of the same name.

```ts
const { status, error, followUpError, tag } = await client.pushWithOutcome({ entityName: "memo", id })
```

| `status` | Meaning | How the app should handle it |
|---|---|---|
| `"confirmed"` | The server applied it (delete: deleted; login: logged in). Also includes the cases where the entity was followed again or reset after sending and the response was discarded, and where nothing was left to send after removing only commits known to have been applied by the server | Done. If `followUpError` is present, processing after the apply failed (a failed follow-up pull after a stale response, a failed catch-up pull for a discarded response, or a write of the result that could not be observed). It is also recorded in `state.error`. Do not commit again (pulling is enough) |
| `"failed"` | A failure treated as "not applied". `error` is the request's error. If `isNotAppliedError(error)` is true (an error the server marked with `detail.writeResult: "notApplied"`, or a server error other than an unmarked `InternalServer`), this request was not applied (operations of it that an earlier request had applied stay applied, and are skipped when the push is sent again). This is also the result when a push / delete with an unknown result is checked by a pull and found not to have been applied. Client-side failures such as `NetworkFailed` are treated as send failures as before, but the server may still have applied them (H7) | The commits remain. `push` again (do not commit again; on a client-side failure, double application is possible) |
| `"unknown"` | It is unknown whether it was applied (a timeout; an `"unknown"` mark or an unmarked `InternalServer` that a pull could not confirm either; a malformed response). Or it was refused without sending because the result of a preceding push / delete is unknown. `error` is the "unknown" result error (`isPushResultUnknownError` / `isDeleteResultUnknownError`) | **Do not commit again** (ADR-0009). Pushes are refused until the block is lifted (for how to lift it, see "Timeouts" below) |
| `"nothing"` | Nothing was sent and nothing was recorded (no commits to push, a push queued earlier already sent them, or the entity was unfollowed / reset while waiting) | Do nothing |

- Only the operation's own request determines the result. A late response that arrives after a timeout does not change the returned result (`unknown`) (it is still reflected in the LocalState as before).
- The engine records the result at the point where the operation branches (`SyncEngine.trackOutcome(tag)` / `takeOutcome(tag)`). Since it does not read `state.error` afterwards,
  it does not mix up the errors of concurrent operations. Operations whose tag is not tracked (such as `@phenylene/redux` actions) record nothing.
- There is none for `repush` (because it sends multiple entries with one tag).
- If the operation rejects because of an exception from a custom `SyncWriter`, no result is returned (rejection is handled as described above).

### Observation for development (ADR-0016)

`client.onDevtoolsEvent(listener)` delivers the engine's events (operations that waited in the queue, request sends, results and timeouts, lineage updates,
"unknown" result blocks, confirmed operation IDs, outcomes, conflict events), and `client.getDevtoolsSnapshot()` returns a copy of the engine's
in-memory records. They only observe; the synchronization behavior does not change. Session IDs and credentials are not included; entity bodies and operations are included by reference under `data`.
Normally you use them through `createSyncRecorder` / `connectReduxDevtools` / `usePhenylDevtools` of `@phenylene/devtools` (which sanitize and copy).

### Conflict classification and notification (ADR-0015)

The server applies a push on top of the latest version (in the order received; there is no conflict detection by `versionId`). The client does not decide a winner (no LWW);
it classifies the observed events per entity and notifies them. Nothing is added to the LocalState, actions or requests (memory only; lost on restart).

```ts
const off = client.onSyncEvent((e) => log(e.kind, e.entityName, e.id, e.paths))
const conflicts = client.getConflicts("memo", id) // the same frozen array until it changes
const unsubscribe = client.subscribeConflicts(() => render())
```

| `kind` | Meaning | `resolutions` (recommended resolutions) |
|---|---|---|
| `rebased` (notification only) | The server had operations by others, but their changed paths did not overlap with the local operations | — |
| `samePath` (`paths`) | The changed paths of others' operations and the local operations (the sent operations and the remaining commits) overlapped (including `a.b` and `a.b.c`). The sent operations have already been applied by the server after the others'; commits not yet pushed will be applied after the others' when pushed | If commits not yet pushed are involved: `keepLocal` / `discardLocal` / `dismiss`. If only the sent operations: `dismiss` |
| `deleted` | The server returned NotFound for a followed entity (it was deleted on the server) | `unfollow` |
| `unauthorized` (`reason`) | Unauthorized (`unauthenticated`: no session or an expired one, `authorize` returned false) / Forbidden (`forbidden`: the definition threw) | `reauthenticate` → `retryPush`, `discardLocal` (pull failure: `reauthenticate` → `pull`; for forbidden, `unfollow`) |
| `invalid` | Rejected by validation (`"Validation Failed."`, other BadRequest). The same commits will be rejected again | `discardLocal` (pull failure: `pull`) |
| `unknown` (`reason`) | A push / delete with an unknown result, an unknown write of a push result, a failed pull after a push, a pull timeout | `resolveUnknown` / `pull` |

- Events carry `source` (`push` / `pull` / `patch` / `delete`), `tag` (if any) and a formatted error (only `type` / `at` / `message` / `writeResult`;
  no stack and no `detail`). Events are delivered right after the corresponding LocalState write. Exceptions from a listener are reported to `onSyncListenerError`
  (default `console.error`), and the operation continues.
- Echoes of your own operations (the VersionDiff of an in-flight push, your own push included in the pull after a stale push) are not treated as others' operations.
  For others' operations in a push response (those from the push's base up to the push), echoes are removed only for a push that resent operations that may have already been applied.
  Otherwise, an operation by others that is identical to a sent operation (both `$inc {n: 1}`) is also reported as `samePath`.
- Failure conflicts are kept only for followed entities.
  `samePath` / `rebased` are not determined for responses that return the whole entity (`hasEntity: 1`, etc.).
- NetworkFailed is not a conflict (it goes into `unreachedCommits` and is subject to resending).
- A conflict disappears when it no longer holds (a confirmed push clears failure conflicts and a `samePath` that recommends `keepLocal`; a successful pull clears `deleted` and an `unknown` that a pull can resolve; the block is lifted),
  when the entity is followed again, unfollowed or deleted, on `resolveUnknown`, logout or reset, and with `dismissConflict(entity, kind?)`.
- `state.error` is recorded as before. `classifySyncFailure(error)` can also be used on the `error` of an outcome.

Resolution helpers (the app calls them explicitly; they are combinations of existing operations, and the same on the Redux-backed client):

| Method | What it does |
|---|---|
| `keepLocal(entity)` | Pushes the commits as they are (the server applies them after the others'; nothing is merged). `samePath` disappears when the push is confirmed (it remains on failure or rejection). Resolves with the push outcome |
| `discardLocal(entity)` | Discards the commits and takes the server's state: follows again with the confirmed origin / versionId, then pulls. A push with an unknown result may have been applied on the server. Do not use it for `deleted` (unfollow instead) |
| `retryPush(entity, { acceptDoubleApply? })` | Clears failure conflicts and pushes again (e.g. after logging in again). If there is a push / delete with an unknown result, by default it sends only when the server has proven deduplication, and is refused otherwise (outcome `unknown`; the conflict remains). Only with `acceptDoubleApply: true` does it first call `resolveUnknown(entity, "retry")` (accepting possible double application). Resolves with the push outcome |

### Operation ID (ADR-0007)

An ID internal to the client is generated for each commit and held in `LocalEntityInfo.commitIds` (same length and order as `commits`). From Phase 6, it is also sent to the server as the push's `operationIds` (see "Server-side deduplication" below).

- Commits confirmed by a push response are matched by ID (a different commit with identical content is not mistaken for confirmed). For a state without IDs (a state persisted by an older version),
  IDs starting with `"legacy-"` are filled in, and in that case matching uses deep equality as before.
- The engine remembers in memory, per entity, the IDs and operations of pushes the server has applied (the latest 1000 per entity, but it never forgets the IDs of a push being added or IDs remaining in commits.
  Up to 1000 entities; the entities with the oldest records are forgotten first (entities with commits are not forgotten).
  They are not cleared on logout / reset; they are emptied when the app restarts). If a commit with such an ID and the same operation comes back into the LocalState (restored with `phenyl/replace`,
  a push response write that did not land, etc.), it removes it without sending and pulls. The public `pull` also removes those commits when applying the response.
- The public `LocalStateUpdater.commit` / `revert` keep aligned `commitIds` aligned (`commit` adds a legacy ID; `revert` removes the IDs of the removed commits; commits with legacy IDs are matched by deep equality). Misaligned `commitIds` are `$unset`.
- If the same ID is attached to a different operation (the app rewrote the LocalState directly and broke the alignment), the IDs of that state are not trusted and matching uses deep equality.
  An operation whose `undefined` values or Dates changed through a JSON copy (persistence / restore) is treated as the same operation.
- Rewriting or reverting the commits of an entity while its push is in flight is not supported (double application or loss may occur).
- If the writer throws while writing a push response after the tag has disappeared through `phenyl/replace` etc., an error starting with `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` is
  recorded with the push's tag. The push has been applied on the server, so do not commit again because of this error.
- If a push response is malformed, an error (`InvalidData`) is recorded as "unknown whether applied" and the commits are kept. A resolve of `transport.push` means "the server applied it".
- Entries of `unreachedCommits` hold the IDs (`commitIds`) of the commits that did not reach the server, and repush sends only those commits. Following again removes that entity's entries.
- ID generation can be replaced with `createClient({ createOperationId })` / `new SyncEngine({ createOperationId })` (in Redux, `createRedux({ client, createOperationId })`)
  (default `crypto.randomUUID()`; if unavailable, `crypto.getRandomValues()`; if that is also unavailable, time + counter + `Math.random()`. IDs must be unique).

For details, see `docs/synchronization.md` §3 and §7; for migration notes, see `docs/migration.md`.

### Server-side deduplication (`operationIdDedup`, ADR-0012)

When every commit being sent has a trusted ID (not a legacy ID), a push sends those IDs as `PushCommand.operationIds` (all or nothing).
A deduplicating server (`@phenylene/central-state` from Phase 6) skips operations whose IDs it has already applied.

- A repush of a push whose response was lost (H7), a resend after an app restart (IDs are persisted in the LocalState), and a push after `resolveUnknown(..., "retry")` are applied only once.
- After confirming from the response's `appliedOperationIds` that the server deduplicates, a push with an unknown result no longer blocks the entity; the next push resends it with the same IDs to confirm it
  (an error on the resend does not confirm it; an unknown result of pushAndCommit or delete still blocks as before). With an old server (which ignores `operationIds`) or a server in recording mode
  (`respondWithOperationIds: false`), behavior is as before. Only pushes sent after obtaining the proof are resent, and nothing is resent after the entity's versionId has moved (after a pull)
  (get out with `resolveUnknown`).
- `operationIdDedup` (`createClient` / `new SyncEngine` / `createRedux`): `"auto"` (default; sends only when the default ID generator can use Web Crypto.
  It does not send when `createOperationId` is specified, nor IDs starting with `weak-` created by the fallback in environments without Web Crypto),
  `"on"` (sends even with a custom generator or `weak-` IDs; the app guarantees that IDs do not collide between clients), `"off"` (does not send).
- With `"on"` and a weak generator (such as the `Math.random` fallback), IDs may collide with another client's IDs. If the operation of the colliding ID is the same, the server skips it
  as already applied, and it is **silently lost**. If it is a different operation, the push keeps being rejected (`"unknown"`), and those commits cannot be sent until the entity is followed again (discarding the commits) or they are sent from an `"off"` client.

### Store

```ts
interface Store<S> {
  getState(): S;
  subscribe(listener: () => void): () => void; // compatible with useSyncExternalStore
}
interface LocalStore<TM> extends Store<LocalStateOf<TM>> {
  apply(ops: GeneralUpdateOperation[]): LocalStateOf<TM>; // sp2 update (ADR-0008)
  reset(): LocalStateOf<TM>;
}
```

Properties of `createLocalStore(initial?, { onListenerError? })`:

- Writes are synchronous. Listeners are called after the state is set.
- `reset()` returns to `createInitialState()` (an empty LocalState), not to `initial`.
- A write with no change (no operations, or a deep-equal result) keeps the same reference and does not notify.
- Parts that were not written keep their references (structural sharing).
- Listeners may write (re-entrancy). Notification does not recurse; after the current notification finishes, all listeners are run through once more.
  Every listener sees the final state. Unsubscribing during notification is also safe.
  However, a listener that writes a change every time never lets notification end (infinite loop). Stop writing once the condition is met.
- Listener exceptions are not propagated to the writer. Even if a listener throws, the remaining listeners and subsequent rounds continue, and `apply` / `reset` return normally.
  After notification ends, the exceptions are passed to `onListenerError` in the order they were thrown. The default is `reportListenerError` (`console.error`; not fatal in any runtime).
  To send them to the browser's `error` event (`window.onerror` or error monitoring), pass `onListenerError: reportListenerErrorToHost`
  (uses `globalThis.reportError`, or `console.error` if unavailable; on jsdom / happy-dom under vitest, `reportError` may cause a test failure).
  To rethrow asynchronously so that the host treats it as an unhandled exception, pass `onListenerError: rethrowListenerError`
  (rethrows with `queueMicrotask`, or `setTimeout` if unavailable; on Node the process exits via `uncaughtException`, and it is also fatal in React Native release builds).
  Exceptions thrown by `onListenerError` itself are not propagated to the writer either; they are reported with `reportListenerError` together with the original listener exception, and processing of the remaining exceptions continues.
  This differs from a Redux store (where subscriber exceptions propagate to `dispatch`). The engine's writes happen in the middle of an operation,
  so this prevents an operation whose write has already been applied from rejecting because of a listener exception.

## Persistence and recovery after restart (ADR-0014)

Of the LocalState, only `entities` (`origin` / `versionId` / `commits` / `commitIds`; `head` is recomputed on restore), `unreachedCommits` and,
if chosen, `session` are persisted. `network.requests` (in-flight tags), `network.isOnline`, `error` and the engine's in-memory records are not carried over to the next process.

```ts
import { createPersistedClient } from "@phenylene/sync-client";

const { client, persistence, report } = await createPersistedClient<TypeMap>({
  transport,
  persistence: {
    adapter,          // see the examples below
    session: true,    // whether to save the session id (a bearer credential). Required
    throttleMs: 1000, // minimum interval from a change to a save (default 1000)
    onError: (e) => log(e), // adapter errors (default console.error). Not thrown to the store or engine
  },
});
if (report.status === "repaired") {
  // Parts that were discarded or fixed. issues[].dropped may contain entity contents or the session id, so do not log it as it is
  handleRestoreIssues(report); // if report.commitsDropped, local changes (commits) have been lost
}
await client.resume(); // pushes every entity that has commits (after logging in and going online)

// When the app goes to the background or exits
await persistence.flush();
// Delete the saved data after logout (later changes are saved again)
await persistence.clear();
// To also stop saving (stop after clear; stop waits until the in-progress write finishes)
await persistence.clear();
await persistence.stop();
```

- `createPersistedClient` rejects with `UnreadablePersistedStateError` for an unreadable snapshot (e.g. a format written by a newer version).
  The `snapshot` and `report` of this error may also contain entity contents or the session id. With `discardUnreadable: true`, it starts from the initial state and
  **overwrites the snapshot written by the newer version on the first save** (if you go back to an older version, changes saved by the newer version are lost).
- For an entity whose commits cannot be applied, only the leading commits (and `commitIds`) that can be applied are kept, and the rest are reported in `dropped: { commits, commitIds? }`
  (`report.commitsDropped`). In that case, `createPersistedClient` by default rejects with `PersistedCommitsDroppedError` (which holds `report` and the original value) and
  creates nothing (it does not overwrite the snapshot, which is the only copy). Rescue the data, then start with `acceptDroppedCommits: true`.
  Even after starting, by default the snapshot is not rewritten at startup (`rewriteRepaired: true` rewrites it), but it is overwritten the next time the durable part changes. A session left over despite `session: false` also stays in storage until then.

Using the pieces individually:

```ts
const { state, report } = restoreLocalState<TypeMap>(await adapter.load(), { session: false }); // does not throw
if (report.status === "rejected") {
  // The initial state is returned. Calling createPersistence as is would overwrite the unreadable snapshot (which may have been written by a newer version)
  throw new Error("unreadable persisted state");
}
if (report.status === "repaired") handleRestoreIssues(report);
const client = createClient<TypeMap>({ transport, store: createLocalStore<TypeMap>(state) });
const persistence = createPersistence<TypeMap>({ adapter, store: client, session: false });
```

- `restoreLocalState` reads the `toPersistedState` format (`{ format: 1, state }`) and a whole LocalState without an envelope (what was previously saved as a whole).
  Broken entities and entries are discarded and recorded in `report.issues`; unreadable input (an unknown or newer `format`, etc.) gives the initial state and `status: "rejected"`.
  `createPersistedClient` rejects with `UnreadablePersistedStateError` so as not to overwrite an unreadable snapshot (`discardUnreadable: true` starts from the initial state).
- `createPersistence` does not block writes (the snapshot is taken when a save starts). One save runs at a time, and the latest state is saved last.
  Changes that do not alter the durable part (communication tags, online state, error) are not saved. Changes within the throttle window are lost on a crash, so call `flush()`.
  A failed save is retried on a timer while there are unsaved changes (starting from `max(throttleMs, 1 second)`, doubling on each failure, up to 60 seconds). A failed `clear()` is not retried.
  `flush()` / `clear()` resolve to `true` on success, and to `false` on failure (the error goes to `onError`) or after `stop()`.
- **Commits must remain the same after the adapter's serialization**. JSON cannot store `RegExp` (becomes `{}`), `Date` (becomes a string) or `undefined` (the key disappears)
  as they are. Example: a commit that uses a `RegExp` for `$regex` in `$pull` can no longer be applied on restore with a JSON adapter, and that commit and everything after it are discarded.
  If you use such values in commits, use an adapter that preserves types with a reviver / replacer (or IndexedDB, which saves with structured clone), or represent them as strings.
- **session**: if saved, the user stays logged in after a restart (a credential usable by anyone who can read the storage remains). If not saved, requests are sent without a session until the user logs in again, and
  the commits remain. Logging in again (passing a user to `login` / `setSession`) does not discard the commits of the user entity either (they are rebased onto the new user, or,
  when a request for that entity is in flight etc., the info is kept as it is; ADR-0014). Not saving it is not a privacy boundary (entities are saved). Use an adapter for encrypted storage if needed.

### `resume()`

`client.resume()` sends a normal push for each entity that has commits, and resolves with the per-entity results (`{ entityName, id, outcome | error }[]`) (it does not reject).
Unlike `repush`, it also sends commits that were in flight when the process ended (not in `unreachedCommits`). With `createClient({ resumeOnOnline: true })`, `online()` calls it next.

- Commits with trusted operation IDs are sent with their IDs. On a **deduplicating server** (ADR-0012), a push that crashed while in flight is applied only once.
  However, the server can check IDs only within the window of the entity's latest 100 versions (ADR-0012). If the base of the resend (the restored `versionId`) is outside the window
  (e.g. other clients updated it 100 times or more before the restart), the resend is rejected without applying anything (by default `failed` with "Too many diffs"; the commits remain).
  If you then pull and push again, commits that had been applied while in flight are applied once more (because their IDs have left the window). The app decides whether to resend.
- On an **old server** (which ignores `operationIds`), a push that the server had applied while it was in flight may be applied twice (H7). The same goes for commits with legacy IDs or `weak-` IDs.
- "Unknown" result blocks (ADR-0009) from the previous process are not carried over (memory only). `resume` also sends those commits.
- The operation of an in-flight `pushAndCommit` is not in the commits, so it disappears locally on a crash (if the server applied it, it appears on a pull).

### Adapter examples (not dependencies; write them in your app)

```ts
import type { PersistenceAdapter } from "@phenylene/sync-client";

// Do not throw on broken JSON; return a non-object value (restore reports "rejected", and createPersistedClient rejects without overwriting)
const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return "unparsable";
  }
};

// React Native: @react-native-async-storage/async-storage
const asyncStorageAdapter = (key: string): PersistenceAdapter => ({
  async load() {
    const json = await AsyncStorage.getItem(key);
    return json == null ? null : parse(json);
  },
  save: (snapshot) => AsyncStorage.setItem(key, JSON.stringify(snapshot)),
  clear: () => AsyncStorage.removeItem(key),
});

// React Native: react-native-mmkv (synchronous API)
const mmkvAdapter = (storage: MMKV, key: string): PersistenceAdapter => ({
  async load() {
    const json = storage.getString(key);
    return json === undefined ? null : parse(json);
  },
  async save(snapshot) {
    storage.set(key, JSON.stringify(snapshot));
  },
  async clear() {
    storage.delete(key);
  },
});

// Browser: localStorage (small capacity; use IndexedDB for large state)
const localStorageAdapter = (key: string): PersistenceAdapter => ({
  async load() {
    const json = localStorage.getItem(key);
    return json == null ? null : parse(json);
  },
  async save(snapshot) {
    localStorage.setItem(key, JSON.stringify(snapshot));
  },
  async clear() {
    localStorage.removeItem(key);
  },
});

// Browser: IndexedDB (saves with structured clone; via a small wrapper such as idb-keyval)
const indexedDbAdapter = (key: string): PersistenceAdapter => ({
  load: async () => (await get(key)) ?? null,
  save: (snapshot) => set(key, snapshot),
  clear: () => del(key),
});
```

### Connectivity and background (the app's job)

```ts
// React Native: @react-native-community/netinfo and AppState
NetInfo.addEventListener((s) => (s.isConnected ? client.online() : client.offline()));
AppState.addEventListener("change", (s) => {
  if (s !== "active") void persistence.flush();
});

// Browser
window.addEventListener("online", () => client.online());
window.addEventListener("offline", () => client.offline());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void persistence.flush();
});
```

`isOnline` does not stop pushes (it is only recorded). With `resumeOnOnline: true`, `online()` goes on to `resume()`.

### Redux

`@phenylene/redux` does not depend on redux-persist. Pass `{ phenyl: restoreLocalState(raw, { session }).state }` as the preloaded state
(check `report` as above too), save with `createPersistence({ store: createReduxPhenylClient(store), adapter, session })`, and call `reduxClient.resume()`.
`ReduxPhenylClient` has no `resumeOnOnline`, so when going online, dispatch `online()` and then call `reduxClient.resume()`.
When using redux-persist, wrap the root reducer with `persistReducer` and attach a transform to the `phenyl` key
(set both to `true` only if you save the session; the default of `session` in `restoreLocalState` is `true`, so pass `false` when not saving it):

```ts
const session = false; // whether to save the session id (ADR-0014 "session")
createTransform(
  (state) => toPersistedState(state, { session }),
  (raw) => {
    const { state, report } = restoreLocalState(raw, { session });
    // If "rejected", it becomes the initial state, and redux-persist overwrites the value it could not read
    if (report.status !== "restored" && report.status !== "empty") handleRestoreIssues(report);
    return state;
  },
  { whitelist: ["phenyl"] }
);
```

`phenyl/replace` merges with the existing state (`error` / `session` absent from the restored state are not removed), so except right after startup, use it after `phenyl/reset`.

## Transport

`transport` is a `SyncTransport<TM>` (`push` / `pull` / `login` / `logout` / `delete` of the existing `RestApiClient<TM>`).
A resolve of `push` means "the server applied it"; a reject means "not applied".
However, a rejection created on the client side (`NetworkFailed`, etc.) may also occur when only the response was lost (H7). For a late response after a timeout,
only an error returned by the server (`isServerError`) is regarded as "not applied" (see below).

- `new PhenylHttpClient<TM>({ url })` (`@phenylene/http-client`) satisfies `SyncTransport` as it is.
- `createInMemoryTransport<TM>(restApi, { latencyMs })` (import it from **`@phenylene/sync-client/in-memory`**) is a `RestApiClient` that reaches a `PhenylRestApi` (one with `handleRequestData`) in the same process,
  for tests and offline demos. Requests / responses make a JSON round trip with the same encoding as HTTP (`@phenylene/http-rules`), so
  operations containing Dates or `undefined`, and server errors (rejected with the same error object), take the same shape as with `PhenylHttpClient`.
  The client and server never share objects by reference either. It never produces `NetworkFailed`. `latencyMs` delays the request and the response each.
  It is a separate entry point so that the main `@phenylene/sync-client` entry does not load `@phenylene/http-rules` (it does not end up in the bundle of apps that use only the main entry).

```ts
import { createInMemoryTransport } from "@phenylene/sync-client/in-memory";

const client = createClient<TypeMap>({
  transport: createInMemoryTransport<TypeMap>(new PhenylRestApi(functionalGroup, { entityClient })),
});
```

### Timeouts (`requestTimeoutMs`, ADR-0009)

`createClient({ requestTimeoutMs })` (`new SyncEngine({ requestTimeoutMs })`, `createRedux({ client, requestTimeoutMs })`) sets a timeout
on requests that go into the per-entity queue (the push family, pull, delete, and the follow-up pull after a push). The default is no timeout.
Without one, a request that never gets a response stops all subsequent communication for that entity. login / logout are not covered.

- **A push timeout means "unknown result"**. The server may have applied it. The operation ends (the tag is removed and the promise resolves).
  An error starting with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` (`type: "InvalidData"`, detected with `isPushResultUnknownError(error)`) is recorded and the commits are kept. They are not put into `unreachedCommits`.
  **Do not commit again because of this error** (it would apply twice).
- Until the result is known, push / commitAndPush / pushAndCommit / repush for that entity are not sent, and an error with the same prefix is recorded.
  The result becomes known when the late response is a **well-formed success response** (applied) or a **server error indicating it was not applied** (`isNotAppliedError`).
  These are processed the same way as an in-time response (on success, the commits are confirmed and removed; on a server error, the commits can be pushed again).
  When the result becomes known and nothing is blocking the entity any more, the "unknown" result errors recorded for that entity (from the timeout and refused pushes), if
  still in `state.error`, are cleared (the same happens after the response of a push processed in time).
- If the late response is a **failure created on the client side** (`NetworkFailed`, a `SyntaxError` from failing to read a 502 / 504 HTML page as JSON, etc.),
  a server error that does not indicate the result, or a malformed response, the result remains unknown. The block continues, and nothing is put into `unreachedCommits` (an "unknown" result error is recorded).
- **Server marks**: the server (`@phenylene/rest-api` / `@phenylene/central-state`) attaches to `detail.writeResult` of the error of a failed request either
  `"notApplied"` (a failure before writing, or a failure that could be rolled back) or `"unknown"` (a failure after writing) (readable with `writeResultOf(error)`).
  `"notApplied"` is a failure (can be pushed again) even if the type is `InternalServer`.
- **An `"unknown"` mark, an unmarked `InternalServer` (old server) and a malformed response are "unknown" results even without `requestTimeoutMs`**. An "unknown" result error is recorded,
  pushes for that entity are refused, and **it is checked immediately with a pull**. The server advances the version for each operation it applies, so if the versionId at the time of sending is returned, it was not applied:
  the block is lifted and it is treated as a failure (`failed`) (it can be pushed again; the outcome's error carries the `"notApplied"` mark, and `isNotAppliedError` is true).
  A different versionId (which also moves with other clients' writes) or a failed pull leaves the result unknown. This check assumes the client was at the server's latest version when sending;
  if it was behind (another client had written first), it can be resolved only with `resolveUnknown` or by following again.
  The same check is also done on a later pull of that entity called by the app (a timed-out request whose response has not arrived yet may still be applied, so a pull does not lift it).
  For a delete check, `NotFound` means it was deleted and the entity is unfollowed; if the entity exists, it was not deleted (a failure) regardless of versionId.
- The transport's own timeout (rejecting with `NetworkFailed`) is a normal send failure and subject to repush, so set the timeout with `requestTimeoutMs`.
- If the result stays unknown, resolve it explicitly with `client.resolveUnknown({ entityName, id }, mode)` (Redux: `actions.resolveUnknown(...)`; React: `useResolveUnknown`).
  `"retry"` clears the block and the "unknown" result error (the commits remain and can be pushed again; this accepts the risk of double application). `"discard"` additionally removes the commits that push sent, then pulls
  (accepting the possibility that they were not applied). If there is an "unknown" result record, both start a new lineage (if there is no record, they only clear the error), so a late success response that has not arrived yet records those commits as confirmed (they are not resent).
  Alternatively, fetch the entity from the server again and follow it again (this starts a new lineage and allows pushing; the "unknown" result error is also cleared).
- The block record exists only in in-process memory. It is lost when the app restarts, and the block is lifted too.
- Pulling is possible, but if the server had already applied the operation, it appears twice in head until the result is known.
- A pull timeout rejects (`type: "NetworkFailed"`, `REQUEST_TIMEOUT_ERROR_PREFIX`, `isRequestTimeoutError`). The late response is ignored.
- A delete timeout records an error with `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` (`isDeleteResultUnknownError`). Until the result is known (under the same conditions as push),
  pushes of that lineage are not sent, and an error with the same prefix is recorded. A successful delete (in time or late) unfollows the entity only if it is in the same lineage as at the time of sending
  (an entity followed again in the meantime is kept so that its later commits are not lost).
- Make `requestTimeoutMs` longer than the server's push lock wait (about 3.0–3.8 seconds in the worst case, ADR-0009). If it is shorter, pushes waiting for the lock become "unknown" results.
  After a server is killed in the middle of a push on MongoDB, writes of that entity can wait for up to about 90 seconds (ADR-0022); a push that times out meanwhile is an "unknown" result, and is resent as such.

Instead of the prefixes, you can use `isPushResultUnknownError` / `isDeleteResultUnknownError` / `isFollowUpPullError` /
`isPushResultWriteUnknownError` / `isRequestTimeoutError` / `isServerError` to classify errors (they also accept plain objects such as `state.error`).
Use `isNotAppliedError` / `writeResultOf` on the outcome's error (or the rejection value). `state.error` does not contain `detail`, so the marks cannot be read from it
(a server error recorded in `state.error` for push / delete always means "not applied"; for an unknown result, an "unknown" result error is recorded).

### Subscribing to VersionDiffs

```ts
const stop = subscribeVersionDiffs(webSocketClient, client, { pullOnNeedsPull: true });
```

Feeds the diffs received by a `VersionDiffSubscriber` (`PhenylWebSocketClient`, etc.) into `client.patch` (or `SyncEngine.patch`).
Diffs issued by the server on push / updateById have no `operation`, so on their own they change nothing.
With `pullOnNeedsPull: true`, entities whose diffs could not be applied and whose versionId stays behind are pulled. This is opt-in, and it also pulls once when the diff of your own push arrives before the response.
Diffs that arrive during a pull are coalesced into at most one pull after it finishes. Pull failures are passed to `onError` (default `console.error`).
`VersionDiffSubscriber` has no way to remove a listener, so the returned `stop()` disables the listener
(`PhenylWebSocketClient` holds only one listener, and a later `subscribeVersionDiff` replaces it).

## Using SyncEngine directly

```ts
import { SyncEngine } from "@phenylene/sync-client";

const engine = new SyncEngine<TypeMap, W>({
  transport, // push / pull / login / logout / delete of RestApiClient<TM>
  getState, // () => LocalStateOf<TM>
  writer, // { apply(ops): W; reset(): W } — updates the state synchronously
  // createOperationId, // optional: generation of commit operation IDs (ADR-0007)
  // requestTimeoutMs, // optional: request timeout (ADR-0009)
  // operationIdDedup, // optional: "auto" (default) / "on" / "off" (ADR-0012)
});

await engine.follow({ entityName: "user", entity, versionId });
await engine.commitAndPush({ entityName: "user", id, operation }, tag);
```

For the synchronization rules, see `docs/architecture.md` §3 and `docs/synchronization.md`.
