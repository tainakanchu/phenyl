# ADR-0007: Keep the client's internal operation IDs in LocalState

- Status: Implemented (Phase 2)
- Date: 2026-12-18
- Related: ADR-0002, ADR-0003, ADR-0004

## Context

Commit identity is currently determined by "reference equality → deep equal", and misidentification is prevented by lineage (generation / epoch).
Even so, the following problems remain (`synchronization.md` §8, §9).

- N3: if `phenyl/replace(saved state)` is done right after `phenyl/reset`, commits that were being sent are restored and re-sent, and applied twice on the server.
- H8 / N4: `unreachedCommits` is managed by count (`commitCount`), so after a re-follow old entries remain, or point to different commits, and so on.
- When state is persisted and restored with redux-persist etc., references are lost and the check relies on deep equal alone.
- The Phase 6 protocol extension (server-side deduplication, ADR-0004) requires the client to have a stable ID for each operation.

Options:

1. Add an optional `commitIds?: string[]` to `LocalEntityInfo` in LocalState.
2. Keep IDs only in the engine's internal memory (a WeakMap etc.; lost after a restore).
3. Do not introduce them until Phase 6.

## Decision

Adopt option 1.

- Add `commitIds?: string[]` to `LocalEntityInfo`. It has the same length and order as `commits`, and holds the client-generated ID of each commit.
- The format of sp2's `UpdateOperation` (the elements of `commits`) itself does not change.
- Existing data without IDs (state persisted by an old version) is filled in on load / on the first transition. Filled-in IDs are treated as "identity cannot be confirmed", and are checked, as before, by deep equal + lineage.
- IDs do not go on the wire (until Phase 6). `PushCommand` does not change. (From Phase 6 they are sent as `PushCommand.operationIds`; ADR-0012.)
- Generating an ID is a side effect, so it is not put in sync-core (pure functions); the engine generates IDs and passes them to sync-core as arguments.
- `unreachedCommits` will be replaced with an ID-based scheme in the future (the count stays alongside for compatibility).

## Consequences

- The LocalState format change is "additive only", and state in the old format can be read as is. If the new format is read by an old version, `commitIds` is ignored (but if the old version changes commits, the lengths diverge, so the fill-in process also handles length mismatches).
- N3 and H8 / N4 are expected to be solved by ID checks.
- If the same IDs are sent in Phase 6 as an optional field of `PushCommand`, this connects to server-side deduplication (the solution to H7). ✅ Implemented in ADR-0012.

## Implementation notes (implemented in Phase 2)

- **Data**: `LocalEntityInfo.commitIds?: string[]`, `UnreachedCommit.commitIds?: string[]` (both optional, additive only).
  `PushCommand` (wire) does not change.
- **sync-core (pure)**: `commit(s, op, id)`, `planPush` also returns `ids`, `applyPushResult(s, { baseVersionId, operations, ids }, result)`.
  If both the state and the sent data have IDs, matching is done by ID (the leading match is determined by ID; on the stale path, commits that carry a trustworthy ID that was sent are removed regardless of position).
  If either lacks IDs, it is reference equality → deep equal as before. A state without IDs yields a state without IDs (the classification in the differential test is unchanged).
- **Legacy IDs**: `ensureCommitIds(s, makeId)` assigns IDs starting with `"legacy-"` when `commitIds` is missing or its length differs from `commits`.
  Legacy IDs are unique, but "filling in the same commit twice gives different IDs", so they are **never used as grounds for judging two commits to be different** (comparisons involving legacy IDs fall back to deep equal).
  The public `LocalStateUpdater.commit` / `revert` keep the alignment if that Entity's `commitIds` is complete (`commit` does `$push` of a new legacy ID;
  `revert` removes the ID at the same position as the removed commit. ID-F1: the IDs of other commits, especially IDs in the confirmed-ID registry, are kept), and do `$unset` if it is not complete
  (verification review N1(a). Previously, `revert` → `commit` restored only the length, leaving misaligned IDs). The reason the ID from `commit` is not made a trustworthy ID is that
  if the output (a value) is dispatched twice, two commits with the same ID are created, and a single confirmation could remove both.
  Even so, changes that break alignment while keeping the length (an old version doing `revert` and then `commit`, the app rewriting LocalState itself, etc.) cannot be detected by length. As defence in depth,
  as soon as **an ID that contradicts a known (ID, operation) pair** is found (an ID equal to a sent ID or a confirmed ID is attached to a commit that is not equal to that operation by reference equality, deep equal, or deep equal between JSON copies),
  none of the IDs in that state are trusted (nothing is confirmed by ID, it falls back to deep equal, and `commitIds` is removed from the transition result → legacy IDs are reassigned on the next load).
  Misalignment where no contradiction is observed (an ID is attached to a different commit, but that commit is deep equal to the sent / confirmed operation) is treated the same as the previous deep equal behaviour.
  The comparison between JSON copies was added because operations whose values change in a JSON round trip (containing `Date`, `undefined`, etc.) "contradicted" their own IDs after being restored from persistence,
  so that none of the IDs were trusted, and confirmed commits could not be matched by deep equal and were re-sent (verification review N1. This note previously said "it just falls back to deep equal",
  but that meant double application). For operations that cannot be converted to JSON (BigInt, circular references), the deep-equal verdict (contradiction) is kept: a false "contradiction" only returns to the deep equal behaviour from before IDs were introduced,
  whereas a false "match" could remove, by ID alone, a commit that was not sent (loss).
- **Generation**: the `createOperationId` option of `SyncEngine` / `createClient` / `createRedux` and `createMiddleware`
  (by default `crypto.randomUUID()`; if unavailable, 22 characters from `crypto.getRandomValues()`; if that is also unavailable, time + an in-process counter + `Math.random()`.
  `randomStringWithTimeStamp()` is not used, because it computes the time but returns only the `Math.random()` characters. It is used to generate action tags, so it is not changed).
  In Redux, tags are generated by `ActionCreator`, so Redux does not get an option equivalent to `createTag`.
  The engine generates IDs, and the Redux action payload does not change. The signatures of the public `LocalStateUpdater` API do not change (the engine uses an internal builder).
  The only change in output is that `commit` / `revert` gain an `entities.<name>.<id>.commitIds` key (one of `$push` / `$set` / `$unset`) (additive only; see above and docs/migration.md).
  push / repush persist the legacy IDs in the same assign as the write of the network request.
- **Confirmed-ID registry**: the engine keeps in memory, per Entity (`entityName` + `id`), the trustworthy IDs of pushes known to have been applied by the server, paired with the operations sent.
  The limit is the most recent 1000 per Entity, but **the IDs of a push being recorded and the IDs still in that Entity's commits are not evicted** (so it may hold more than the limit).
  The number of Entities is limited to 1000 by default; when exceeded, the Entity with the oldest record is forgotten first, but the Entity being recorded and Entities with commits in LocalState are not forgotten (verification review N4).
  A commit copied to a different Entity (by `phenyl/replace` etc.) is not considered confirmed for that Entity.
  A commit is considered confirmed only if the ID matches **and the operation is equal to the recorded operation** (reference equality, deep equal, or deep equal between JSON copies). If there is a commit whose ID matches but whose operation differs, the IDs of that state are not trusted (nothing is removed).
  IDs are recorded when a well-formed success response is received (`entity` / `operations` present according to `hasEntity`, and `versionId` a string or null) (before the write; kept even if the write does not land: F1),
  and for success responses discarded by the lineage rule (N3 across a reset, etc.). A malformed response is treated as "unknown whether applied": nothing is recorded, the commits are kept and an error is recorded (not recorded if the response belongs to a discarded lineage).
  Before deciding what to send, push / commitAndPush / pushAndCommit / repush remove commits whose IDs are in the registry and pull that Entity
  (with the same `pullUntilApplied` as after a stale response, in a single assign. Even if the pull fails, the removal is done, and a "push succeeded, follow-up pull failed" error is recorded under the tag).
  If the write of the removal does not land, nothing is sent. The public pull also removes commits in the registry when applying its response (so head does not count them twice).
  The `until` of a push after removal is counted from the front of the commits remaining after removal (at most `until` commits are sent).
  The "push succeeded, follow-up pull failed" error recorded when the removal pull fails is cleared when a push of the same Entity by the same operation (same tag) is applied (only if the tag of that error also matches; an entry for a different Entity in repush does not clear it).
  That mapping (tag → Entity) is forgotten when the operation finishes for that Entity (for repush, when all entries finish) and on logout / reset (verification review N4).
  - If the writer throws while the effect of writing the push response cannot be observed (the tag is already gone due to `phenyl/replace`), the error message is prefixed with
    `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` (verification review N3). The push has been applied on the server, so the app must not re-commit on this error.
  - Rewriting or reverting that Entity's commits while its push is being sent is not supported (verification review N2. Double application and loss are possible, as before IDs were introduced.
    docs/synchronization.md §7).
  - The registry is in memory only: it is emptied when the app restarts. "Re-sending after a lost response" across a restart (H7) is handled by the Phase 6 protocol extension (server-side deduplication with IDs on the wire).
  - It is not cleared across logout / reset: IDs are unique per commit, so wherever a commit comes back from (`phenyl/replace` after a reset, etc.),
    a commit with that ID is the very commit the server applied, and must not be re-sent. This is a fact about the server, not session state.
- **unreachedCommits**: a push that failed with NetworkFailed records the IDs of the commits sent (only IDs not already in an existing entry; `commitCount` is their number).
  repush sends the commits that remain, by ID (the prefix from the head up to the last of them), and removes, without sending, entries all of whose IDs are gone.
  However, it removes them only if the state's IDs are complete and trustworthy (not reassigned as legacy on this load, and containing no legacy IDs);
  otherwise (legacy IDs added by the public `LocalStateUpdater.commit`, `commitIds` removed, written by an old version, etc.) it sends the entry's `commitCount` commits from the head (the previous count-based behaviour).
  Entries without `commitIds` (written by an old version, or legacy IDs that were not persisted) are handled by count as before.
  follow / followAll / setSession and login (with a user) remove that Entity's entries (N4. From Phase 6, setSession and login do not remove them if the user's Entity has commits: ADR-0014).
