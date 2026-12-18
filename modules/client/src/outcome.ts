/**
 * What happened to one push / commitAndPush / pushAndCommit / delete /
 * login, as decided by the engine where it took the branch (see
 * `SyncEngine.trackOutcome`). Only the operation's own request decides it:
 * a late response (after a timeout) does not change an outcome already
 * returned.
 *
 * - `confirmed`: the server applied the operation (push family: the commits
 *   sent are confirmed; delete: the entity was deleted; login: logged in).
 *   Also when the response belongs to an older lineage (re-followed, reset
 *   meanwhile) and was discarded: the server applied it all the same; and
 *   when the push only removed local commits the server is known to have
 *   applied (`dropConfirmedCommits`) and had nothing else to send.
 *   `followUpError` is set when the push succeeded but something after it
 *   failed (the follow-up pull of a stale response, the catch-up of a
 *   discarded response, or the write of its result could not be observed):
 *   the error recorded in `state.error`. Do not commit again.
 * - `failed`: the request failed and is handled as "not applied": the
 *   commits are kept and may be pushed again (`error` is the request's
 *   error). An error the server sent (other than `InternalServer`,
 *   `isServerError(error)`) proves it. A failure made on the client (e.g.
 *   `NetworkFailed`) is a send failure as before (a `NetworkFailed` push
 *   goes to `unreachedCommits`), but the server may still have applied it
 *   (H7, ADR-0009): pushing again then applies it twice.
 * - `unknown`: the server may or may not have applied it (the request timed
 *   out, failed with `InternalServer`, its response is malformed; or a push
 *   was refused because an earlier push / delete of the entity has an
 *   unknown result, in which case nothing was sent). `error` is the
 *   result-unknown error (`isPushResultUnknownError` /
 *   `isDeleteResultUnknownError`; for a malformed response, its
 *   `InvalidData` error). Do not commit again (ADR-0009).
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
