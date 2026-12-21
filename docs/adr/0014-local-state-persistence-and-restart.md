# ADR-0014: Persisting LocalState and recovering after a restart

- Status: Implemented (Phase 6)
- Date: 2026-12-19
- Related: ADR-0007 (`commitIds` are persisted in LocalState), ADR-0008 (the LocalState format), ADR-0009 (unknown pushes are in-memory records),
  ADR-0011 (Redux-backed client), ADR-0012 (deduplication by operation ID)

## Context

Until now, apps saved LocalState wholesale with redux-persist or their own code, and put it back via `createLocalStore(initial)` or `phenyl/replace`.
LocalState contains parts that lose their meaning across processes:

- `network.requests`: the tags of requests being sent. After a restart the corresponding requests do not exist, so restoring them wholesale leaves the tags there forever,
  and the sync status (`requests` of `useSyncStatus`) stays "sending" (pinned by the first test in `modules/client/test/restart.test.ts`).
- `network.isOnline`: the value at the time of saving, unrelated to the connectivity after the restart.
- `error`: a record about a request (`actionTag`) of the previous process.
- `head`: can be computed from `origin` and `commits` (I1). There is no reason to trust a broken or stale `head`.

The engine's in-memory records (lineage, the confirmed-ID registry, unknown pushes, the proof of deduplication) were never persisted (ADR-0007, 0009, 0012).
How to send the commits remaining after a restart was not documented, and the only example was the app calling `repush`. `repush` sends only `unreachedCommits`
(pushes that ended in NetworkFailed), so **commits whose process ended while they were being sent** (not in `unreachedCommits`) remain until the next push.

## Decision

### Durable parts and per-process parts

| Part | Handling |
|---|---|
| `entities` (`origin` / `versionId` / `commits` / `commitIds`) | Persisted. `head` is not saved; it is recomputed on restore with `update(origin, ...commits)` |
| `unreachedCommits` | Persisted |
| `session` | **The app chooses explicitly** (`session: true / false` is a required argument). See "session" below |
| `error` | Not persisted (a record about a request of the previous process) |
| `network.requests` | Not persisted. Empty on restore |
| `network.isOnline` | Not persisted. `true` on restore. The app detects connectivity and calls `offline()` / `online()` |
| The engine's in-memory records | Not persisted, as before (emptied by a restart) |

### Snapshot format and restore (`@phenyl/client`, pure functions)

- `toPersistedState(state, { session })` → `{ format: 1, state: { entities, unreachedCommits, session? } }`.
  Each info in `entities` has only `origin` / `versionId` / `commits` / `commitIds` (if present). The parts of the state are shared (not copied).
- `restoreLocalState(snapshot, { session? })` → `{ state, report }`. **It does not throw** (unreadable input yields the initial state and a report).
  - `null` / `undefined`: the initial state, `status: "empty"`.
  - It reads format 1, or a whole LocalState without the envelope (format 0; `state.phenyl` saved with redux-persist etc.).
    Anything else (not an object, an unknown / newer `format`, `entities` not an object) gives the initial state with `status: "rejected"`.
  - Each Entity info is checked; unusable ones are discarded and recorded in `issues` (the discarded value goes into `dropped`, so the app can rescue it):
    `origin` is not an object, `origin.id` differs from the key, `versionId` is none of a string / `null` / absent, or `commits` is not an array.
  - Of the commits, **the longest leading part** that consists of operations (objects) that can be applied in order to `origin` (sp2 does not throw) is kept. From the first commit that cannot be applied onward
    (commits built on top of it), they are discarded together with `commitIds` and reported in `dropped: { commits, commitIds? }`. The Entity itself is kept
    (previously the whole Entity info was discarded because of one commit, and the rewrite at startup also deleted it from storage).
    Example: a `RegExp` used in `$regex` of `$pull` becomes `{}` through the JSON adapter and cannot be applied on restore.
    Commits must stay the same through the adapter's serialization (JSON cannot preserve `RegExp`, `Date` or `undefined`). Use a type-preserving adapter, or do not use such values in commits.
  - Issues that discarded commits get `commitsDropped: true`, summarized in `report.commitsDropped` (also set when an unreadable Entity info or the value for an Entity name is discarded,
    if it may contain commits). `dropped` and the `snapshot` of `UnreadablePersistedStateError` may contain Entity contents and session ids, so the app must not log them as is. Infos without `versionId` (Entities followed without a `versionId`; JSON drops `undefined` keys)
    are kept as `undefined`. Commits containing unknown operators that sp2 ignores can be applied, so they are kept and sent as is (left to the server's judgement).
  - **Commits are not rewritten** (no reordering or removal of keys). A deduplicating server compares a re-sent operation with the `JSON.stringify` of the recorded operation (ADR-0012), so
    normalizing would get it rejected with `"unknown"` and stop the Entity.
  - `commitIds` are kept only if they are non-empty strings, unique, and of the same length as `commits`. Otherwise they are discarded (the semantics of `ensureCommitIds`:
    the engine attaches legacy IDs when reading, and pushes of those commits do not send IDs; H7 remains for this Entity).
    Restore does not generate IDs, so that it stays pure and idempotent.
  - Malformed entries of `unreachedCommits` are discarded (the commits remain in the Entity, and `resume` sends them). A session whose `id` is not a string is discarded.
  - **Forward compatibility**: unknown keys in the envelope, the body and infos are ignored. Later versions make, within format 1, only additions that "old readers may ignore";
    changes that must not be ignored bump `format` (this version treats that as `"rejected"`). Old readers drop unknown fields when saving again, so
    additions within format 1 are limited to things that may not only "be ignored when read" but also "be lost on rewrite".
  - The result is validated and idempotent (`restore(toPersisted(restore(x).state))` and `restore(restore(x).state)` equal `restore(x).state`).
    A property test checks, for arbitrary values (`fc.anything()`) and for valid snapshots with one place replaced by an arbitrary value, that it does not throw,
    satisfies the invariants (I1, initialization of the per-process parts), is idempotent, and that a client can commit / push / resume with that state.

### session

The session `id` is a bearer credential that authenticates every request. Saving it keeps the user logged in after a restart, but
anyone who can read the storage can use it, and it stays valid until revoked on the server. If it is not saved, the restored client sends requests without a session (which fail depending on the server's authorization),
and once the app logs in again (`login` / `setSession`), the remaining commits can be sent afterwards.
Logging in again does not discard the commits of the user's Entity (previously the user was re-followed, discarding the commits and the `unreachedCommits` entries.
This was changed because the restored commits may be the only copy):

- The user's Entity has no commits (is not followed): it is followed as before (and the entries are cleared).
- It has commits, no request for that Entity is being sent or waiting, and it is not blocked by an unknown push (ADR-0009):
  `origin` / `versionId` are replaced with the user obtained by login, and the commits and `commitIds` are rebased onto it (`head` is recomputed).
  The commits do not change, so the `unreachedCommits` entries are also kept. The lineage is renewed.
- Otherwise (a request is being sent or waiting, an unknown push is blocking, or the commits cannot be applied to the new user): the Entity info is left as is,
  the lineage is not changed, and only the session is set. A new lineage would discard the response of the push being sent (its commits would be re-sent with the next push,
  and without IDs or with an old server could be applied twice), and would also lift the block of the unknown push (ADR-0009). If a request was being sent or waiting, the Entity becomes up to date with its response or the next push / pull.
  If the commits cannot be applied to the new user, push / pull will not catch up either (a conflict), so the app must explicitly `follow` again (discarding the local commits) or resolve it.
Which is right depends on the app (storage protection, device sharing, session lifetime), so there is no default and `session` is required.
Not saving the session is not a privacy boundary (Entity contents are saved). If protection is needed, use an encrypted storage adapter.
There is no removal based on the expiry time (`expiredAt`) (the server decides).

### Saving (`createPersistence`)

- `PersistenceAdapter { load(): Promise<unknown | null>; save(snapshot): Promise<void>; clear?(): Promise<void> }`.
  To avoid adding dependencies, no implementations for React Native's AsyncStorage / MMKV or the browser's localStorage / IndexedDB are provided; examples are given in the documentation (the `@phenyl/client` README).
  For tests, `createInMemoryPersistenceAdapter()` (holds a JSON string).
- `createPersistence({ adapter, store, session, throttleMs = 1000, onError })`. `store` is anything with `getState` / `subscribe`
  (`PhenylClient`, `ReduxPhenylClient`, `LocalStore`).
  - It does not block writes: the listener only schedules, and the snapshot is taken when saving starts.
  - It saves only when the reference of a durable part (`entities` / `unreachedCommits` / `session` if chosen) changes (changes only to request tags, online status or error are not saved).
  - One save at a time. Changes during a save are saved afterwards as the latest state (last write wins; an older snapshot never overwrites a newer one,
    and the previous user's data is not written back after a logout).
  - Adapter errors go to `onError` (default `console.error`). They are not thrown to the store or the engine. A failed save is retried by timer while there are unsaved changes
    (starting at `max(throttleMs, 1 second)`, doubling on each failure, up to 60 seconds; reset on success). `flush()` also retries immediately. A failed `clear()` is not retried
    (the state that was supposed to be cleared is not saved again; it is saved on the next change).
  - `flush()` (call it when the app goes to the background or exits; `true` once the latest state has been saved, `false` on failure; it does not reject),
    `clear()` (deletes the saved snapshot; if there is no `adapter.clear`, saves the initial state. It runs after the write in progress, and changes in the meantime are saved later.
    Resolves with `true` / `false`), `stop()` (unsubscribes, cancels scheduled saves, and resolves once the write in progress finishes.
    Later `flush()` / `clear()` write nothing and return `false`). To stop saving on logout: `await persistence.clear(); await persistence.stop();`.
- `createPersistedClient({ transport, ..., persistence: { adapter, session, throttleMs, onError, restore, discardUnreadable } })`:
  `load` → `restoreLocalState` → a client on `createLocalStore(state)` → `createPersistence`. Returns `{ client, persistence, report }`.
  The `session` for restore follows the `session` for saving by default (if the session is not saved, a session in the snapshot is not restored either).
  If the snapshot differs from what would be saved now (format 0, repaired, may contain a session although `session: false`), it is rewritten once at startup
  (`saveOnStart` of `createPersistence`; without it, the session id would remain in storage until the next change). However, if commits were discarded
  (`report.commitsDropped`), by default it rejects with `PersistedCommitsDroppedError` (carrying the `report` and the original value) and creates nothing,
  because the first save after startup would overwrite the only copy (the snapshot containing the discarded commits) and the local changes would be lost (consistency first).
  The app rescues them and then starts with `acceptDroppedCommits: true`. Even then it is not rewritten at startup (rewrite with `rewriteRepaired: true`), but
  it is overwritten the next time a durable part changes (and the session id may remain until then). An explicit `undefined` (`saveOnStart`, `restore.session`) is treated as the default.
  If `load` rejects, it rejects. If the snapshot cannot be read (`"rejected"`; e.g. after going back from a format written by a newer version),
  it rejects with `UnreadablePersistedStateError` (carrying the `report` and the original value) so as not to overwrite and erase it. With `discardUnreadable: true`, it starts from the initial state and overwrites it on the first save.
  Restoring alone sends nothing (the app calls `resume()`).

### Recovering after a restart or from offline (`resume`)

- `client.resume()` (`PhenylClient` and `ReduxPhenylClient`; the structural `resumePendingPushes(client)` is also exported):
  sends an ordinary push (`pushWithOutcome`) in parallel for each Entity with commits, and resolves with per-Entity results (`ResumedPush[]`). It does not reject
  (an Entity whose push rejected goes into `error`, and the other Entities continue).
  - A push sends all the commits of the Entity, so it includes both the commits in `unreachedCommits` and **commits whose process ended while they were being sent** (not in `unreachedCommits`).
    When the push of all commits succeeds, that Entity's `unreachedCommits` disappear.
  - After that, `repush` is called, to clear the old entries without a request, only if none of the Entities of the `unreachedCommits` entries have commits (nothing would be sent).
    Entries of Entities whose push failed are kept (calling `repush` would send them again immediately).
  - The push is the usual push, so it goes through the per-entity queue, removal of confirmed commits, and refusal due to unknown pushes (ADR-0009) as is.
- `ClientOptions.resumeOnOnline` (default `false`): after `online()` sets the state online, it calls `resume()` and resolves when that completes.
  Detecting connectivity is the app's job (React Native's NetInfo, the browser's `online` / `offline` events; examples in the README).
- No automatic push retry (timer) is added (separate from the retry of saving).

#### What is safe (deduplicating server / old server)

- **The condition for sending IDs is unchanged from ADR-0012** (IDs are sent if all trustworthy IDs are present, regardless of the proof). A process right after a restart has no proof, but
  the proof is needed only to decide "whether to re-send, without stopping, a push that became unknown in this process"; pushes after a restart send IDs even without proof.
  Deduplication happens on the server side, so with **a deduplicating server**, a re-send of a push that crashed while being sent (and was applied by the server) is skipped,
  and one that had not arrived is applied once. Commits added after the send have their applied leading part skipped, and only the rest is applied.
- **Old server (ignores `operationIds`)**: if the server had applied a push that crashed while being sent, the `resume` push applies it twice (same as H7;
  pinned as a known limitation in `restart.test.ts`). The same applies, because of the throttle, if the crash happens before the snapshot after a confirmed push is saved
  (`flush()` can narrow the window but not eliminate it).
- "Exactly once" holds only within ADR-0012's window (the latest 100 versions of the Entity). If the base of the re-send (the restored `versionId`) has left the window
  (e.g. other clients updated it 100 times or more before the restart), the server rejects the re-send without applying anything (the default validator gives a "Too many diffs"
  `BadRequest`, the push is `failed`, and the commits remain; a lenient custom validator gives the `"unknown"` marker). The rejected re-send itself is not applied twice, but
  the IDs are gone from the server's window, so if you pull and push again from the new base, commits that had already been applied while being sent are **applied again**
  (pinned as a known limitation in `restart.test.ts`). Whether to re-send in this case is for the app to decide (if they are known to be applied, re-follow and discard the commits).
- Unknown-result records (ADR-0009) are in memory only, so a restart lifts the block, and `resume` re-sends those commits with IDs. With a deduplicating server (within the window), they are applied once.
  With an old server they may be applied twice (the `PUSH_RESULT_UNKNOWN` error from before the restart is not persisted, so the app should record it separately if needed).
- Commits of Entities restored with legacy IDs, `weak-` IDs (`"auto"`), or with `commitIds` discarded are sent without IDs and are not deduplicated (H7).
- The operation of `pushAndCommit` does not go into commits until the send succeeds, so if the app crashes while it is being sent, it disappears locally.
  If the server applied it, it appears with a pull (`restart.test.ts`).
- Unsaved changes (commits within the throttle window) are lost in a crash.

### Redux

`@phenyl/redux` does not depend on redux-persist.

- Recommended: at startup, use the `state` from `restoreLocalState(await adapter.load(), { session })` as the preloaded state of `createStore` (`{ phenyl: state }`) (check the `report`),
  and save with `createPersistence({ store: createReduxPhenylClient(store), ... })`.
- `phenyl/replace` merges as `{ ...state, ...payload }`, so keys not in the restored state (`error`, `session`) are not removed.
  When using it other than right after startup, do `phenyl/replace` after `phenyl/reset` (pinned by tests).
- To keep using redux-persist, wrap the root reducer with `persistReducer` and, for the `phenyl` key, use
  `createTransform((s) => toPersistedState(s, { session }), (raw) => restoreLocalState(raw, { session }).state, { whitelist: ["phenyl"] })` (also check the `report`; example in the `@phenyl/client` README)
  (transforms are applied per key. Wrapping only the phenyl reducer with `persistReducer` would apply the transform to each key of LocalState, so that does not work).
  With a setting that does not save the session, also use `restoreLocalState(raw, { session: false })` on the restore side (the default restores the session). Check the `report` too.
- `ReduxPhenylClient` has no `resumeOnOnline`. Call `reduxClient.resume()` after dispatching `online()`.
  This example has not been tested with redux-persist itself (so as not to add a dependency).

## Consequences

- Handling of the commits remaining after a restart becomes a single operation (`resume`), and commits that were being sent are also sent. With a deduplicating server they are applied once.
- After a restart, no tags of requests being sent or errors of the previous process remain.
- Existing apps that save the whole LocalState keep working (it is read as format 0). All APIs are additions.
- Limitations: H7 with old servers, rejection of re-sends from outside the window (the latest 100 versions), commits lost through the adapter's serialization (only the leading part is kept), loss of changes within the throttle window, local loss of `pushAndCommit` operations being sent, the decision whether to save the session is the app's,
  adapter implementations are the app's (examples only), and no testing has been done on real React Native devices or with redux-persist itself.
- Tests: `modules/client/test/persistence.test.ts` (pure functions, property tests, `createPersistence`), `modules/client/test/restart.test.ts`
  (with a real in-memory server: restart during a send, after an unknown result, and after NetworkFailed; double application with an old server; `pushAndCommit`; `resume`; `resumeOnOnline`; `createPersistedClient`),
  `modules/redux/test/spec/persistence.test.ts` (restore via preloaded state and `phenyl/replace`, and `ReduxPhenylClient.resume`), `modules/react/test/persistence.test.tsx` (restored state via Hooks; with both `createClient` and the Redux-backed client, also on React 18).
