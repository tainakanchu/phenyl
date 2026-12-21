# ADR-0003: Do not apply a response to origin if versionId changed after sending; mark it "needs pull" instead

- Status: Accepted
- Date: 2026-12-17

## Context

In the current protocol, a push response is either "the diff operations from the versionId the client sent" or "the whole Entity".
If, after a push is sent and before its response arrives, the local `versionId` and `origin` have advanced
because of a pull / a VersionDiff / another push's response, applying the diff response to `origin` as is
applies the same operations twice (`$inc` / `$push` corrupt values).

On the other hand, the fact that a push response came back means that "the operations sent have been applied on the server".
If they are left as unconfirmed commits, they are re-sent with the next push and applied twice on the server.

## Decision

When a response arrives and `state.versionId !== sent.baseVersionId` (or the operations sent do not match the front of commits):

- Remove the sent operations from commits (because the server has applied them).
- Do not change `origin` or `versionId`.
- Return `needsPull: true` in the result; the caller (Redux middleware / client) performs a pull.

A pull response is also not applied if the `baseVersionId` at send time differs from the current `versionId` (to prevent rollback and double application from old responses).

## Consequences

- The operations may temporarily "disappear" from head (they reappear with the next pull). Consistency is prioritized over UX (project priority 1).
- Callers must not ignore `needsPull`.

## Notes (added after the Phase 1 review)

- When the Redux middleware receives a stale push response, it first performs a pull, and reflects the removal of the commits and the pull result in a single assign.
  As a result, the "temporarily disappear" above does not happen as long as the pull succeeds.
  If the pull response itself is stale (versionId advanced via VersionDiff during the pull), it pulls again from the current versionId (up to 3 times in total, N1).
  Only if the pull fails, or is stale up to the limit, is the removal of the commits reflected and recorded in `state.error` under the push's tag, where it remains until the next successful pull.
- The rule of matching the sent ops by deep equality in the stale check assumes the same lineage (the app has not replaced the state with follow / reset).
  A response whose lineage has changed is discarded by the caller (the middleware's generation rule) and is not passed to sync-core.
  If the discarded response was a success and the Entity is still followed, the middleware pulls in the new lineage (N2; like N1, retried up to 3 times if stale).
  However, across a logout / reset, neither the follow-up pull nor error recording is done (because LocalState is initialized, responses from the previous session are not carried into the new state).
  Switching to a different session ID without a logout is not treated as a boundary (the state and the followed Entities are carried over, and the state of the Entity on the server does not depend on the session, so the client catches up by pulling in the current session).
- So that a failure of the follow-up pull can be distinguished from a failure of the push itself, its message starts with `FOLLOW_UP_PULL_ERROR_PREFIX` ("Push succeeded, but the follow-up pull failed: "). In this case the app must not redo the commit (that would apply it twice).
- The `needsPull` returned by `applyVersionDiff` (patch) is intentionally not used by the middleware (it does not pull automatically).
  Most VersionDiffs from real servers have no operations, and pulling on every receipt would increase traffic, so whether to pull is left to the app (as before).
