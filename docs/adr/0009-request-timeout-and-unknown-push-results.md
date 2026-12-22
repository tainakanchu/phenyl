# ADR-0009: Request timeouts and "unknown" push results

- Status: Implemented (Phase 2)
- Date: 2026-12-18
- Related: ADR-0003, ADR-0004, ADR-0007

## Context

`SyncEngine` serializes the requests for the same Entity (push / commitAndPush / pushAndCommit / repush / pull / delete, and the follow-up pull after a push)
with a `KeyedQueue` (the fix for H3/H4/H11). As a result, one request that never settles stops all subsequent requests for that Entity
(head-of-line blocking; `synchronization.md` §8). The transport `PhenylHttpClient` has no timeout.

Introducing a timeout makes the handling of pushes a problem. No response is not the same as "the send failed": the server may have applied it (H7).
Treating it the same as the existing send failure (`NetworkFailed` → `unreachedCommits` → repush) re-sends commits that were already applied, and applies them twice.
On the other hand, the current protocol has no operation ID on the wire (ADR-0004; the IDs of ADR-0007 exist only inside the client).
So even a later pull cannot tell "whether that commit was applied on the server". Even if the operation is reflected in the origin of a pull response, it is not known which commit it came from
(another client may have sent an operation with the same content). Moreover, the timed-out request may reach the server after the pull.

Only the following four things can resolve an "unknown" result.

1. The original `transport.push` promise settles (late), and its result shows whether it was applied. Only the following two show this:
   - A well-formed (`PushResult`) success response: by the `SyncTransport` contract, "applied".
   - Among errors returned by the server (a PhenylError with `at: "server"` and a server error type, built by `PhenylRestApiClient` by decoding the error response; `isServerError`),
     those marked `detail.writeResult: "notApplied"`, or unmarked ones other than `InternalServer`: "not applied" (`isNotAppliedError`).
     Those marked `"unknown"`, and unmarked `InternalServer`, show nothing (see "Server markers and InternalServer" below).
   Failures created on the client side (`NetworkFailed`, a `SyntaxError` from `PhenylHttpClient` that could not read the HTML body of a 502 / 504 as JSON, a body that is not a Phenyl response, etc.)
   and malformed success responses show nothing. After a timeout, it is likely that the server applied the request and only the response was lost, so these do not resolve the unknown result.
   (A `NetworkFailed` within the time limit is treated as a send failure as before; the possibility that it was applied remains, as H7.)
2. The lineage changes (follow / followAll / setSession and login / unfollow / delete / logout / reset. setSession and login do not change the lineage of the user's Entity if it has an unknown push blocking it: ADR-0014). This corresponds to the app recreating the Entity;
   after that, commits of the new lineage are handled.
3. A pull made after the server has finished returning its response (finished processing the request) returns the versionId at send time unchanged (see "Confirmation by pull" below).
4. The app explicitly calls `resolveUnknown` (see "The explicit way out" below).

## Decision

Add `SyncEngineOptions.requestTimeoutMs` (the option of the same name on `createClient` / `createRedux`) as opt-in. There is no default (as before).
If not specified, neither a timer nor a race (`Promise.race`) is used, and the transport is called as before (because response handling was factored out into a function, the settling of an operation's promise may be delayed by a few microtasks; the existing tests pass unchanged). If the value is not a positive finite number, the constructor throws a `RangeError`.

It applies to the requests that go into the Entity's queue (push-type requests, pull, delete, and the follow-up pull after a push (N1 / N2 / drop-pull)). login / logout do not go into the queue
and do not cause head-of-line blocking, so they are out of scope.

### push timeout

- The operation ends at that point. The queue is released, the tag is removed from `network.requests`, and the operation's promise is resolved.
- An error starting with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` ("The result of the push is unknown: ") is recorded in `state.error` under the push's tag.
  Its `type` is `InvalidData`, not `NetworkFailed`, so that it does not fall into the app's "re-send on network failure" handling.
  This is the same type as the existing handling of a malformed push response as "unknown whether applied".
  If the lineage has changed, nothing is recorded (same as the existing discard rule).
- The commits are kept. They are not added to `unreachedCommits`, and the state is not set to `offline` (because it is not a send failure).
- Until the result is known (1 above), the Entity is not pushed. push / commitAndPush / pushAndCommit / repush send no request and
  record an error with the same prefix ("an earlier push of this entity timed out ..."). The commit of commitAndPush stays local, and the operation of pushAndCommit is not committed.
  repush entries are kept. The blocking condition is either "the same lineage (generation)" or "the current `commitIds` contain an ID that was sent".
  - The lineage is checked because a push always sends from the front of commits. Also, the operation of pushAndCommit does not go into commits, so it cannot be caught by ID.
  - The ID is also checked so that nothing is re-sent when a saved state is restored after a reset (the lineage changes, but the same commit comes back with the same ID).
- pull is not stopped (because the purpose is to remove head-of-line blocking). However, pull does not resolve the unknown result. If the server had applied it,
  the operation is in the pulled origin and also remains in commits. So **until the late response arrives, the operation appears twice in head** (local display only; once on the server).
- A late response is processed as a task in the Entity's queue. A response that shows the result (1 above) goes through exactly the same processing as an in-time response (`handlePushResponse`).
  - Success: the sent commits are confirmed by ID (and recorded in the confirmed-ID registry), and the diff is applied to origin. If versionId has moved in the meantime because of a pull etc., it is treated as stale:
    the commits are removed and a pull is done (ADR-0003). If the lineage has changed, the response is discarded, only the IDs are recorded, and the N2 catch-up pull is done.
  - Server error: the error is recorded, as for an in-time failure. The commits can be pushed again.
  - When the result is known, any unknown-result errors recorded for that Entity (from the timeout, from pushes refused afterwards, from late client-side failures) that
    remain in `state.error` are cleared, unless the Entity is blocked by another unknown push / delete (other errors are not cleared).
    Which error belongs to that Entity is determined not by partial message matching but by the tag of the latest unknown-result error kept per Entity (memory only; `state.error` holds one error, so the latest tag is enough. It does not matter which record caused the refusal.
    Example: push timeout → delete timeout → refused push → late success of the push → late success of the delete: at the end, the refusal error is cleared).
    The same check is done after an in-time push response (the push could be sent = not blocked. Example: after a delete of a non-followed id times out,
    following that Entity and a successful push clear the delete's unknown-result error). Once cleared, or if the Entity is not blocked, the tag is forgotten (also when a non-blocking record is forgotten due to the limit, the tag is forgotten once the Entity has no records).
  - In either case, the block is lifted at that point. The tag is already gone, so if the writer throws on the write, the existing "no tag" rule applies
    (in the same session, an error with `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` is recorded; after logout / reset, nothing is recorded). Nobody is awaiting it, so it does not reject.
- A late response that does not show the result (a client-side failure, a malformed response, a server error that does not show the result) keeps the block, and is not put into `unreachedCommits` (not re-sent by repush).
  If the lineage is the same, an error with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` (including the original error's message) is recorded.
  Those the server responded to (a malformed response, a server error that does not show the result) are then confirmed by pull (see "Confirmation by pull" below).
- When the Entity is re-followed with follow / followAll (the lineage changes and the block is lifted), the unknown-result errors recorded for that Entity are also cleared (checked after the write).
- If the response never comes (or only client-side failures come), the Entity cannot be pushed until the app calls `resolveUnknown` or re-fetches and re-follows the Entity
  (the lineage changes and the block is lifted). A request whose response has not come may still be applied, so pull does not lift the block.
  This is an intentional limitation. The current protocol has no safe way to decide automatically "whether it was applied" in this case.
- Block records are kept in memory only, with a guideline of 1000 entries. When exceeded, only records that no longer block (the Entity has been unfollowed, or the lineage changed and the sent IDs are not in commits either) are forgotten, oldest first.
  Records that still block are not forgotten even beyond the count (the same policy as the confirmed-ID registry). They are lost when the app restarts (handled in Phase 6, like H7. ✅ ADR-0012: with a deduplicating server, a re-send after a restart is skipped by the same IDs).
  If the count is exceeded while the Entity is gone due to a reset (treated as unfollowed), the record may be forgotten. If a saved state is then restored, the re-send cannot be prevented (rare).
- Protection against restoring after a reset relies on the IDs of the sent commits (trustworthy operation IDs). A push sent from a state without IDs (state written by an old version, legacy IDs)
  records its IDs as `ids = []`, so a restore after the lineage changes is not protected (it blocks only while the lineage is the same).

### Server markers and InternalServer

`InternalServer` is returned both for failures before the write (a `TypeError` in authorize, a push rolled back successfully after a DB connection error, etc.) and for failures after the write
(a failure to end the transaction or to roll back in `PhenylEntityClient#push`, a read failure in a DbClient that writes and then reads).
`guessServerErrorType` maps every subclass of `Error` (`MongoError`, `TypeError`, etc.) to `InternalServer`, so the type alone cannot distinguish them.
So the side that knows (the server) marks the error, and the client reads the marker. The marker is put in the error's `detail.writeResult` (`"notApplied" | "unknown"`).
It is only added to `detail`, with neither the type nor the message changed, so old clients that do not know the marker see the error as before. `detail` survives `toJSON` → JSON → `createServerError`.

Server side (`markWriteResult` / `markedServerErrorJSON` / `writeResultOf` in `@phenyl/utils`):

- `PhenylRestApi#handleRequestData`: anything thrown before execution (request validation, session, name resolution, authorize, normalize, validate)
  is `"notApplied"`. Failures of read-only methods (find / findOne / get / getByIds / pull / runCustomQuery) are also `"notApplied"`.
  Failures in executing any other method (a throw, or a `type: "error"` response returned by `wrapExecution`) are determined by tracking the calls to the execution callback (`executeOwn`) that
  `DefinitionExecutor#run` passes to `wrapExecution`:
  - Never called (`wrapExecution` threw `Forbidden` or similar before execution): `"notApplied"`.
  - Called, for push / delete: wait until all calls have finished (if the server answered while an execution was still writing, the confirming pull could arrive before that write,
    be wrongly judged "not applied", and cause double application); then, if every call was a push / delete and failed with the `"notApplied"` marker, `"notApplied"`
    (e.g. when `wrapExecution` wraps a rolled-back push in another `Error` and rethrows it. For push / delete, `PhenylEntityClient` re-marks the error on every failure,
    so a stale marker left on a shared error instance need not be trusted. The marker is judged by the method of each call; if a push's `wrapExecution`
    calls `updateById` etc., the marker of that error is not trusted). Otherwise `"unknown"` (so that a bare `Error` after execution
    is not read as a "not applied" `BadRequest`).
  - Called, for any other method: answer `"unknown"` immediately, without waiting for the calls to finish (read-only methods are `"notApplied"`).
    The client confirms by pull only for push / delete, so there is no need to wait.
  - If the thrown error itself carries the `"unknown"` marker, `"unknown"`. Calls to the callback after the determination (executions delayed by `wrapExecution`)
    are not executed, and are rejected with a `"notApplied"` error (calls after a success has been answered are not refused. Even if `wrapExecution` does not await that rejection,
    it does not become an unhandled rejection).
  - The marker is attached not to the thrown error but to the response payload (a copy in wire format made by `markedServerErrorJSON`). So even for errors with their own `toJSON`, or
    whose `detail` is not a plain object, the marker survives JSON (if `detail` cannot become an object, it is put in `detail.value`),
    and if several requests throw the same error instance, the marker of an earlier request does not persist (apart from `ok` / `at` /
    `type` / `toJSON`, which `createServerError` sets as before, the thrown error is not modified). The direct client (`PhenylRestApiDirectClient`; `ServerLogic.restApiClient`,
    `PhenylRestApi#createDirectClient`) throws a marked copy, made from the original error kept in the payload (under a non-enumerable symbol), of the same class (`instanceof` holds) and
    with its own properties (`code` etc.) (`errorOfResponsePayload`). Over HTTP it stays the `Error` made from the payload.
    Constraints of the copy: `stack` keeps the original value as is. Methods and getters that touch `#private` fields throw on the copy, and `Error.isError` / `util.types.isNativeError` are false. Host errors with internal slots, such as `DOMException`, cannot be copied, so the `Error` made from the payload is thrown.
  - If, for push / delete, `wrapExecution` fails without waiting for the execution, the response is not returned until the execution finishes (a wrapper that implements a timeout
    cannot make the response earlier with that timeout). For other methods, the server answers as soon as `wrapExecution` fails.
- `markWriteResult` keeps an `"unknown"` marker, and overwrites a `"notApplied"` marker with `"unknown"` (so that a shared error instance is not read as "not applied"
  after a failure following a write).
- `PhenylEntityClient#push`: failures up to acquiring the lock (`NotFound`, `Cannot acquire lock`) and failures that were rolled back successfully (including validation failures) are `"notApplied"`
  (the error type is not changed; a DB driver error stays `InternalServer`). Rollback failures and transaction-end failures become `InternalServer` with `"unknown"`.
- `PhenylEntityClient#delete`: DbClient failures are `"unknown"`, `NotFound` is `"notApplied"`.
- A failure in delivering the VersionDiff (`versionDiffPublisher`) does not fail the request (both a synchronous throw and a rejection of the returned promise are caught and logged, and the result is returned).
  If an applied request looked like a failure, the client could not know it was applied.

Client side (`@phenyl/client`):

- A `"notApplied"` marker, or an unmarked server error other than `InternalServer`: failure (`failed`). The commits remain and can be pushed again.
- An `"unknown"` marker: unknown result. It blocks, as for a timeout (an error with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` / `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` is recorded under the tag,
  the commits are kept and not put into `unreachedCommits`; the operation of pushAndCommit is not committed). After that, the confirmation by pull below is done.
- An unmarked `InternalServer` (an old server that does not mark errors): handled likewise as an unknown result, and confirmed by pull (it does not keep blocking unconditionally).
- A malformed push response (the server responded but it is not a `PushResult`) also blocks as an unknown result and is confirmed by pull (previously it was only recorded and did not block).
- `isNotAppliedError` (is it evidence of "not applied") and `writeResultOf` (the marker) are exported as predicate functions. The meaning of `isServerError` does not change.

### Confirmation by pull

Every operation the server applies advances the version by one. So if a pull made after the server has finished returning its response (finished processing the request)
returns the versionId at send time (the push's `versionId`; for delete, the Entity's versionId at send time) unchanged, the request applied nothing.

- For in-time unknown results (an `"unknown"` marker, an unmarked `InternalServer`, a malformed response), and for late responses of the same kinds to timed-out requests,
  the record is marked "responded" and one pull (with the `versionId` at send time) is sent immediately (in the Entity's queue; it follows `requestTimeoutMs` if set).
  The result of the pull is not applied to the local state (it is only a check).
  - The versionId at send time came back: the block is lifted and it is treated as a failure (the outcome is `failed`; `state.error` records under the tag the server error, or, for a malformed response,
    an error saying "the pull showed it was not applied"). The commits can be pushed again.
  - A different versionId: it stays unknown (the outcome is `unknown`). **The versionId also changes because of other clients' writes, so in that case too it stays unknown** (the safe side).
    The confirmation assumes that the versionId the client based its push on was the latest on the server. If the client was behind (another client had
    written before the send), a later pull will not return the versionId at send time either, so it can only be resolved by `resolveUnknown` or by re-following.
  - The pull failed: it stays unknown.
  - For delete, the pull returns `NotFound`: it was deleted (not necessarily by our delete, but either way the Entity is gone). It is unfollowed, and the outcome is `confirmed`.
  - For delete, the pull succeeded: it was not deleted, regardless of versionId (this can be confirmed even if the client was behind). The block is lifted and it is treated as a failure.
  - When treated as a failure, the outcome's error is a copy of the server error with the `"notApplied"` marker (`isNotAppliedError` is true.
    For a malformed response, it is the client's `InvalidData` error, and `isNotAppliedError` is false).
- The same check is done on later pulls of that Entity called by the app (only for records that were already "responded" when the pull was sent. If the versionId at send time comes back, the record is removed;
  for a delete record with `NotFound`, the Entity is unfollowed and the pull resolves). When the block is lifted, the unknown-result errors recorded for that Entity are also cleared.
- **A request whose response has not come yet (one that merely timed out) is not released by pull**, because it may still reach the server and be applied.
- A request whose lineage had changed by the time its response arrived is not confirmed on the spot (the record remains and may be confirmed by a later pull).

### The explicit way out: resolveUnknown

`client.resolveUnknown({ entityName, id }, "retry" | "discard")` (Redux: `actions.resolveUnknown(...)` = `phenyl/resolveUnknown`; React: `useResolveUnknown`).
It runs in the Entity's queue.

- `"retry"`: removes all unknown-result records of that Entity and clears the unknown-result errors for that Entity. The commits remain and can be pushed again
  (the app accepts the risk of double application).
- `"discard"`: removes them likewise, then removes the commits those pushes sent (by operation ID; if not all the IDs of the sent operations are trustworthy IDs (including when legacy IDs are mixed in), then, if the lineage is the same, as many as were sent, from the head), and pulls the Entity
  (if the pull fails, it rejects as `pull` does; the commits stay removed). The app accepts the possibility that they were not applied.
- If there are unknown-result records, both renew the lineage (if there are none, they only clear the errors, without changing the lineage or pulling). A late success of a request whose response has not come yet is treated as a response of the old lineage: the sent IDs are recorded as confirmed and a catch-up pull is done
  (even if commits remain after `"retry"`, the next push removes them by ID and pulls; it does not re-send them).
- Block records exist only in the process's memory. They are lost when the app restarts, and the block is lifted (handled in Phase 6, like H7. ✅ ADR-0012: with a deduplicating server, subsequent re-sends are skipped by the same IDs. An engine with proof re-sends the unknown push with the next push and confirms it).

### Unknown delete results

delete is idempotent, so there is no need to stop pushes indefinitely because of an unknown delete. While it is unknown, pushes of that lineage are refused, but
it is resolved by confirmation by pull (`NotFound` → deleted → unfollow; the Entity exists → not deleted regardless of versionId → released and treated as a failure), by `resolveUnknown`, or by re-following.

### Limitations

- If a custom DbClient or a custom definition throws, without a marker, outside execute (authorize / validate, etc.) after applying, it is treated as "not applied".
  An unmarked error thrown inside execute becomes `"unknown"`.
- A not-applied failure after `wrapExecution` has called the execution (e.g. throwing `Forbidden` after looking at the result of the execution) becomes `"unknown"`.
  Confirmation by pull can release it **only if the versionId the client based its push on was the latest on the server**. If the client was behind
  (another client wrote first), the pull cannot return the versionId at send time, so it cannot be confirmed and can only be resolved by `resolveUnknown` or by re-following.
- The confirming pull is a read, so with a setting where the DbClient sends reads to a secondary (mongodb's `readPreference` set to `secondary`, etc.),
  the pull may return stale data (the versionId at send time) and judge an applied push as "not applied" (double application). Use it with a setting that reads from the primary for confirmation.
- Treating a malformed (non-`PushResult`) success response as "the server has finished responding" and confirming by pull is correct only if that body was returned by the server (its request processing).
  If a proxy or similar in between returned a different body with a success status while the server was still processing, the request may be applied after the confirming pull (rare. Unreadable bodies such as HTML are treated as client-side failures and are not confirmed).
- `isNotAppliedError` / `writeResultOf` are used on the outcome's error. `state.error` holds only `{ type, at, message, actionTag }`, so the marker does not survive there
  (a server error recorded in `state.error` is, for push / delete, always "not applied").
- login is also `confirmed` (with `followUpError`; also recorded in `state.error`) when the server logged in but the write of the result could not be assembled (same as push).

### pull timeout

pull rejects (`type: "NetworkFailed"`; the message starts with `REQUEST_TIMEOUT_ERROR_PREFIX`). A late response is ignored (not applied, as with the existing stale responses).
If the follow-up pull after a push times out, it is treated as a failure of the follow-up pull (an error with `FOLLOW_UP_PULL_ERROR_PREFIX`; the push itself succeeded).

### delete timeout

An error starting with `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` (`InvalidData`) is recorded, and the operation ends with the Entity still followed.
Until the result is known (a success response, or a server error), push / commitAndPush / pushAndCommit / repush of that lineage (generation) are not sent, and
an error with the same prefix is recorded (if the server deleted it, a push is pointless, so it is stopped before waiting for NotFound).
A late response is processed as a task in the queue. With a client-side failure or a server error that does not show the result, it stays unknown (the block continues, and an error with the same prefix is recorded;
even for a delete of a non-followed Entity, it is recorded if the lineage has not changed, as for an in-time failure). For a server error that does not show the result, it is then confirmed by pull (above).

A successful delete unfollows the Entity **only if the lineage is the same as at send time, whether in time or late** (regardless of whether `requestTimeoutMs` is set).
Previously, an in-time success also unfollowed an Entity that had been re-followed in the meantime. That lost the commits made after re-following, so it was aligned with the same lineage rule as push responses.
In exchange, an Entity already deleted on the server stays followed, and subsequent push / pull fail with `NotFound` (the app unfollows it).
The failure error is recorded if the lineage has not changed (including failures of deletes of non-followed Entities, as before). A late success clears the recorded unknown-result error of the delete.

### The transport's own timeout

This handling is limited to the engine's `requestTimeoutMs`. If the transport rejects with its own timeout (especially with `NetworkFailed`), it looks like an ordinary send failure to the engine:
the commits go into `unreachedCommits` and are re-sent by repush (the H7 risk of double application). Set the timeout with `requestTimeoutMs`, not in the transport.

### Relation to waiting for the server's push lock

> Since ADR-0022 (5.0.0), a push takes a lock only on a database without transactions, and is not rolled back when its result is unknown: it looks at what is stored. The waits below still hold for
> an Entity that another push has locked, and a push of an Entity that others keep changing gives up after about 3.5 seconds with the same error. Errors of the database other than contention are no longer retried. The rest of this section describes the server before that.

`PhenylEntityClient#push` locks the Entity before applying. While the lock cannot be acquired, it tries up to 5 times with exponential backoff
(the wait of 200 ms × (2^(n-1) + random) is not inserted after the last attempt, so there are 4 waits, at worst about 3.0–3.8 seconds; after that it fails with `Cannot acquire lock`).
`requestTimeoutMs` should be longer than this. If it is shorter, a push waiting for the lock becomes unknown, and pushes of that Entity stop.
A push to a non-existent Entity fails immediately with `NotFound` without waiting for the lock (previously it could not be distinguished from lock contention, and failed with `BadRequest` after waiting about 6.6 seconds.
memory-db / mongodb `updateAndGet` / `updateById` throw `BadRequest`, not `NotFound`, when the filter merely does not match).
For a `DbClient` that also throws `NotFound` when the filter merely does not match (the earlier `@phenyl/memory-db` / `@phenyl/mongodb`, custom DbClients),
`acquireLock`, on receiving `NotFound`, checks existence with `dbClient.get`, and retries as lock contention if the Entity exists (if not, it returns `NotFound` immediately.
If `get` fails with something other than `NotFound`, it assumes the Entity exists and retries).
`acquireLock` treats errors other than `NotFound` (including DB connection errors) as lock contention and retries (as before; at worst it becomes `Cannot acquire lock` after the time above).

## Consequences

- Head-of-line blocking can be removed, opt-in. The default behaviour does not change, except for the delete lineage rule (a success response does not unfollow an Entity re-followed after the send) and
  treating pushes / deletes that failed with a server error that does not show the result (an `"unknown"` marker, an unmarked `InternalServer`) or with a malformed response as unknown
  (confirmed by pull; see "Server markers and InternalServer" above). Combined with a new server, the default path blocks only
  when the server marks `"unknown"` (a failure after execution), and it is resolved if that pull returns the versionId at send time. If the client was behind,
  `resolveUnknown` or re-following is needed.
- "Unknown" is visible to the app (the error prefix). The app must not re-commit on this error (that would apply it twice).
- While the result is unknown, the Entity cannot be pushed. If there is neither a response showing the result nor a confirmation by pull, it is resolved by `resolveUnknown` or by re-following (a late client-side failure does not release it either; erring on the safe side). Pull is possible, but if the server had applied it, it appears twice in head.
- The fundamental solution is ADR-0004 (operation IDs on the wire and server-side deduplication). Once that is in place, a timed-out push can be safely re-sent with the same IDs, and blocking becomes unnecessary.
- Tests: `modules/client/test/request-timeout.test.ts` and `modules/redux/test/spec/request-timeout.test.ts` (the option via Redux).
  The former covers late success after a timeout, server errors, client-side failures (`SyntaxError` / `NetworkFailed` / non-Phenyl bodies), malformed responses,
  re-push before the response, an intervening pull, retrying pushAndCommit, re-follow, restore after reset, pull / follow-up pull / delete timeouts,
  refusing pushes because of an unknown delete, the delete lineage rule, clearing resolved unknown-result errors, and the error predicate functions.
  `modules/client/test/unknown-pushes.test.ts` covers the record limit (records that are blocking are not forgotten), and
  `modules/memory-db/test/push-lock.test.ts` / `modules/mongodb/test/push-lock.test.ts` cover distinguishing lock waits from NotFound.
  Only the memory-db one covers a DbClient that returns NotFound for a filter mismatch, and the `detail.writeResult` marker.
  Markers in the REST layer and VersionDiff delivery failures are covered by `modules/rest-api/test/write-result.test.ts`, the wire round trip of markers by `modules/utils/test/write-result.test.ts`,
  reading markers, confirmation by pull, `resolveUnknown` and clearing errors by follow by `modules/client/test/write-result.test.ts`,
  Redux's `phenyl/resolveUnknown` by `modules/redux/test/spec/request-timeout.test.ts`, and `useResolveUnknown` by `modules/react/test/network-hooks.test.tsx`.
  The handling of `InternalServer` and per-Entity tags is covered by `InternalServer: ...` and `stale result-unknown errors with several blockers (N2)` in `request-timeout.test.ts`.
