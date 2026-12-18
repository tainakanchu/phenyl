import { GeneralUpdateOperation, update } from "sp2";
import {
  EntityNameOf,
  GeneralTypeMap,
  PushCommandOf,
  ResponseEntityOf,
} from "@phenyl/interfaces";
import {
  EntitySyncState,
  findConfirmedPrefixLength,
  SentPush,
} from "@phenyl/sync-core";

/** A push request and how to record its outcome (see `SyncEngine.runPush`). */
export type PushTask<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>> = {
  entityName: EN;
  id: string;
  tag: string;
  /** Generation captured when the sent commits were read. */
  generation: string;
  command: PushCommandOf<TM, EN>;
  sent: SentPush;
  /** Builds the state the push result is applied to (pushAndCommit). */
  toBase?: (
    current: EntitySyncState<ResponseEntityOf<TM, EN>>
  ) => EntitySyncState<ResponseEntityOf<TM, EN>>;
  /** Extra operations on success, computed right before the assign. */
  onSuccess: () => GeneralUpdateOperation[];
  /** Extra operations on failure (after the error), computed right before the assign. */
  onFailure: (e: any) => GeneralUpdateOperation[];
};

/** Result of `SyncEngine.pullUntilApplied`. */
export type FollowUpPullOutcome<E> =
  | { type: "discarded" }
  | { type: "applied"; state: EntitySyncState<E> }
  | { type: "failed"; state: EntitySyncState<E>; error: any };

/**
 * For pushAndCommit: the pushed `operation` was sent after `commitsAtSend`
 * but was never added to the local commits.
 *
 * If `commitsAtSend` is still a prefix of the current commits, returns a
 * virtual state in which `operation` is placed right after them, so that
 * commits made while the request was in flight are kept. Otherwise returns
 * the current state (stale path): the operation is never added locally, and
 * the follow-up pull brings it from the server.
 */
export function withPushedOperation<E>(
  current: EntitySyncState<E>,
  commitsAtSend: GeneralUpdateOperation[],
  operation: GeneralUpdateOperation
): EntitySyncState<E> {
  const n = findConfirmedPrefixLength(current.commits, commitsAtSend);
  if (n < 0) return current;
  const commits = [...commitsAtSend, operation, ...current.commits.slice(n)];
  // `head` keeps invariant I1 of the virtual state; applyPushResult always
  // removes at least `operation` from it and recomputes head.
  return {
    origin: current.origin,
    versionId: current.versionId,
    commits,
    head: update(current.origin as any, ...commits) as E,
  };
}
