# ADR-0012: Put operation IDs on the wire and deduplicate pushes on the server

- Status: Implemented (Phase 6)
- Date: 2026-12-18 (revised the same day to address review findings F1–F5)
- Related: ADR-0004 (which this ADR replaces), ADR-0007, ADR-0009
- Supersedes: ADR-0004's "Phase 6 protocol extension (proposal)"

## Context

ADR-0004 recorded that under the current protocol the identity of operations is not known, so re-sending a push whose response was lost after the server saved it (H7) applies it twice,
and left the solution to a protocol extension in Phase 6. With ADR-0007, the client keeps an operation ID per commit (`LocalEntityInfo.commitIds`) in LocalState, and
ADR-0009 avoided double application by blocking "unknown" pushes and not re-sending them (at the cost of stopping the Entity's pushes until the result is known).
The confirmed-ID registry and the unknown-result records are in memory only, so they cannot protect across an app restart.

## Decision

### Wire (additive only)

- `PushCommand.operationIds?: string[]`: IDs with the same length and order as `operations`. Each ID is a string of 1–128 characters, unique within the command.
- In `PushCommandResult` (both shapes), only a server that received `operationIds` adds:
  - `appliedOperationIds: string[]`: the IDs of the operations this request applied.
  - `duplicateOperationIds: string[]`: the IDs of operations skipped as already applied (a leading part of the command).
- Storage format: `opId?: string` in the elements of `_PhenylMeta.versions[]` (the ID of the pushed operation; only when one was sent). Readers ignore unknown fields.
- A push without `operationIds` is exactly as before (no new fields appear in either the response or the storage format; pinned by golden tests).

### Server (`PhenylEntityClient#push`)

1. Validation (before the lock): not an array, a different length, an empty string, 129 characters or more, or duplicates → `BadRequest` (`detail.writeResult: "notApplied"`).
   Request validation in the REST layer (`assertValidPushCommand`) does the same checks.
2. Take the lock, and decide using the `versions` of **the snapshot of the Entity obtained with the lock** (earlier reads are not used; while the lock is held, no other push can record IDs).
   - No recorded IDs: apply everything, as before.
   - The recorded IDs are **a leading part** of the command, recorded in the same order as the command, and the operation recorded for each ID (`op`) matches the `JSON.stringify` of the operation sent:
     skip the leading part and apply only the rest (the tail) (if one remains, in the same write as releasing the lock; if several, one per operation; if none remain, just release the lock).
   - Otherwise (a recorded ID after a new operation, a different order, a different operation under the same ID): apply nothing, reject with `BadRequest`, and mark it `detail.writeResult: "unknown"`.
     "This request applied nothing" holds, but it does not show that "the operation is not on the server", so the marker alone must not be read as "not applied".
     The client (ADR-0009) treats it as unknown and checks with a pull. The rejection does not increase the version, so if the base is the latest, the pull returns the versionId at send time and
     the push becomes `failed` (the commits remain. Re-sending with the same sequence of IDs is rejected again, so there is neither double application nor loss, but it cannot be sent until the IDs are realigned).
     There is no automatic way out of this rejection. After the pull confirms `failed`, no unknown-result record remains, so `resolveUnknown(..., "discard")` discards nothing.
     The ways out are to re-follow the Entity (discarding the commits), or to send with a client recreated with `operationIdDedup: "off"` (which does not send IDs;
     it applies them as before = accepts double application). If the pull sees a different versionId and the push stays unknown, `resolveUnknown(..., "discard")` also gets out.
3. Window (versions keeps the latest 100; truncation happens only via `$slice: -100`): if no version has ever been truncated (fewer than 100 versions,
   or exactly 100 with the first version being the creation one with `op: ""`), all recorded IDs are still there, so the absence of an ID proves it
   (with fewer than 100, the first version need not be the creation one; e.g. Entities saved before versioning).
   Once versions may have been truncated, a push whose `versionId` at send time is not among the remaining versions (including null) is
   rejected, applying nothing, with a `BadRequest` marked `"unknown"`. The default validator already rejects such a base (Too many diffs), so this is reached only with a lenient custom validator.
4. Result: if anything was skipped, return `hasEntity: 1` (the whole Entity without `_PhenylMeta`). If the diff (master's operations + the sent operations) were returned,
   the client would also apply the skipped operations to origin as its own commits, duplicating them locally. If nothing was skipped, return the diff as before (D12's intermediate `prevVersionId` also as before).
   If the rest fails after a leading part was skipped, the error is marked as any other failure of a push: `"notApplied"` means that *this request* applied nothing. The skipped operations stay applied. The client keeps the commits with their IDs and resends them.
5. A push that skipped everything (applied nothing) does not deliver a VersionDiff (the request that applied that version already delivered it). A push that skipped part of it delivers as before.
6. **Whether to put IDs in the response (`respondWithOperationIds` of `PhenylRestApi`; default `true`)**: with `false` (recording mode), IDs are recorded and deduplicated in the same way, but
   `appliedOperationIds` / `duplicateOperationIds` are removed from the push response (the VersionDiff decision uses the result before removal; a response where something was skipped
   stays `hasEntity: 1`). The client gets no proof, so it does not re-send unknown pushes. H7 and post-restart re-sends arrive with IDs and are deduplicated on new nodes.
   Use `false` while a node that does not deduplicate (a version before ADR-0012) may respond (see "Rolling deployment" below).

### Client (`SyncEngine` in `@phenyl/client`; Redux shares it)

- `operationIdDedup: "auto" | "on" | "off"` (`createClient` / `createRedux` / `createMiddleware` / `SyncEngineOptions`; default `"auto"`).
- **When IDs are sent (all or nothing per push)**: every operation sent has a trustworthy ID (not a legacy ID), the IDs are unique and at most 128 characters, and
  none of the IDs is in the confirmed-ID registry (confirmed commits are removed before sending, so if one remains, the ID and the operation are out of step).
  In addition, with `"auto"`: the default generator can use Web Crypto (`crypto.randomUUID` or `getRandomValues`) (not sent if only the `Math.random` fallback is available), and
  `createOperationId` is not specified. IDs made by the `Math.random` fallback get the prefix `weak-`, and are not sent with `"auto"`
  (including when LocalState persisted in the fallback era is loaded in an environment with Web Crypto).
  `"on"` sends them even with a custom generator or in an environment without Web Crypto (`weak-` IDs) (the app guarantees that IDs do not collide across clients.
  If one collides with the same operation of another client, the server skips the operation, and it is silently lost. If it collides with a different operation, rejections continue and those commits can no longer be sent). `"off"` does not send them (same as before ADR-0012).
  Legacy IDs are not sent because dispatching the output of the public `LocalStateUpdater.commit` twice creates two commits with the same legacy ID, and the server would skip one of them.
  The operation of pushAndCommit is sent with its own ID (generated on every push).
- **Proof of capability**: per engine, if the success response of a push that sent `operationIds` has `duplicateOperationIds` + `appliedOperationIds` matching the sent IDs,
  it records "this server deduplicates"; if not (an old server, an old node during a rolling deployment), the record is revoked. Sending IDs is itself harmless to old servers;
  only the next re-send depends on the proof.
- **Re-sending unknown pushes**: when there is proof, an unknown push (timeout, an `"unknown"` marker, an unmarked `InternalServer`, a malformed response; ADR-0009)
  does not stop the Entity's next push (push / commitAndPush / pushAndCommit / repush, including a push after `resolveUnknown("retry")`).
  The next push sends commits from the head as usual, so it re-sends the unknown push's commits with the same IDs. However, re-sending is allowed only if all of the following hold:
  - The unknown push was sent with IDs on the wire, and **there was proof at the time it was sent** (a push sent before the proof, or after its revocation, may have reached a server that does not
    record IDs. Even if a later push obtains proof, re-sending could apply it twice).
  - All the operations sent have trustworthy IDs, include no operation outside commits (the operation of pushAndCommit), and all those IDs are included in the current push.
  - The base (`versionId`) of the current push is **the same** as the base of the unknown push (the Entity's versionId has not moved since).
    All versions after a remaining base are within the window (because the latest 100 are kept), so the server finds the IDs if they were applied, and rejects if the base was truncated.
    After versionId has advanced through a pull etc., it is possible that the unknown push's version was truncated and only the new base remains (it would be reapplied), so it is not re-sent.
  Anything else (an unknown delete, a push sent without IDs or before the proof, pushAndCommit, an Entity whose versionId moved) stops as before
  (the ways out are the same as in ADR-0009: arrival of the response, confirmation by pull, `resolveUnknown`, re-following).
  - If, in the re-send's **success response**, all the sent IDs are in `appliedOperationIds` or `duplicateOperationIds`, the unknown push is resolved (applied exactly once).
    The late response of that push itself is ignored from then on (no error is recorded either).
  - If the re-send's success response has no IDs, the unknown push is also resolved (and the proof is revoked). If a node in recording mode responded, it was applied exactly once
    (this happens while switching from recording mode to the setting that puts IDs in responses). If an old node that does not deduplicate responded, the operations were applied at least once, possibly twice. The commits are confirmed and never sent again, so continuing to stop protects nothing, and since versionId moved, a pull cannot check it either
    (stopping would stop the Entity until `resolveUnknown`). This case is prevented by the recording-mode procedure ("Rolling deployment" below).
  - An **error** for the re-send does not resolve the unknown result (even with a `"notApplied"` marker), because it shows only that that request applied nothing. The unknown-result record remains, and the next push re-sends again.
  - A `"notApplied"` error for the original request means "not applied", as before.
  - No automatic retry (timer) is added. Re-sending happens with the next push (an app operation).
- **sync-core**: no change. A `hasEntity: 1` response sets `origin = entity` as before, and removes the sent commits (the leading part) by ID. If stale, it removes them by ID and pulls.
- **Restart**: the confirmed-ID registry and the unknown-result records are in memory only, but trustworthy `commitIds` are persisted in LocalState. Pushing the commits that remain after a restart
  sends them with the same IDs, and a deduplicating server skips them (the proof of capability is not needed here: IDs are always sent, and the response is processed as usual). The same goes for H7 (NetworkFailed → repush).

### Compatibility

| Client \ Server | Old server (ignores `operationIds`) | New server |
| --- | --- | --- |
| Old client / v4.2.0 Redux middleware (does not send IDs) | As before | As before (no change in either the response or the storage format) |
| New client (`"off"`) | As before | As before |
| New client (`"auto"`) | Sends IDs, but the response has no `appliedOperationIds` → no proof. No automatic re-send; unknown results block as before. H7 can still apply twice, as before | Deduplication. H7, unknown results and post-restart re-sends are applied exactly once |
| New client (`"auto"`) → new server in recording mode (`respondWithOperationIds: false`) | — | No proof (unknown results block as before). H7 and post-restart re-sends are deduplicated |
| New client → mix of old and new nodes (recording mode) | Old nodes: as before | New nodes: same as the recording-mode row. There is no proof, so re-sends never reach an old node |
| New client → mix of old and new nodes (IDs in responses; **not recommended**) | — | A re-send after proof obtained from a new node that reaches an old node applies twice (that response revokes the proof, and the unknown result is resolved). A push that reached an old node and became unknown is not re-sent if it was sent before the proof |

**Rolling deployment** (from a version before ADR-0012): (1) Bring all nodes to the new version with `respondWithOperationIds: false`.
(2) After confirming that no old nodes remain, switch to `true` (the default) (switching node by node is fine: recording has been done on all nodes since (1)).
Roll back in reverse order (go back to `false`, then to the old version). For a new deployment, or when replacing all nodes at once, the default (`true`) can be kept.

**Rolling back to a version before ADR-0012** (even with a single node or an all-at-once replacement): the proof lives in client memory, and is revoked only when the **success response** of a push that sent IDs has no IDs
(not by errors or timeouts. Even after going back to `false`, clients that have not had a successful push since still hold the proof).
If a push sent by a client holding the proof to the old-version server becomes unknown, it is re-sent with the next push without stopping, and the old version does not look at IDs, so it may apply twice
(the response to that re-send revokes the proof, but the application has already happened).
After rolling back, **restart the clients** (reload the app; the proof and the unknown-result records are in memory only, so they disappear), or recreate them with `operationIdDedup: "off"`.
After that there is no proof, so unknown pushes stop as before. Commits sent before the rollback that remained unknown are re-sent with IDs by a push after the restart, and
on the old version may apply twice, as before ADR-0012 (rolling back cannot prevent this).
The default is `true` because single-node and all-at-once replacements are common, and in those cases unknown pushes need not be stopped. Making recording mode the default would be on the safe side, but
the re-sending of unknown pushes would not be used unless explicitly switched on.

## Consequences

- H7 (repush after a lost response) is solved by the combination of a new server and a client with `"auto"`. The same holds across app restarts (thanks to the persisted trustworthy IDs).
- A client with proof does not need to stop the Entity on an unknown push (the next push resolves it).
- Limitations:
  - **Window**: deduplication is decided by the `opId` of the latest 100 stored versions. Even if the base at send time is in the window, operations applied before the base and truncated
    are not found. Re-sends of unknown pushes are made only from the same base (above), so this does not hit them; but H7 (NetworkFailed → repush) and post-restart re-sends are sent regardless of the base, so
    if, after the response is lost, a pull advances the base and 100 or more writes happen in the meantime before the re-send, it may be reapplied (the same result as before ADR-0012).
  - An app that pushes with a null base through a lenient validator will have pushes with IDs rejected with `"unknown"` for Entities with more than 100 versions (the client treats them as unknown).
    Such apps should use `operationIdDedup: "off"`, or send the base.
  - A push that sends a different operation under the same ID (the app rewrote commits and the IDs went out of step) does not send IDs if the client can detect it via the confirmed IDs;
    if it cannot, the server rejects it by comparing `op` (`"unknown"`).
  - The server's `op` comparison is string equality of `JSON.stringify` (dependent on key order). The client's matching is deep equal, so the same operation differing only in key order
    is rejected by the server as a different operation (the safe side; on the normal path, key order does not change).
  - If IDs are put in responses in a server fleet mixing old and new nodes, a re-send after proof obtained from a new node's response that reaches an old node applies twice.
    This is prevented by the procedure of deploying in recording mode (`respondWithOperationIds: false`) ("Rolling deployment" above).
  - An unknown push is not re-sent once the Entity's versionId moves (a pull, an update via a VersionDiff subscription, etc.), and stops as before.
  - There is no automatic retry (timer). An unknown push is re-sent with the Entity's next push.
- Tests: `modules/memory-db/test/push-dedup.test.ts` / `modules/mongodb/test/push-dedup.test.ts` (re-send, leading part, rejection of non-leading, concurrent re-sends, window, validation),
  `modules/memory-db/test/push-dedup-rest.test.ts` (markers in the REST layer and VersionDiff), golden (`modules/express/test/wire-protocol`),
  `modules/client/test/operation-id-dedup.test.ts` (when IDs are sent, `weak-` IDs, H7, restart, re-sending unknown pushes, old servers, revoking the proof,
  no re-send for a push sent before the proof or after versionId moved, re-send responses without IDs (old nodes, recording-mode nodes), recording mode, ways out of a rejection),
  `modules/central-state/test/versioning.test.ts` (window decision), the recording mode in `modules/memory-db/test/push-dedup-rest.test.ts`,
  `modules/redux/test/spec/operation-id-compat.test.ts` (v4.2.0 middleware × new server, restart with Redux),
  and the deduplication mode of `modules/redux/test/differential/random-operation-sequences.test.ts` (the H7 exception removed; fails if a token is on the server twice).
