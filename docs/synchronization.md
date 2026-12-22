# Synchronization

This document summarizes the rules of Phenyl's Git-like synchronization, the defects confirmed in the current implementation, the constraints of the current protocol, and the mapping between the specification and the tests.

- "Confirmed" = a fact observed by a reproduction test. "Guess" = an inference from the code, not verified.
- Tests:
  - Recording and reproducing the old behavior: `modules/redux/test/spec/sync-reliability.test.ts` (H1–H5), `sync-reliability-2.test.ts` (H6–H11)
  - Fixes for the Phase 1 review findings (A–D, H): `sync-reliability-3.test.ts`
  - Pure functions: `modules/sync-core/test/*.test.ts`
  - Fixes for the second review's findings (N1, N2): `sync-reliability-4.test.ts`
  - Old-vs-new differences: `modules/redux/test/differential/legacy-vs-core.test.ts` (the old implementation is a frozen copy in `test/differential/legacy/`)

## 1. Data model

```
entities[entityName][id] = {
  origin:    the Entity confirmed by the server (as of versionId)
  versionId: the server's version ID corresponding to origin
  commits:   unconfirmed local operations (array of sp2 UpdateOperation)
  head:      update(origin, ...commits); null if commits is empty
}
```

Invariants:

- **I1** `head === null ⇔ commits.length === 0`; otherwise `head ≡ update(origin, ...commits)`
- **I2** A local commit is either "still in commits" or "confirmed by the server"; it never disappears silently
- **I3** An operation confirmed by the server is applied to origin exactly once
- **I4** origin always matches "the snapshot as of the server's versionId"
- **I5** versionId / origin are never rolled back by an old response

## 2. Server-side rules (`modules/central-state/src/entity-client.ts`, `versioning.ts`) — confirmed

- An Entity has `_PhenylMeta.versions` (the latest 100 entries, `{ id, op }`). `op` is the JSON of the applied operation.
- **push**: read the Entity → `masterOperations = (ops after the client's versionId, up to before the push)` →
  apply the sent operations **in order to the latest Entity** (no conflict detection or rejection by versionId) →
  respond `{ hasEntity: 0, operations: masterOperations, versionId }`.
- If the client's versionId is null or older than 100 entries, the standard `validatePushCommand` rejects it with BadRequest ("Too many diffs").
  A `hasEntity: 1` (whole Entity) response only happens when a custom validator is used.
- The Entity in a `hasEntity: 1` response is not `stripMeta`-ed, and `_PhenylMeta` leaks to the client (`createPushCommandResult` in `versioning.ts`).
- The push is one atomic write, on the condition that the Entity has not changed since it was read; otherwise it starts again (ADR-0022). `versionId` is the push's own last version, so a client that applies
  `masterOperations` and its own operations has exactly that version, whatever was written since. On a database without transactions, several operations are written one by one under a lock (`_PhenylMeta.locked`); if others wrote in between, the response is `hasEntity: 1`. Up to 4.x this was so for every push.
- (Up to 4.x) For a push of 1 operation, the `$unset` that releases the lock gets mixed into the version's `op` and is returned to other clients as part of the diff.
- **pull**: the sequence of ops after versionId, or the whole Entity when the versionId is unknown.
- **delete**: a command with an `id` key deletes by id even if it also has `where` (if the id is null / undefined, nothing is deleted). If there is no `id` key and there is a `where`, all matching entries are deleted. The response's `n` is the number actually deleted (0 for a non-existent id). memory-db and mongodb behave the same (D41, D42, D44. The payload of a `DELETE` query string is not validated, so this guarantees that a command that names an id never deletes multiple entries).
- **VersionDiff** (WebSocket delivery): those from `updateById` / `push` have no `operation`. Only those from `updateMulti` have it.
  For a push with multiple operations, `prevVersionId` is an intermediate version.

## 3. Client-side rules (`@phenylene/sync-core`)

At send time, `sent = { baseVersionId, operations }` is recorded and checked when the response arrives.

| Transition | Condition | Result |
|---|---|---|
| push response (diff) | `versionId === baseVersionId` and the sent ops are at the front of commits | `origin = update(origin, ...masterOps, ...sentOps)`, remove the sent ones from commits, update versionId |
| push response (whole) | Same as above | `origin = entity`, **keep the remaining commits and re-apply them** |
| push response (stale) | versionId changed after sending, or the sent ops are not at the front | Remove the sent ones from commits (because the server has applied them). Leave origin / versionId unchanged and return `needsPull` (ADR-0003) |
| pull response | `versionId === baseVersionId` | Update origin with the diff or the whole Entity and re-apply commits (commits are kept even for a whole-Entity response) |
| pull response (stale) | versionId changed after sending | Do nothing |
| VersionDiff | Has `operation` and `prevVersionId === versionId` | Apply to origin |
| VersionDiff (other) | No `operation` / mismatch | Do nothing (do not advance versionId). Pull if necessary |

Commit identity is determined by **Operation ID** (ADR-0007): each commit has a client-generated ID in `LocalEntityInfo.commitIds` (same length and order as `commits`),
and `ids` are also recorded in `sent` at send time. If both the state and `sent` have IDs, matching is done by ID
(the front match is determined by ID. On the stale path, in addition to the front-matching ones, commits that have a sent ID are removed regardless of position).
Even if an operation with identical content is committed again, its ID differs, so it is not mistaken for a confirmed one (pinned by sync-core unit tests and property tests).
When there are no IDs (state written by an older version, or state where the length of `commitIds` differs from `commits`), matching is done as before by "reference equality → deep equal".
In that case the engine fills in IDs starting with `"legacy-"`, but a legacy ID is never used as grounds for deciding two commits are "different" (because filling in the same commit twice gives different IDs).
The public `LocalStateUpdater.commit` / `revert` keep the alignment when that Entity's `commitIds` are complete (present and the same length as `commits`) (ID review ID-F1):
`commit` `$push`es a new legacy ID together with the operation, and `revert` removes the ID at the same position as the removed commit (`$set`. Which commit is removed is, as before, "the last deep-equal one").
The IDs of other commits remain as they are, so commits in the confirmed ID registry continue to be removed by ID. The reason `commit` uses a legacy ID is that
if its output (the value) is dispatched twice, there would be two commits with the same ID, and with a trusted ID one confirmation could remove both (legacy IDs are used neither for confirmation nor for deciding "different").
When `commitIds` is missing or has a different length, it is `$unset` (ID review N1(a). Previously, `revert` → `commit` restored only the length, leaving misaligned IDs behind).
After `$unset`, the engine reassigns legacy IDs to the commits and matches them by deep equal as before.
If the application rewrites the LocalState itself (e.g. changing only commits with `phenyl/replace` / `phenyl/assign`), the alignment can break even if the length is the same. So, as defense in depth,
if the same ID as a sent ID (or an ID in the confirmed ID registry) is attached to a commit of a different operation, the IDs in that state are considered misaligned and are not used at all
(nothing is confirmed by ID; matching is done by "reference equality → deep equal", and `commitIds` is dropped from the transition result). A commit that was not sent is never discarded as confirmed because of shifted IDs
(pinned by sync-core unit tests and property tests, and by redux's sync-reliability-8 [R1] and sync-reliability-9).
An operation is judged "different" only if it is not equal by any of reference equality, deep equal, or **deep equal between JSON copies** (`JSON.parse(JSON.stringify(op))`).
A JSON copy of the LocalState (persisting and restoring with redux-persist etc., `phenyl/replace(JSON.parse(JSON.stringify(state)))`) keeps the IDs, but does not fully reproduce the operations
(keys whose value is `undefined` disappear, and Dates become strings). Previously the judgment used deep equal only, so such a copy "contradicted" its own IDs,
all IDs went unused, and confirmed commits were resent (double application; ID review N1).
For operations that cannot be turned into JSON (BigInt, circular references), the JSON comparison is treated as "not equal", and the deep-equal judgment (contradiction) is used as is.
Wrongly deciding "contradiction" only falls back to comparison without IDs (the deep-equal behavior from before IDs were introduced), but wrongly deciding "match" could remove,
by ID alone, a commit that was not sent as confirmed (loss). Operations that cannot be turned into JSON also never arise from a JSON copy, so the safe side, "contradiction", was chosen.

**Constraint of comparison without IDs**: if commits are replaced by follow / reset etc. while a push is in flight, and an operation with identical content is committed again,
deep equal can mistake it for a confirmed one (pinned by `sync-core` unit tests).
For this reason, **the caller guarantees the lineage** remains a precondition of sync-core. The engine of `@phenylene/sync-client` keeps a
generation per Entity, and discards, without passing it to sync-core, any response whose generation changed after sending (§7).
The rule on the stale path "treat the front-matching ones as confirmed" (`countLeadingMatches`) is kept for the case where versionId advanced by pull / VersionDiff within the same lineage.

## 4. Problems confirmed in the current implementation (v4.2.0 `@phenyl/redux`)

| ID | Case | Verdict | Old behavior (confirmed) | After Phase 1 |
|---|---|---|---|---|
| H1 | commit B during a push, diff response | Correct | A in origin, commits=[B] | Same |
| H1' | Same as above, whole-Entity response | **Bug** | B disappears (commits=[]) | ✅ Fixed (the remaining commits are kept) |
| H2 | Applying a VersionDiff (patch) | **Bug** | Only versionId advances and origin is unchanged. Not recovered by later pulls either | ✅ Fixed (applied only when it has an operation and prevVersionId matches; otherwise ignored). However, most VersionDiffs from real servers have no operation, so in practice they are "ignored". The application needs to pull |
| H3 | Concurrent pushes to the same Entity | **Bug** | The second one sends [A,B] with the same versionId, and A is applied twice on the server | ✅ Fixed (communication for the same Entity is serialized, and the second one sends the commits as of its start from the new versionId) |
| H4 | A pull response arrives first during a push | **Bug** | A is applied twice to origin | ✅ Fixed (serialization) |
| H5 | Whole-Entity pull response with local commits | **Bug** | Unconfirmed commits disappear | ✅ Fixed |
| H6 | Push response after logout | **Bug** | An error is recorded / with a whole-Entity response, a logged-out user's Entity comes back | ✅ Fixed (covers push / pull responses and failures, and delete failures. If the Entity is gone or the generation has changed, nothing is confirmed or recorded and the response is discarded. This includes the case where the Entity has been followed again (for a success response, it pulls in the new lineage; N2). Replacement by `phenyl/replace` does not change the generation, so it is not covered) |
| H7 | Response lost after the server saved → repush | **Protocol constraint** | Applied twice on the server | ✅ Resolved (Phase 6, ADR-0012): with a server that deduplicates and a client with `operationIdDedup: "auto"` (default), the resend is sent with the same Operation ID and the server skips it (the same after an application restart, thanks to the persisted IDs). With an old server, `"off"`, commits with legacy IDs, or outside the ID window (the latest 100 versions), it is as before |
| H8 | Count management of unreachedCommits | **Bug (partly)** | A success of an old push wipes out the newer failed ones / repush gets stuck on an unfollowed Entity, etc. | ✅ Fixed: serialization removes losses caused by ordering. unfollow / successful delete removes the corresponding entry; repush discards entries whose Entity is gone and continues with the rest; entries with nothing to send are removed without sending; failures after logout / unfollow do not add entries. Phase 2 made entries Operation-ID-based (`commitIds`. repush sends only the commits still present by ID, and entries where none remain are removed without sending. Following again removes the entry: N4). Old entries without `commitIds` remain count-based |
| H9 | commit B during pushAndCommit | **Bug** | B disappears (because it slices by the number sent) | ✅ Fixed |
| H10 | Reordering of network.requests | Correct | — | — |
| H11 | An old pull response arrives after a push | **Bug** | versionId is rolled back, and the next pull applies twice | ✅ Fixed (in addition to serialization, a pull response whose baseVersionId at send time differs from the current versionId is not applied) |
| A | Followed again while a push was in flight, and committed an operation with identical content | **Bug (found in the Phase 1 review)** | The stale path mistook the new commit for a confirmed one and removed it (the second operation is never sent) | ✅ Fixed (generation rule) |
| C | Stale push response | **UX defect (first version of Phase 1)** | Removal of commits was reflected first, so the operation appeared to vanish from head until the subsequent pull completed | ✅ Fixed (reflected in a single assign after the pull) |

Others (confirmed, not fixed):

- `pull` / `logout` reject the dispatch on failure and are not recorded in `state.error` (asymmetric with other actions). Kept for compatibility.
- `network.isOnline` does not go back to true even after a successful repush.
- NetworkFailed in pushAndCommit does not set offline / unreachedCommits.
- `ActionCreator.setSession(session, user)` does not pass a versionId, so it does not follow the user (Phase 3 added a third argument `versionId`; it follows if one is passed).

## 5. Handling network failures (policy under the current protocol)

| Failure | Determinable? | Policy |
|---|---|---|
| Failure before sending | Yes (NetworkFailed and not sent) | Keep in commits; may be resent |
| Failure during server processing (the `detail.writeResult: "notApplied"` mark, or anything other than `InternalServer` without a mark) | Yes | The server has applied nothing. Keep in commits. Authorization / Validation rejections are notified to the application (`unauthorized` / `invalid`, §8.2. However, an error whose `message` starts with `FOLLOW_UP_PULL_ERROR_PREFIX` is a failure of the pull after a successful push, not a rejection of the push. See "Error for a successful push followed by a failed pull" in §7) |
| The `"unknown"` mark, `InternalServer` without a mark (old server), malformed push response | **No** | The server does not know whether its write was applied (its answer was lost, a push stopped halfway on a database without transactions, a throw after execution), or an old server cannot tell. Same as a timeout, "result unknown": record an error with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` (`DELETE_RESULT_UNKNOWN_ERROR_PREFIX` for delete), keep the commits, and do not push that Entity. Check immediately with a pull; if the versionId at send time comes back, it was not applied, so the block is released (treated as a failure. For delete, released if the Entity exists, regardless of versionId). The check assumes the client was at the server's latest at send time; if it was behind, it can only be resolved by `resolveUnknown` or following again. Otherwise it is resolved by a later pull, `resolveUnknown`, or following again (regardless of whether `requestTimeoutMs` is set. ADR-0009 "Server markers and InternalServer", "Confirmation by pull") |
| Response lost / timeout after a successful save | **No** | "Result unknown". Automatic resending of non-idempotent operations risks double application (H7). A push that timed out with the opt-in `requestTimeoutMs` records an error with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` and keeps the commits, but does not push that Entity until it processes a late response that indicates the result (a well-formed success response, or a server error indicating it was not applied) (or until `resolveUnknown` / following again). A delete that timed out also stops pushes in the same way (ADR-0009). Phase 6 (ADR-0012): once it has confirmed from a response that the server deduplicates, the next push resends with the same Operation ID and confirms it (no blocking) |
| Coming back online | — | Detecting connectivity is up to the application (`offline()` / `online()`). `isOnline` does not stop pushes. After coming back, `resume()` (pushes all Entities that have commits. Automatically from `online()` with `resumeOnOnline`. ADR-0014) |
| Restart | No (it is unknown whether a send was in flight) | ADR-0014: what is persisted is `entities` (`head` is recomputed on restore), `unreachedCommits`, and `session` if chosen. `network.requests`, `isOnline`, `error`, and the engine's in-memory records (confirmed IDs, unknown-result pushes, proof of deduplication) are not carried over (blocks are released too). After `restoreLocalState`, `resume()` pushes all commits (including commits that were in flight). If there are trusted IDs they are sent with the IDs, so with a server that deduplicates they are applied only once. With an old server or commits without IDs, a push the server had applied while it was in flight can be applied twice (H7). The operation of an in-flight `pushAndCommit` disappears locally (if it was applied, it appears with a pull). Unsaved changes within the throttle window are lost (`flush()`) |
| Session expiry | Yes (401 family) | Keep commits and push after logging in again (`reauthenticate` → `retryPush` of `unauthorized`, §8.2) |
| Late responses after logout / following again | Yes | Responses and failures whose generation changed are discarded, and nothing is confirmed or recorded (Phase 1). A success response is discarded, and if the Entity is still followed, the new lineage is caught up with a pull (N2. If stale, it re-pulls up to 3 times in total; N2-R1) |

## 6. Specification coverage

| Specification | Tests | Status |
|---|---|---|
| I1 head consistency | sync-core property test (checked at every step) / redux random operation sequences (middleware level, every step) | ✅ |
| I2 no loss of commits | sync-core property (event sequences including following again. After all responses are delivered and a final pull, checks that every commit, except those discarded unsent by following again, exists exactly once both in the local head and on the server) / redux H1', H5, H9, [A] | ✅ (Note: the property uses unique tokens, so it does not cover misidentifying commits with identical content. That is verified by redux [A]) |
| I3 no double application (client) | sync-core property (`$push` of unique tokens) / redux random operation sequences (tokens on the server and in head) / redux H4, H11 | ✅ |
| I3 no double application (server, concurrent pushes) | redux H3 | ✅ |
| I3 no double application (lost response) | redux H7 (`sync-reliability-2.test.ts`. Without IDs, applied twice as before; with IDs, once) / deduplication mode of redux random operation sequences (no H7 exception. 1000 runs × 3 seeds) / `operation-id-dedup.test.ts` (including restarts) | ✅ (with a server that deduplicates. ADR-0012) |
| I4 origin = server snapshot | sync-core property / redux random operation sequences (checked against the real server's snapshot for each versionId) | ✅ |
| I5 no rollback | sync-core property / redux H11 | ✅ |
| I2 no loss of commits, convergence (middleware level) | redux random operation sequences (`random-operation-sequences.test.ts`. Real in-memory server, 2 Entities, delivery of responses in arbitrary order, holding, NetworkFailed, updates by others, patch, following again / unfollow, resolveUnknown. Each token has a range [min, max] of occurrence counts on the server; at each step, if the count is ≤ max and min ≥ 1 it is "either on the server or local", and after everything is flushed it is within the range (normally "exactly once"). A commit discarded by following again / unfollow is fixed to its count on the server at that time (+1 only if it was in flight; one that was not in flight never reaches the server afterwards). A pushAndCommit operation may disappear only if the harness failed the push carrying it, it was discarded by following again, or it was refused by an unknown-result push (otherwise it is a failure). It also generates pushes whose response is lost after being applied (H7. NetworkFailed, or InternalServer without a mark = unknown result, going through confirmation by pull and resolveUnknown), and increments max by +1 only for the tokens they carried (in Phase 6 deduplication mode (an engine that sends IDs and a server that deduplicates), no +1: twice is a failure. Confirmed with 1000 runs × 3 seeds). To avoid vacuous passes, it checks lower bounds on how often held pushes, patch application, following again to an old snapshot, overlapping requests, response loss after application, unknown results, and failures of old lineages are reached) | ✅ |
| Lineage (generation) rule (middleware level) | redux random operation sequences (checks at each step that even if a push / pull sent before following again / unfollow fails, that failure is not recorded in `state.error` and unreachedCommits does not grow, and that right after following again / unfollow there is no unreachedCommits entry for that Entity (N4). Confirmed that it fails with a mutation where `isSameLineage` ignores generation) / redux H6, [A] | ✅ |
| Agreement of the 3 paths (random operation sequences) | redux random operation sequences (LocalState, settle, server and request sequence at each step for Redux / `createClient` / Redux-backed client) | ✅ |
| Differences from v4.2.0 are limited to known bug categories | redux random operation sequences (run side by side with the frozen v4.2.0 middleware. Per Entity, fails unless, by the step at which the projection (origin / versionId / commits, unreachedCommits entries, the type of the last error of that Entity's operations, the settle of each operation, the server's Entity, in-flight requests) first diverges, the preconditions of H2 (including patch to an Entity that is not followed), H3/H4/H11, H6, H8 (including entry removal by following again / unfollow, N4), or H9 hold for that Entity. A push whose response is lost after being applied (H7) has the same result as v4.2.0 (confirmed with 1000 runs × 3 seeds that it does not diverge even without including it in the preconditions). The choice of communication is also per Entity. Unknown-result pushes and resolveUnknown do not exist in v4.2.0, so they are not generated. H1' and H5 are unreached because this generator never causes whole-Entity responses; they are covered by the pure-level `legacy-vs-core.test.ts`) | 🟡 H1' and H5 unreached |
| Reaching every branch of the transitions | sync-core property (normal diff / normal full / stale prefix / stale non-prefix / pull stale are always passed at least once via hand-written examples + counting) | ✅ |
| No intermediate state shown on a stale push | redux [C] (a store subscriber never observes a state that does not contain A) | ✅ |
| No mixing across sessions or lineages | redux H6, [A] (for each trigger: follow / followAll / setSession / logout / reset), [B] | 🟡 Push / pull responses and failures and delete failures are ✅ (generation rule). Replacement by `phenyl/replace` and recording of login failures are not covered |
| Unrelated Entities keep their references | sync-core (returns the same reference) | 🟡 Not verified for Redux as a whole |
| Distinguishing authorization and validation rejections | client `sync-events.test.ts` (order of decisions in `classifySyncFailure`) / redux `conflicts.test.ts` (returns Unauthorized, Forbidden and Validation from definitions on a real in-memory server, and checks `unauthorized` / `invalid` with both `createClient` and the Redux-backed client) | ✅ (ADR-0015) |
| Detecting same-property conflicts | sync-core `conflict.test.ts` (change paths of all sp2 operators, per-segment overlap, removing own operations. property: non-overlapping operations commute, overlap is symmetric) / redux `conflicts.test.ts` (`samePath` / `rebased` on push, pull, VersionDiff, and the pull after an old push response; not reported for echoes of own operations. Both front-ends) / react `conflict-hooks.test.tsx` (`useConflicts`. Also on React 18) | ✅ Notification only (ADR-0015) |

## 7. Behavior changes of the Redux middleware introduced in Phase 1 (compatibility risks)

- Communication for the same Entity (push / commitAndPush / pushAndCommit / repush / pull / delete) is serialized.
  - The tag of a waiting request goes into `network.requests` when it starts executing (for commitAndPush, at dispatch time).
  - The `until` of `push` is counted against the commits at the time execution starts.
  - **Head-of-line blocking**: a request that never gets a response stops all subsequent communication for that Entity.
    There is no timeout by default. Phase 2 added the opt-in `requestTimeoutMs` (a push that timed out is treated as "result unknown"; ADR-0009).
  - If the Entity disappears by unfollow / logout while waiting, the waiting operation resolves without communicating.
    In that case **the resolve value differs by operation**: `push` resolves with the original action (the return value of `next(action)`),
    `pushAndCommit` / `pull` with an empty `phenyl/assign`, and `commitAndPush` with a `phenyl/assign` that removes the tag. Kept as is for compatibility.
- **Generation (lineage) rule**: the middleware keeps a private generation per Entity,
  and updates it on `follow` / `followAll` (each Entity) / `setSession` / `login` (when it replaces the user's info (if the user's Entity has commits, ADR-0014 "session": the commits are kept, and if a push is in flight etc., neither the info nor the lineage is changed)) / `unfollow` / successful `delete` / `logout` / `phenyl/reset`.
  A communication task records the generation at the time it read the commits to send, and if the generation has changed when the response (or failure) arrives:
  - It does not confirm or remove commits, and does not change origin (the application replaced the state, so the response belongs to an old lineage).
  - It does not record error / `isOnline: false` / unreachedCommits.
  - If the response is a **success**, there was no logout / reset after the push was sent (see "session boundary" below), and the Entity is still followed
    (it may have been followed again with an old snapshot by `follow` / `followAll` / `setSession` / `login` with a user), the new lineage is caught up with a pull within the same queue task
    (N2. As with a normal pull, baseVersionId is checked and commits are kept). If the pull response is stale (versionId advanced by a VersionDiff during the pull),
    it re-pulls from the current versionId by the same rule as for stale pushes below (up to 3 times in total).
    The dispatch resolves after that pull is reflected. If the pull fails or the limit is reached, a "successful push followed by a failed pull" error is recorded with the push's tag (below; it does not reject).
    If the generation changes again during the pull, that response or failure is discarded (no further pull).
    It does not pull if the Entity is gone due to unfollow, for the response of a failed push, or **when a session boundary was crossed**.
  - **Session boundary**: the epoch at the time the push is sent (changed by `logout` / `phenyl/reset`) is recorded,
    and if the epoch has changed at the time of the response or the subsequent pull, the subsequent pull (N1's re-pull, N2's catch-up pull) is not done and no error is recorded
    (logout / reset initialize the LocalState, so responses from the previous session and errors with old tags are not carried into the new state).
    Switching to a different session ID without logout (setSession / login) is not a boundary. The state and the followed Entities are carried over as is,
    and the state of Entities on the server does not depend on the session, so the subsequent pull is done with the current session and its failure is also recorded in the current session's state.
    `unsetSession` is not a boundary either (the state remains as is). In this case, the subsequent pull is sent without a session (sessionId `null`), and,
    depending on permissions, may fail and become a "successful push followed by a failed pull" error (e.g. `Unauthorized`).
  - The tag is removed from `network.requests` (after the pull above, if it is done).
  Pull responses are discarded in the same way. `phenyl/replace` does not change the generation (so that when restoring persisted state brings back the same commits, confirmations are not lost and nothing is sent twice).
- **Stale push response** (versionId had advanced after sending): within the same dispatch, it first pulls, and after that response,
  reflects "removal of the confirmed commits" and "the pull result" together in a single assign, then resolves.
  - Both are computed against the state at the time the pull response arrives (commits added during the pull are kept).
  - The push's tag stays in `network.requests` during the pull as well.
  - If the pull response itself is stale (versionId advanced by a VersionDiff during the pull), nothing is reflected, and it re-pulls from the versionId at that time
    (N1. Up to 3 pulls in total (`MAX_STALE_PUSH_PULL_ATTEMPTS`). Nothing is assigned between attempts, so on success it is reflected in a single assign).
  - If the pull fails, or all 3 are stale, the confirmed commits are still removed (the server has applied them, and resending would apply them twice).
    The error is recorded in `state.error` with the push's tag (the "successful push followed by a failed pull" error below).
    **Only in this case, head / origin do not include that operation until the next pull succeeds**.
  - If the generation changes during the pull, the generation rule above applies (the response is discarded, and if there was no logout / reset and the Entity is still followed, it pulls in the new lineage).
- **Error for a successful push followed by a failed pull**: when the push itself succeeded (applied on the server) but the subsequent pull (N1's re-pull, N2's catch-up pull) failed,
  or was stale up to the limit, `state.error` is recorded in the same shape as before, `{ type, at, message, actionTag }` (actionTag is the push's tag), but
  `message` becomes `"Push succeeded, but the follow-up pull failed: <original message>. A pull is required to catch up."`
  (the prefix is exported as `FOLLOW_UP_PULL_ERROR_PREFIX`). `type` / `at` are those of the pull's error (for a network failure, still `NetworkFailed`;
  when the limit is reached, `InvalidData` / `local`). For example, if the current session has no read permission for that Entity, `type` stays `Unauthorized`
  (the push itself was accepted with the session at send time).
  **The application must not re-commit based on an error with the push's tag in some cases**: if `message` starts with this prefix, the operation has already been applied on the server and
  the commit has already been removed, so re-committing would apply it twice. All that is needed is a pull.
  **Before rolling back or re-committing based on `type` (including the "Authorization / Validation rejections are notified to the application" in §5),
  always check whether `message` starts with this prefix**. If it does, it is not a rejection of the push, so do not roll back or re-commit.
  (A new `type` was not introduced for compatibility with applications that handle `LocalState.error.type` exhaustively, and for applications that use `type` to tell that it is a network failure.)
- **repush**: entries whose Entity does not exist at the start of execution are removed without sending, and the remaining entries continue (previously it rejected at the first entry and never reached the later ones).
  Entries with no commits to send at the start of execution (already sent by a preceding commitAndPush etc.) are removed without sending an empty push.
- `unfollow` and successful `delete` remove that Entity's unreachedCommits entry (a `$pull` is added to the payload only if there is an entry).
- A push that fails after logout / unfollow / following again does not record error, offline or unreachedCommits (only the tag is removed). A delete failure likewise does not record an error.
- The shape of the push response is checked right after success (resolve), before the lineage check (`entity` if `hasEntity` is 1 / true, an `operations` array if 0 / false, and `versionId` is a string or null).
  A malformed response is treated as "unknown whether the server applied it": nothing is recorded in the confirmed ID registry, the commits are kept, an `InvalidData` error is recorded with the push's tag, and the tag is removed
  (if it is a response of a lineage being discarded, no error is recorded and no catch-up pull is done. The dispatch does not reject). Previously, a `hasEntity: 1` without `entity` corrupted the entity info, and
  the stale path (which does not read the response) recorded IDs as confirmed even for malformed responses.
  A resolve of `SyncTransport.push` means "the server applied it" (a push that was not applied must reject).
- If an exception occurs while applying a response (an internal error etc.), it is recorded in `state.error` with the push's tag and the tag is removed (the dispatch does not reject). If the response of a subsequent pull cannot be applied, it is treated the same as a pull failure.
- **When the writer throws** (Redux's `dispatch` throws a subscriber's exception after running the reducer; middleware downstream of `next` or
  a store enhancer can also throw): the engine distinguishes whether that write left **its own effect** in the LocalState (landed).
  Every write the engine does along the way is a single `phenyl/assign` (the reducer applies all operations, or applies nothing with an exception),
  and increases or decreases network request tags. So the judgment uses the number of tags:
  for registering a tag (push / commitAndPush (the same assign as the commit) / pushAndCommit / repush / delete / login), "one more tag after the write" means applied;
  for writing a push response, "one fewer tag than before the write" means applied. If the tag was already gone before the write, the effect of the write cannot be observed, so
  it is considered applied only if there was a logout / reset after the push was sent (nothing is recorded, so it is made to reject so as not to lose the exception), and otherwise
  (e.g. the state was replaced with one without the tag by `phenyl/replace` while in flight) it is treated as not applied and recorded with the push's tag
  (previously "the tag is gone" alone was treated as applied, so writes that did not land were not recorded).
  The `message` of the error recorded in this case is `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` (`"Push succeeded, but whether its result was written to the LocalState is unknown: "`,
  exported from `@phenylene/sync-client` and `@phenylene/redux/middleware`) followed by the message of the writer's exception (`type` / `at` are those of the writer's exception).
  The case where it actually landed and a subscriber threw cannot be distinguished either, so it gets the same error (ID review N3. Previously it was the writer's exception message as is, and could not be distinguished from a push failure).
  In both cases the push itself has been applied on the server: if it landed, the commit has been removed; if it did not land, the ID of the remaining commit is in the confirmed ID registry, and
  if that commit still has a trusted (engine-generated) ID (the F1 condition below), the next push removes it without sending and pulls. **The application must not re-commit on this error** (it would apply twice. If unconfirmed commits remain, `push`).
  Previously (up to edb43d6) the judgment was "whether the state reference changed before and after the write", so if a downstream middleware dispatched another phenyl action
  and changed the state, and then threw before passing the assign to the reducer, it was misjudged as "after applied"; for a push response, the tag
  remained in `network.requests` forever, `state.error` was not recorded, and commits already applied by the server remained (applied twice by the next push).
  (The reference is unreliable in both directions: a changed reference does not mean the write was applied (the downstream middleware above).
  An unchanged reference does not mean it was not applied (a `$set` of an equal value, or removing a tag that does not exist, may not return a new reference even with a non-empty assign).)
  - **Exception after applied** (a subscriber threw after the reducer ran, etc.): not treated as a failure of the operation. Even if it happens while writing a push response, it is not recorded in `state.error`
    (the server has applied it, and in the LocalState the commit is confirmed and the tag is removed. Previously it was recorded as `InvalidData` with the push's tag,
    and if the application re-committed, it could be applied twice). If it happens in a write before communication (registering the tag, the commit of commitAndPush), the operation also continues
    (previously it became an unhandled rejection, which could end the process in Node). In all cases, after the operation ends, the dispatch's Promise rejects with that exception
    (the same object) (the first one if there are several). Even if a subscriber dispatches another write itself and then throws,
    the engine's write itself has reached the reducer, so it is "after applied".
  - **Exception before applied** (the reducer threw, a downstream middleware threw before passing on the assign, etc. The state may have been changed by another action in the meantime):
    for a write before communication, the operation rejects with that exception without communicating (no tag remains).
    For writing a push response, it is as before (recorded with the push's tag as an "exception while applying a response" above, and the tag is removed). In this case the server
    has applied the push but the commit remains in the LocalState. `state.error` (whose `message` is the writer's exception's) signals this.
    Previously, pushing the remaining commit as is applied it twice (F1). From Phase 2, the engine's confirmed ID registry (below) remembers the ID of that commit,
    so the next push removes it without sending and pulls. This holds only while the remaining commit has a trusted ID (generated by the engine's commit / commitAndPush / pushAndCommit;
    legacy IDs are not put in the registry) and keeps it (`commitIds` is complete):
    engine operations, the public `LocalStateUpdater.commit` / `revert` (from ID-F1 on; they keep the IDs of other commits), and JSON copies of the LocalState keep IDs.
    If the application rewrites commits or `commitIds` with `phenyl/assign` / `phenyl/replace` so that IDs are dropped or misaligned, the commit is matched by deep equal and
    resent (applied twice). Commits with legacy IDs (commits added with the public `LocalStateUpdater.commit`, commits in state written by an older version) are likewise
    matched by deep equal and resent after F1 (the same as before IDs were introduced; documented in `[ID-F1]` of `sync-reliability-9.test.ts`). Also, the registry is in memory only, so after the application restarts,
    double application can happen as before (like H7 in §8, a state where "the result could not be reflected in the LocalState").
  - **A rejection does not mean "not applied"**: even if the Promise of `commitAndPush` / `push` / `pushAndCommit` (and `repush`, `delete`, `login`)
    rejects with the writer's exception (a subscriber / middleware exception), that says nothing about the result of the push. There are 3 possibilities, distinguishable only by the state:
    (1) not sent (the tag registration was not applied; the commit of commitAndPush was not applied either),
    (2) sent and confirmed (there is no `state.error` for that tag, and the sent commits have been removed from `commits`),
    (3) sent and failed (`state.error.actionTag` is that tag, and the commits remain).
    In particular, in (2) the commit has been applied and the push has been applied and confirmed on the server, so
    treating the rejection as "not applied", as in `.catch(() => retry)`, and committing / pushing the same operation again applies it twice.
    On the other hand, a failure of the push itself (network failure, rejection by the server) does not reject; it is recorded in `state.error` with the push's tag and resolves.
    How to tell:
    - If the rejection value is identical (`===`) to the exception your own subscriber (or middleware) threw, it is the writer's exception, not a push failure.
      Judge the result of that operation by the LocalState.
    - Judging by the LocalState: decide whether to retry from the state, not from the rejection. Unconfirmed commits remain in the Entity's `commits`, and confirmed ones have been removed
      (`push` sends only the remaining commits, so use `push`, not a re-commit). A push failure can be recognized by `state.error.actionTag` being
      that operation's tag (in that case, whether the remaining commits have been applied on the server depends on the content of `error`: unknown for a network failure,
      applied for a writer exception (the "exception before applied" above)). Whether the operation of `pushAndCommit` was applied can be seen from the Entity's `versionId` (it advances if the server applied it).
  - In `repush`, even if one entry rejects (the exception above), the remaining entries continue, and after the last write it rejects with the first exception
    (entries not sent because of an exception before applied remain in unreachedCommits).
  - `createLocalStore` of `@phenylene/sync-client` does not propagate listener exceptions to the writer, so this path occurs only with Redux (or a custom `SyncWriter`).
- **Confirmed Operation ID registry** (Phase 2, ADR-0007): the engine keeps in memory the (non-legacy) IDs of pushes known to have been applied by the server
  (the latest 1000 per Entity; below). They are recorded when a well-formed success response is received (before the write, so they remain even if the write does not land), and
  for success responses discarded by the lineage rule (including when a reset / logout was crossed).
  - IDs are kept **per Entity**, paired with the operations sent. The limit is the latest 1000 per Entity, but the IDs of the push being added and the IDs still in that Entity's commits are not evicted
    (the limit can be exceeded. Previously the limit was 1000 in total, so after the write of a push of more than 1000 did not land, the evicted ones were resent and applied twice).
    A commit copied to another Entity (`phenyl/replace` etc.) is not considered confirmed in that Entity.
  - There is also a limit on the number of Entities recorded (default 1000; ID review N4). When exceeded, the Entity recorded longest ago is forgotten, but the Entity being added and
    Entities that have commits in the LocalState (which may still contain confirmed commits) are not forgotten (if all qualify, the limit is exceeded).
    Commits of a forgotten Entity are treated the same as when there is no registry (push responses are matched by ID as before).
  - A commit is considered confirmed only if its ID matches and its operation equals the recorded operation (reference equality, deep equal, or deep equal between JSON copies; §3). If there is a commit whose ID matches but whose operation differs,
    the IDs in that state are misaligned (§3), so nothing is removed (commits that were not sent are not discarded). push / commitAndPush / pushAndCommit / repush, before reading what to send,
  remove the commits whose IDs are in the registry and pull that Entity (the same `pullUntilApplied` as for a stale push, a single assign.
  Even if the pull fails or reaches the limit, they are removed, and a "successful push followed by a failed pull" error is recorded with that operation's tag). If there is no such commit, nothing is done (it starts synchronously as before).
  If the write of the removal does not land (writer exception), nothing is sent. The `until` of `push` is counted from the front of the commits remaining after removal, and at most `until` commits are sent
  (because removed commits are not subject to sending. Example: with `[A(confirmed), B, C]` and `until: 1`, A is removed, it pulls, and only B is sent).
  The public `pull` also removes commits in the registry when applying the response (previously it did not, and head counted that operation twice until the next push).
  - During this pull, the tags of `push` and `repush` are not yet in `network.requests` (the tag goes in after the pull, right before sending. For commitAndPush and pushAndCommit it is already in).
  - Even if the pull fails, if commits to send remain, the push is sent next, and origin catches up with its response (a diff response, or the follow-up pull if stale).
    The "successful push followed by a failed pull" error recorded when the pull failed is cleared when a push of the same Entity by the same operation (same tag) is applied
    (only if `state.error.actionTag` is that tag and it is that error. Other errors remain. repush uses a single tag for all entries, so a push of a different Entity does not clear it). If no commits remain to send, it does not push, so the error remains.
    The engine keeps this "tag and Entity" mapping in memory, but forgets it when that operation has finished for that Entity (regardless of the push's success or failure or whether anything was sent. For repush, a later entry of the same Entity may clear it, so when all entries have finished) and on logout / reset (ID review N4).
  - logout / reset do not clear the registry. IDs are unique per commit, so a commit with that ID, wherever it comes back from (`phenyl/replace(saved state)` after reset, etc.),
    is the very commit the server applied and must not be sent (N3).
  - Restarting the application empties the registry. Crossing a restart was a protocol constraint like H7, but from Phase 6, with a server that deduplicates, a resend with the same ID is skipped (ADR-0012).
  - Malformed push responses are not recorded (because one cannot say the server applied them).
- **unreachedCommits (Operation-ID-based, Phase 2)**: a push that failed with NetworkFailed records the IDs of the sent commits in `UnreachedCommit.commitIds`
  (only IDs not in an existing entry for the same Entity. `commitCount` is their number and is kept for compatibility). repush sends, among the commits having the entry's IDs, those still
  in the LocalState (a push is always a prefix from the front, so it sends up to the last such commit). An entry whose IDs are all gone is removed without sending only if the state's IDs are complete and
  trustworthy (that read did not reassign legacy IDs, and they include no legacy IDs). Otherwise (legacy IDs were added by the public `LocalStateUpdater.commit`,
  `commitIds` was dropped, state written by an older version, etc.) the entry's commits may remain with legacy IDs, so `commitCount` commits are sent from the front (count-based).
  `follow` / `followAll` / `setSession` / `login` (when following the user again. If the user's Entity has commits, it is not removed: ADR-0014) remove that Entity's entry (N4. A `$pull` is added to the payload only if there is an entry).
  `network.isOnline` is not per Entity, so it is not changed. Entries without `commitIds` (written by an older version, or failures of commits with non-persisted legacy IDs) are handled by count as before.
- When a push or subsequent pull rejects with `null` / `undefined`, it is also recorded as an Error `"Request failed without an error"` under the same rules as other failures
  (previously creating the error threw, and commits could remain even after a successful push and be sent twice, or the dispatch rejected and the tag remained).
- `pushAndCommit` to an Entity that is not followed rejects without leaving a tag in `network.requests`.
- `patch` to an Entity that is not followed does not reject and is a no-op.
- The `needsPull` that sync-core returns for `patch` is intentionally not used in the middleware (no automatic pull; see the note in ADR-0003).
- A failed `pull` rejects as before and is not recorded in `state.error`.
- **Rewriting or reverting an Entity's commits while its push is in flight is not supported** (public `LocalStateUpdater.revert` / `commit`, rewriting with `phenyl/assign` /
  `phenyl/replace`, etc.; ID review N2). When the response is received, if the sent commits are not lined up at the front of commits,
  the response is treated as stale (it pulls), and commits that cannot be confirmed by ID are matched by deep equal (state where `commitIds` was dropped or misaligned,
  commits with legacy IDs from the public `LocalStateUpdater.commit`). As a result, sent commits may remain and be resent by the next push (applied twice), or commits that were not sent may be mistaken
  for equal operations that were sent and removed (loss). The public `LocalStateUpdater.revert` keeps the alignment of complete `commitIds` (ID-F1), so if a sent commit remains with its ID, it is removed by ID
  (e.g. reverting A while `[A, B]` is in flight: previously B remained after the response and was applied twice by the next push; now B is removed by ID.
  `[N2]` in `sync-reliability-9.test.ts`). It is still unsupported nonetheless. Rewrite commits only after that Entity's push has finished (when there is no tag in `network.requests`).

## 8. Open problems (Phase 2 and later)

- H7: double application by resending after a lost response (protocol constraint, ADR-0004). ✅ Resolved in Phase 6 in combination with a server that deduplicates (ADR-0012). Remains with old servers and with settings that do not send IDs
- Rewriting or reverting an Entity's commits while its push is in flight can cause double application or loss (§7. Same as before IDs were introduced; documented as unsupported)
- Persistence and restart (ADR-0014): ✅ the distinction between durable / per-process, validated restore (`restoreLocalState`), throttled saving (`createPersistence`), `resume()`.
  What remains: double application after a restart with an old server (H7), loss of changes within the throttle window, and the local loss of the operation of an in-flight `pushAndCommit`
- Close to H7: the confirmed ID registry is in memory only, so if the application restarts after a push response could not be reflected in the LocalState (the write did not land, etc.), the remaining commit may be resent. ✅ With a server that deduplicates, the resend is sent with the same ID and skipped (ADR-0012)
- Head-of-line blocking: a request that never gets a response stops subsequent communication for the same Entity. ✅ Resolved by the opt-in `requestTimeoutMs` (ADR-0009. The default has no timeout, as before).
  What remains: the result of a push / delete that timed out stays unknown, and unless a late response indicating the result arrives (a well-formed success response, or a server error indicating it was not applied),
  that Entity cannot be pushed until `resolveUnknown` or following again (late failures created on the client side do not release it. While no response has arrived, a pull does not release it either).
  If the server responds without indicating the result (the `"unknown"` mark, `InternalServer` without a mark, a malformed response), it is checked with a pull. It is released if the versionId at send time comes back, but
  if the versionId has moved because of another client's write, it remains unknown (safe side). If you pull in between, an operation the server had already applied appears twice in head until the response is processed.
  The block record is in memory only (lost on restart, and the block is released). A push sent from a state without IDs does not protect restoration after a reset (ADR-0009)
- If the follow-up pull after a stale push, or N2's catch-up pull, fails or is stale up to the re-pull limit (3 times), the confirmed operation (for N2, the server's latest state) does not appear in head until the next successful pull (recorded in `state.error` as "successful push followed by a failed pull")
- If there was a logout / reset while a push was in flight, no catch-up pull is done (the state has been initialized. If the same Entity was followed again, it stays with the data as of that time)
- The server's `hasEntity: 1` response contains `_PhenylMeta`
- VersionDiffs of push / updateById have no operation
- Misidentification from judging commit identity by deep equal. Resolved for commits that have Operation IDs (§3). Remains for state without IDs (legacy IDs in state written by an older version); misidentification across lineages is prevented by the generation rule
- (H8 was resolved in Phase 2 by making it Operation-ID-based. §4)

### 8.1 Phase 6: Server-side deduplication by Operation ID (ADR-0012)

- A push sends `operationIds` when every commit it sends has a trusted ID (`operationIdDedup`; default `"auto"`). The server records `opId` in the version, and
  if already recorded IDs are a prefix of the command, it skips them and applies the rest (the response is the whole Entity. sync-core does `origin = entity` as before and removes the sent commits by ID).
- H7 (NetworkFailed → repush), resending after a restart, and a push after `resolveUnknown("retry")` are applied only once with a new server.
- An engine that has confirmed from a response (`appliedOperationIds`) that the server deduplicates does not stop the Entity on an unknown-result push (ADR-0009); the next push resends with the same IDs and resolves it.
  It resends only when a push sent after obtaining the proof is sent from the same base (the Entity's versionId has not moved since).
  An error on the resend does not resolve the unknown result. It is also resolved if the resend's success response has no IDs (an old node) (it may have been applied twice; the proof is revoked).
  pushAndCommit, delete, pushes without IDs or sent before the proof, and unknown results after the versionId has moved still block as before.
- The server's `respondWithOperationIds: false` (recording mode) records IDs and deduplicates, but does not include them in the response. Use this while old and new nodes coexist (ADR-0012 "rolling deployment").
- Remaining constraints: the ID window (the latest 100 versions. In H7 and resending after a restart, operations applied before the base and truncated cannot be found), old servers and old nodes (the proof is revoked and nothing is resent),
  pushes containing commits with legacy IDs (IDs are not sent), and a custom `createOperationId` (not sent unless `"on"` is specified). Details in ADR-0012.

### 8.2 Phase 6: Conflict classification and notification (ADR-0015)

The server applies a push on top of the latest version (server-side rebase; no conflict detection by `versionId`). The library does not pick a winner (no LWW);
the order in which the server received operations is the result as is, and the events observed are classified per Entity and **notified** to the application. Mapping to requirements §5.4:

| Distinction in §5.4 | Kind | Detection | Recommended resolution (`resolutions`) |
|---|---|---|---|
| (a) Changes that can be rebased automatically | `rebased` (notification only) | The change paths of others' operations on the server (masterOps in a push response, `operations` of a pull or of the pull after an old push response, `operation` of a VersionDiff) and of local operations (sent operations, unsent commits) do not overlap | None |
| (b) Conflicts on the same property | `samePath` (`paths`) | The paths overlap in the same comparison (`a.b` and `a.b.c`). Local means the sent operations and the remaining commits (including those in flight or with unknown results). Echoes of own operations are excluded. Not judged for responses that return the whole Entity | Commits not yet pushed are involved: `keepLocal` / `discardLocal` / `dismiss`. Only sent operations (the server has applied them after the others'): `dismiss` |
| (c) Changes to a deleted Entity | `deleted` | The server returns NotFound for push / pull / delete of a followed Entity | `unfollow` |
| (d) Rejection by Authorization | `unauthorized` (`reason`: `unauthenticated` / `forbidden`) | Unauthorized / Forbidden. The default response when `authorize` is false is Unauthorized, so to distinguish insufficient permissions, throw Forbidden from the definition | `reauthenticate` → `retryPush`, `discardLocal` |
| (e) Rejection by Validation | `invalid` | A server error starting with `"Validation Failed."` (of any type), other BadRequests | `discardLocal` (resending the same commits will be rejected again) |
| (f) Operations with unknown results | `unknown` (`reason`) | Unknown-result push / delete (ADR-0009), unknown write of the push result, failure of the pull after a push, pull timeout | `resolveUnknown` / `pull` |

- Not conflicts: NetworkFailed (goes into `unreachedCommits` and is subject to resending), an InternalServer known not to have been applied, errors created by the client.
- Events are delivered with `onSyncEvent` right after the corresponding LocalState write. Current conflicts are available via `getConflicts` / `subscribeConflicts` / `useConflicts`
  (the latest one per Entity and kind, in memory only. No LocalState, actions or requests are added). `state.error` is as before.
- When they go away: confirmation of a push (failure conflicts, and `samePath` about commits not yet pushed), a successful pull (`deleted`, and `unknown` resolved by a pull), release of a block (`unknown` from unknown results),
  an update of the Entity's lineage (follow, unfollow, delete, `resolveUnknown`, logout, reset), `dismissConflict`.
- The resolution helpers are combinations of existing operations: `keepLocal` (push; `samePath` goes away on confirmation), `discardLocal` (follow again with the confirmed origin and pull),
  `retryPush` (when there is an unknown result: push as a safe resend if deduplication has been proven, otherwise refuse. Only when `acceptDoubleApply: true`,
  push after `resolveUnknown("retry")`).

### 8.3 Local transactions (ADR-0020)

Rules (pinned by `@phenylene/sync-client`'s `transaction.test.ts` / `transaction.property.test.ts`, `@phenylene/redux`'s `spec/transaction.test.ts`
and `@phenylene/react`'s `transaction-hooks.test.tsx`):

- A transaction is N commits written in **one** write: `SyncEngine.commitBatch` plans each commit on the state left by the previous ones and calls
  `writer.apply` once (one `phenyl/assign` in Redux, one `LocalStore` notification, one persisted snapshot). The result equals the N commits made one by
  one at that time, with the same operation IDs. Every later rule (§3, the push / pull transitions, IDs, deduplication, conflicts) is that of ordinary commits.
- Applied exactly once, when the callback has settled; nothing is written before. The commits recorded during an async callback are re-planned on the state
  at the end (no head computed before an await is ever written).
- **No isolation**: the recorded operations are replayed as they are, so an operation derived from a value read before an await (a `$set` computed from
  `tx.get`) overwrites a concurrent change of that value (e.g. another client's `+100` brought by a pull), as a plain commit would. Derive operations with
  commutative operators (`$inc`, `$push`, ...), keep the callback synchronous, or re-check the state after the transaction has settled.
- All or nothing: a callback that throws or rejects, a commit that no longer applies, or a renewed lineage writes nothing (same state reference, no notification).
- Lineage guard: the session (epoch) is captured when the transaction starts and each entity's generation when the transaction first touches it
  (`tx.commit` / `tx.get`). A logout / reset, or a follow again / unfollow / delete of a touched entity, before the end refuses the whole transaction.
- Not queued, as `commit`: allowed while a push of the entity is in flight (the commits go behind the sent ones) or blocked as unknown (ADR-0009, the block
  still refuses pushes). Conflicts are neither created nor cleared.
- No server atomicity: pushes stay per entity (one may be accepted and another rejected; each gets the usual outcome, `state.error` and conflicts).
  A server-side atomic push is designed as a follow-up in ADR-0020, not implemented.

## 9. Open items found in the second review (candidates for the next implementation)

| ID | Severity | Description | Proposed response |
|---|---|---|---|
| N1 | Medium | If the follow-up pull after a stale push is itself stale (another VersionDiff arrived in the meantime), the confirmed commits stay removed without being pulled, and the application is not notified | ✅ Fixed: re-pull from the current versionId (up to 3 times in total). When the limit is reached or on failure, the commit is removed and an error is recorded with the push's tag (§7). Tests: `[N1] stale push: the follow-up pull is itself made stale by a VersionDiff` in `sync-reliability-4.test.ts` ("fixed (was BUG): the stale pull is retried from the current versionId; head == server with A applied once" and others), `[N1] retries exhausted` |
| N2 | Medium to low | If the Entity is followed again with an old snapshot during a push, the success response is (correctly) discarded but no pull is done either, so a state older than the server remains until the next pull | ✅ Fixed: for a discarded success response, if the Entity is followed, the new lineage is caught up with a pull within the same dispatch (§7. Initially a single pull, changed in N2-R1 to re-pull up to 3 times in total when stale). Tests: `[N2] a discarded successful push response: the new lineage is caught up by a pull` in `sync-reliability-4.test.ts` (push / commitAndPush / pushAndCommit / repush, pull failure, following again once more, logout, and no pull on unfollow or failure responses) |
| N2-R1 | Medium | (Review of the N1/N2 fix) N2's catch-up pull happens only once, so if it becomes stale due to a VersionDiff it is silently discarded and origin remains older than the server | ✅ Fixed: shares the same re-pull logic as N1 (`pullUntilApplied`, up to 3 times in total). When the limit is reached or on failure, an error with the push's tag (§7). Test: `[R1] the N2 catch-up pull is made stale by a VersionDiff` in `sync-reliability-5.test.ts` |
| N2-R2 | Medium | (Same) If, while a push is in flight, there is a logout → setSession of another session → following again, the catch-up pull is sent with the new session's sessionId, and if it fails, an error with the pre-logout push's tag is recorded in the new session | ✅ Fixed: the epoch at send time is recorded, and once a logout / reset is crossed, no catch-up pull, N1 re-pull, or error recording is done (§7). Switching to another session without logout, or following again within the same session, catches up with the current session. Test: `[R2] the catch-up does not cross a logout / reset boundary` in `sync-reliability-5.test.ts`. The tests for following again after reset / logout in `sync-reliability-3.test.ts` were changed to "no catch-up pull" |
| N2-R3 | Low | (Same) A failure of the subsequent pull is recorded with the push's tag as the pull's raw error and cannot be distinguished from a failure of the push itself (if the application re-commits, it is applied twice) | ✅ Fixed: keep `type` / `at` / shape, and make the message "Push succeeded, but the follow-up pull failed: …" (§7). Test: `[R3] a failed follow-up pull after a successful push is distinguishable` in `sync-reliability-5.test.ts` |
| N2-R4 | Low | (Second review of the N1/N2 fix) If a push or subsequent pull rejects with `null` / `undefined`, creating the error throws. In N1, the commit remains and the operation the server already applied is resent and applied twice; in N2 and normal push failures, the dispatch rejects and the tag remains in `network.requests` | ✅ Fixed: normalize the rejection reason to an Error, and include the catch-up pull in exception handling (§7). Test: `[R4] a request that rejects with null / undefined` in `sync-reliability-5.test.ts` |
| N3 | Low | Doing `phenyl/replace(saved state)` right after `phenyl/reset` restores in-flight commits, which are resent and applied twice on the server | ✅ Fixed (Phase 2, ADR-0007): the IDs of discarded success responses are recorded in the confirmed ID registry, and the next push removes the restored commits without sending and pulls (§7). Test: `[N3]` in `sync-reliability-7.test.ts` (Redux only; `phenyl/replace`). Remains when crossing an application restart (same kind as H7) |
| N4 | Low | Even after following again, unreachedCommits and `isOnline: false` remain, and repush sends the new lineage's commits (the remainder of H8) | ✅ Fixed (Phase 2): follow / followAll / setSession / login (with a user) remove that Entity's entry. Entries became ID-based, and repush removes entries whose IDs are gone without sending (§7). `isOnline` is not per Entity, so it is not changed. Tests: `fixed (was BUG, N4): re-follow ...` in `sync-reliability-2.test.ts`, `[N4]` and `[H8]` in `sync-reliability-7.test.ts` |
| N5 | Low | A successful delete response has no lineage check (it is unfollowed even if followed again while in flight) | Document as specified behavior and add tests |
| — | Low | If an exception occurs on a malformed push response, commits already applied by the server remain and may be applied twice by a resend (same kind as H7) | ✅ Phase 6 (ADR-0012): with a server that deduplicates, the resend is sent with the same IDs and skipped. Malformed responses are not recorded in the registry (§7), as before |
| F1 | Medium | If the write of a push response does not land (a downstream middleware throws, etc.), commits already applied by the server remain in the LocalState and are applied twice by the next push (§7) | ✅ Fixed (Phase 2): the IDs are recorded in the confirmed ID registry at the point the response is judged applicable (before the write), and the next push removes them without sending and pulls. Test: `fixed (was BUG, F1 residual)` in `sync-reliability-6.test.ts`. Remains when crossing an application restart |
| ID-N1 | Medium | (Operation ID verification review) The "same ID, different operation" check that detects misaligned IDs used deep equal only, so a JSON copy of the LocalState (operations containing `undefined` values or Dates) contradicted its own IDs, and confirmed commits were resent (`phenyl/replace(JSON copy)` while a push was in flight, a JSON copy after F1; double application) | ✅ Fixed: (a) the public `LocalStateUpdater.commit` / `revert` `$unset` `commitIds` (the root cause of misalignment. From ID-F1 on, they keep the alignment of complete IDs and `$unset` only incomplete ones). (b) The check also treats operations as matching if they are deep equal between JSON copies (§3. If they cannot be turned into JSON, they remain a contradiction). Tests: `[N1]` in `sync-reliability-9.test.ts`, sync-core `entity-sync.ids.test.ts` |
| ID-N2 | Medium to low | (Same) If a sent commit is no longer at the front due to a revert etc. while a push is in flight, it may be resent | Documented as unsupported (§7). With (a), rewriting via the public `LocalStateUpdater` falls back to the same judgment as before IDs were introduced (from ID-F1 on, the public `revert` on a state with complete IDs keeps the IDs, so reverting A while `[A, B]` is in flight removes B by ID). Test: `[N2]` in `sync-reliability-9.test.ts` (fixes the current behavior) |
| ID-N3 | Low | (Same) If a subscriber throws during the write of a push response after the tag disappeared due to `phenyl/replace`, it is recorded with the push's tag with that exception's message as is, and cannot be distinguished from a push failure (if the application re-commits, it is applied twice) | ✅ Fixed: prefix the message with `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` (§7). Test: `[R7]` in `sync-reliability-8.test.ts` |
| ID-N4 | Low | (Same) The engine's in-memory records keep growing (the tag mapping for drop-pull failures, the number of Entities in the confirmed ID registry) | ✅ Fixed: the tag mapping is forgotten when the operation ends (for repush, when all entries end) and on logout / reset. The registry limits the number of Entities to 1000 (Entities with commits are not forgotten; §7). Tests: client `engine.test.ts` and `operation-ids.test.ts`, `[N4]` in `sync-reliability-9.test.ts` |
| ID-F1 | Low to medium | (Review of ID-N1 (a)) After F1 (the write of a push response does not land), the public `LocalStateUpdater.commit` / `revert` `$unset` `commitIds`, so the confirmed ID registry could not find the remaining commit by ID and resent it (double application). Examples: F1 on `[A]` → `commit(C)` + `revert([C])` → push resends A; F1 on push(1) of `[A, B]` → `revert([B])` + `commit(C)`; F1 → `commit(C)` only | ✅ Fixed: when `commitIds` is complete, the public `commit` `$push`es a new legacy ID, and the public `revert` removes the ID at the same position as the removed commit (keeping the IDs of other commits; §3). Only when incomplete or missing are they `$unset` as before. Tests: `[ID-F1]` `[N1 (a)]` `[N2]` in `sync-reliability-9.test.ts`, `local-state-updater.characterization.test.ts`. What remains: when the application rewrites commits / `commitIds` itself and drops IDs, and F1 on commits with legacy IDs (such as commits added with the public `commit` themselves), they are resent as before (§7; documented in `[ID-F1]`) |
