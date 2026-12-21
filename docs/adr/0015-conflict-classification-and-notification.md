# ADR-0015: Classifying and notifying conflicts

- Status: Implemented (Phase 6)
- Date: 2026-12-19
- Related: ADR-0002 (pure sync-core), ADR-0003 (handling stale responses), ADR-0009 (unknown push / delete results), ADR-0011 (Redux-backed client),
  ADR-0012 (deduplication by operation ID), ADR-0014 (persistence)

## Context

The original requirement (§5.4) is to distinguish the events that occur during synchronization as follows, and not to settle all of them with Last Write Wins:

- (a) Changes that can be rebased automatically
- (b) Conflicts on the same property
- (c) Changes to a deleted Entity
- (d) Rejection by authorization
- (e) Rejection by validation
- (f) Operations with an unknown result

In the current protocol, the server **applies pushed operations on top of the latest version** (server-side rebase; no conflict detection by `versionId`).
The `operations` of a push response (masterOps) are other clients' operations from the push's base up to the latest version. The client rebases
its unsent commits onto the result of a pull / push (sync-core). In other words, (a) and (b) are already resolved today "in the order the server receives them"; what was missing was
**a way to tell the app about it**. (c)–(f) could be read individually via `state.error` (a single slot), the outcome of `*WithOutcome`, and predicates such as `isFollowUpPullError`,
but there was no structured per-Entity classification.

## Decision

### Notification, not resolution

The library does not pick a winner. The order in which the server receives operations (a push is applied after other clients' operations) is the result as is, and the library only
**notifies** that "our operation touched the same path as a concurrent operation by someone else". How to handle it (leave it, discard the local changes,
make a corrective commit) is chosen by the app. Reasons for not adding automatic resolution such as LWW:

- The meaning of server-side rebase (order of receipt) does not need to change. The wire protocol, the Redux actions and the shape of LocalState do not change.
- "The same path" is only a necessary condition for a semantic conflict (`$inc`s commute with each other, and different paths can still conflict semantically). What the library can determine is
  path overlap; the resolution policy depends on the domain.
- Automatic resolution hides lost changes. With a notification, the app can show the difference and let the user choose.

### Classification (`SyncConflictKind` and `rebased`)

| §5.4 | Kind | Detection |
|---|---|---|
| (a) | `rebased` (notification only; not kept as a conflict) | Other clients' operations and local operations do not overlap |
| (b) | `samePath` (`paths`) | The changed paths of other clients' operations and local operations overlap (below) |
| (c) | `deleted` | The server returned NotFound to a push / pull / delete of a followed Entity |
| (d) | `unauthorized` (`reason`) | Unauthorized → `"unauthenticated"`, Forbidden → `"forbidden"` |
| (e) | `invalid` | A server error whose message starts with `"Validation Failed."` (whatever its type), or any other BadRequest |
| (f) | `unknown` (`reason`) | An unknown push / delete result (ADR-0009), an unknown write of the push result, a failed pull after a push, a pull timeout |

Error classification (`classifySyncFailure`) uses only the existing predicates and error types, and decides in this order: unknown result → Validation → NotFound →
Unauthorized / Forbidden → other BadRequest → anything else is not a conflict (NetworkFailed is subject to re-sending, not a conflict).
Errors not `at: "server"` are not classified by type (an error created by the client shows nothing about the server).
When `authorize` returns false, the server returns Unauthorized ("Authorization Required."), so an expired session and insufficient permissions
cannot be distinguished on the wire. Apps that want to distinguish insufficient permissions throw Forbidden from their definitions.

### Changed paths and overlap (sync-core, pure functions)

- `changedPaths(op)`: all 16 sp2 operators (`allUpdateOperators`; other `$` keys, such as the query `$and`, change nothing.
  Array operands are also ignored). No operator means `$set`. `$rename` gives both the original path and the new name. In sp2, the new name is a **literal key** under the same parent
  (not a path), so the new name of `{ "a.b": "x.y" }` is the key `"x.y"` of `a`.
  Paths are split into segments with `parseDocumentPath` and normalized (`a[0].b` and `a.0.b` are the same; a non-numeric index `a[x]` changes nothing).
  Output is in dot notation, with `.`, `\`, `[` and `]` inside a segment escaped with a backslash (`a\.b` is the single key `"a.b"`; `a.x\.y`.
  The new name `"c[0]"` is a key, not an index, so it is `a.c\[0\]` and does not overlap `a.c`). Broken brackets such as `a[` (also `a[0`, `a[0]b`, `a]`) and
  operands that throw when read (getters, Proxies) change nothing (the paths of other operands remain; no exception is thrown).
- `pathsOverlap`: the same path, or a segment-wise prefix (`a.b` and `a.b.c` overlap; `a.bc` does not).
- `overlappingPaths(local, remote)`: the overlapping paths on both sides. If empty, the two commute (property test: applying them in either order gives the same document).

### Excluding echoes of our own operations

The "other clients' operations" coming from the server can include our own operations: a pull after a stale push (containing our push), the VersionDiff of a push
being sent, a pull after an unknown push, and the masterOps of a push that re-sent operations that may already have been applied. So that merely editing the same field
twice is not reported as a conflict, `removeOwnOperations` removes our own operations. Our own operations are removed as an ordered subsequence, using the fact that the server applies one client's
operations in the order sent; if one operation of a VersionDiff is a merge of our own operations
(`mergeUpdateOperations`), it is removed as well. Comparison is done on normalized JSON copies.

The comparison is by value, so if someone else's operation is the same as ours (both `$inc {n: 1}` on the same field), it is removed as ours and not reported.
Therefore the removal is done only on paths where the response can really contain our own operations:

- The masterOps of a push response are the operations "from the push's base up to just before the push" (`Versioning.createPushCommandResult`). The base is
  the version the client last caught up to, and includes all of our operations known to be applied, so in an ordinary push the masterOps contain none of our operations.
  **No removal on the ordinary path** (identical `$inc`s are also reported as `samePath`).
- The only exception is a push that re-sends operations that may have been applied after the base: a push for an Entity with an unknown push (on a deduplicating
  server, if there are duplicates the response is the whole Entity and is not checked, but a node that does not deduplicate applies them twice), a push after `resolveUnknown(entity, "retry")`
  (until confirmed), and a push whose catch-up pull after removing confirmed commits failed (the removed, confirmed operations). Only then are
  the sent operations (in the last case, the confirmed operations) removed.
- A pull, a VersionDiff, and a pull after a stale push can contain sent operations, so our own operations that are being sent, unknown, or confirmed but still in commits (F1)
  are removed. Within this scope, someone else's operation identical to ours is not reported.
- With a server that does not deduplicate, if a push that was considered failed (NetworkFailed etc.) but was actually applied is re-sent, the echo is reported as someone else's operation,
  `samePath` (that operation has been applied twice, H7).

What the engine considers "our own operations": pushes being sent, unknown pushes, and those confirmed but still in commits (F1). A push
sends from the first commit, and while sending / blocked, commits are not removed in that lineage, so the sent commits are a leading part.
Those of an old lineage (commits left after a re-follow) are found by trustworthy ID.

### Where detection happens (engine)

| Path | Local | Server operations | source |
|---|---|---|---|
| push response (ordinary path) | The sent operations + commits added while sending | The response's `operations` (masterOps) | `push` |
| push response (pull after a stale response) | The sent operations + remaining commits | The pull's `operations` | `push` |
| pull | All commits (including sent ones with an unknown result) | The pull's `operations` | `pull` |
| VersionDiff (`patch`) | All commits (including those of the push being sent) and the operation of a `pushAndCommit` being sent | The diff's `operation` | `patch` |

The sent operations are included in the comparison, because the server applied (or will apply) them after the other clients' operations. When the overlap involves **commits not yet pushed**,
`keepLocal` / `discardLocal` are recommended; when it involves only sent operations (the server has already applied them after the others), only `dismiss` is recommended.

Responses that return the whole Entity (`hasEntity: 1`, a pull without `pulled`) have no operations, so nothing is decided (no inference from the diff of origin).
The engine only classifies results it already observes, and adds no synchronization logic. It adds no requests, writes or actions for notification.

### Notification API and retention

- `client.onSyncEvent(listener)`: all events (conflicts and `rebased`). Kind, Entity, tag, `paths`, `reason`, a formatted error
  (only `type` / `at` / `message` / `writeResult`; no stack or `detail`), and recommended resolutions (`resolutions`).
  For pull failures, pull-side resolutions are recommended (`unauthorized`: `reauthenticate` → `pull`, or `unfollow` if forbidden; `invalid`: `pull`).
  `unauthorized` / `invalid` from a pull failure disappear when a pull of that Entity succeeds.
- Failure conflicts are kept only for followed Entities (e.g. a failed delete of a non-followed Entity is not kept, because nothing would ever clear it;
  it is recorded in `state.error` as before).
- `client.getConflicts(entityName?, id?)` / `subscribeConflicts(listener)`: the current conflicts. The latest one per Entity and kind.
  However, `unauthorized` / `invalid` / `unknown` are kept one per side (the pull side, and the push / delete side): a rejected pull does not overwrite the conflict of a rejected
  push (and its candidate resolutions), and even if a pull then succeeds, the push-side conflict does not disappear while the rejected commits remain.
  The same frozen array is returned until it changes (for `useSyncExternalStore`). Cleared with `dismissConflict(entity, kind?)`.
- Events are delivered **right after** the corresponding LocalState write (while the engine computes the write, they are queued, and they are flushed after
  the write). The LocalState a listener reads matches the event, and an operation started by a listener does not get between the engine's read and write.
  Exceptions in listeners are reported (default `console.error`; changed with `onSyncListenerError`), and the operation continues.
- The meaning of the single `state.error` slot does not change (the same errors are recorded as before).

**Retention is in memory only, not in LocalState.** Reasons:

- A conflict is a notification derived from observed responses, and the same event cannot be reproduced after a restart (the `unknown` block itself is an in-memory record, ADR-0009).
  If persisted, notifications that do not match the actual state after the restart would remain.
- LocalState and the Redux actions do not change, so the compatibility tests (golden, the 3-path differential test) hold as they are.
  No action such as `phenyl/conflict` is created (apps that want to feed events to Redux DevTools can dispatch them from `onSyncEvent`).
- The information needed after a restart (unsent commits, `unreachedCommits`) is already persisted (ADR-0014).

When conflicts disappear: when the engine knows, per kind, that it "no longer holds" (a push is confirmed → failure conflicts, and `samePath` about commits not yet pushed
(the ones recommending `keepLocal`; that push sent them); a pull succeeds → `deleted`, and `unknown` that a pull resolves;
a block is lifted → the unknown-result `unknown`), when the Entity's lineage is renewed (follow, unfollow,
delete, `resolveUnknown`, logout, reset), and on `dismissConflict`. `samePath` about a push the server has already applied is a notification, so it does not disappear when the push is confirmed.
Listener exceptions are reported to `onSyncListenerError` (an option of `createClient` / `createRedux` / `SyncEngine`).

### Resolution helpers (called explicitly by the app)

Combinations of existing operations; no new actions are created (the same for both front-ends):

| Helper | Meaning |
|---|---|
| `keepLocal(entity)` | Pushes the commits as they are. The server applies them after the other clients' operations (nothing is merged). `samePath` disappears when the push is confirmed (remains on failure / rejection) |
| `discardLocal(entity)` | Discards the local commits and takes the server's state: re-follows with the confirmed origin / versionId (this renews the lineage, so conflicts, unknown-result blocks and `unreachedCommits` entries also disappear; responses in flight are treated as belonging to the old lineage), then pulls. An unknown push may have been applied on the server. Not for `deleted` (the pull gives NotFound): unfollow instead |
| `retryPush(entity, { acceptDoubleApply? })` | Clears the failure conflict and pushes again (after re-login, etc.). If there is an unknown push / delete, by default it does not give up implicitly: if the server has proven deduplication, it sends as a safe re-send (ADR-0012); otherwise the push is refused (outcome `unknown`) and the `unknown` conflict remains. Only with `acceptDoubleApply: true` does it first call `resolveUnknown(entity, "retry")` (with a server that does not deduplicate, this may apply twice, ADR-0009) |
| `resolveUnknown` / `pull` / `unfollow` / `dismissConflict` | Existing |

In React, `useConflicts(entityName?, id?)`.

## Consequences

- Additive only: the wire protocol, the Redux actions, the shape of LocalState, `state.error` and outcomes do not change.
- Notifications do not cross processes. Unsent commits right after a restart are detected again on the next push / pull.
- `samePath` is path overlap, not a semantic conflict (`$inc` vs `$inc` (even with the same value), and `$push` vs `$push` on an array, are also reported).
  However, in pulls and VersionDiffs, someone else's operation identical to our sent operation is removed as an echo and not reported.
  Conversely, nothing is detected for responses that return the whole Entity.
- Other clients' operations visible in the pull after a stale push response are only those within the range that pull brought. Other clients' operations applied via VersionDiff in the meantime
  are compared at `patch` time (including against the commits of the push being sent).
- A confirmed push clears `samePath` about commits not yet pushed. If only part was sent with `push({ until })`, notifications about the remaining commits
  also disappear (they are detected again on the next push / pull).
- `catchUpAfterDiscardedPush` (the catch-up pull for a success response discarded by a re-follow) and the pull after removing confirmed commits are not classified (because they deal only with
  the state after the lineage changed / our own confirmed operations). Unexpected exceptions in post-push processing (those recorded in `state.error`) are not classified either.
- Removal of our own operations relies on comparing identical operations. If the server rewrites operations (a definition's normalize, etc.), echoes look like
  other clients' operations, and `samePath` may be over-reported (resolving only clears the notification; the data does not change).
