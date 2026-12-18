/**
 * What happened to one push / commitAndPush / pushAndCommit / delete /
 * login, as decided by the engine where it took the branch (see
 * `SyncEngine.trackOutcome`). Only the operation's own request decides it:
 * a late response (after a timeout) does not change an outcome already
 * returned.
 *
 * - `confirmed`: the server applied the operation (push family: the commits
 *   sent are confirmed; delete: the entity was deleted, also when a pull
 *   verifying an unknown delete answered NotFound; login: logged in).
 *   Also when the response belongs to an older lineage (re-followed, reset
 *   meanwhile) and was discarded: the server applied it all the same; and
 *   when the push only removed local commits the server is known to have
 *   applied (`dropConfirmedCommits`) and had nothing else to send.
 *   `followUpError` is set when the server applied it but something after
 *   it failed (the follow-up pull of a stale response, the catch-up of a
 *   discarded response, the write of its result could not be observed, the
 *   writes of a login result could not be built): the error recorded in
 *   `state.error`. Do not commit again.
 * - `failed`: the request failed and is handled as "not applied": the
 *   commits are kept and may be pushed again (`error` is the request's
 *   error). A server error that proves it (`isNotAppliedError(error)`: marked
 *   `detail.writeResult: "notApplied"`, or unmarked and not
 *   `InternalServer`), or a result-unknown answer that a pull proved not
 *   applied (a push: its base versionId was found, which needs the client
 *   to have been at the server's version when it pushed; a delete: the
 *   entity was found). `error` is then a copy of the server error marked
 *   "notApplied" (`isNotAppliedError` is true), or for a malformed
 *   response an `InvalidData` error. A failure
 *   made on the client (e.g. `NetworkFailed`) is a send failure as before
 *   (a `NetworkFailed` push goes to `unreachedCommits`), but the server may
 *   still have applied it (H7, ADR-0009): pushing again then applies it
 *   twice.
 * - `unknown`: the server may or may not have applied it (the request timed
 *   out; or the server answered without telling, i.e. an error marked
 *   "unknown", an unmarked `InternalServer` or a malformed response, and
 *   the verifying pull could not prove that it was not applied; or a push
 *   was refused because an earlier push / delete of the entity has an
 *   unknown result, in which case nothing was sent). `error` is the
 *   result-unknown error (`isPushResultUnknownError` /
 *   `isDeleteResultUnknownError`). Do not commit again (ADR-0009); see
 *   `resolveUnknown` for the explicit exit.
 * - `nothing`: no request was sent and nothing was recorded (no commit to
 *   push, already pushed by an earlier queued push, the entity was
 *   unfollowed or reset while the operation waited).
 *
 * `tag` is the operation's network request tag (`state.error.actionTag`
 * when it recorded an error).
 */
export type OperationOutcome = {
  status: OperationStatus;
  tag: string;
  /** `failed` / `unknown`: why. */
  error?: unknown;
  /** `confirmed`: what failed after the server applied it. */
  followUpError?: unknown;
};

export type OperationStatus = "confirmed" | "failed" | "unknown" | "nothing";
