import { GeneralUpdateOperation, update } from "sp2";
import {
  EntityNameOf,
  GeneralTypeMap,
  PushCommandOf,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import {
  commitIdsOf,
  EntitySyncState,
  findConfirmedPrefixLength,
  SentPush,
} from "@phenylene/sync-core";

/** A push request and how to record its outcome (see `SyncEngine.runPush`). */
export type PushTask<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>> = {
  entityName: EN;
  id: string;
  tag: string;
  /** Generation captured when the sent commits were read. */
  generation: string;
  command: PushCommandOf<TM, EN>;
  sent: SentPush;
  /**
   * Whether the server had proven that it deduplicates when the push was
   * sent (`SyncEngine.runPush`, ADR-0012): only then may a push of unknown
   * result be resent (`UnknownPush.dedupProvenAtSend`).
   */
  dedupProvenAtSend?: boolean;
  /**
   * The client's own operations that the push result may report among the
   * server's operations (`SyncEngine.echoableOwnOf`, set when it is sent).
   */
  echoableOwn?: GeneralUpdateOperation[];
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
  | {
      type: "applied";
      state: EntitySyncState<E>;
      /** The pulled operations (a diff); undefined for a full entity. */
      operations?: GeneralUpdateOperation[];
    }
  | { type: "failed"; state: EntitySyncState<E>; error: any };

/**
 * For pushAndCommit: the pushed `operation` (with its operation id) was sent
 * after the commits `atSend` (with their ids) but was never added to the
 * local commits.
 *
 * If `atSend` is still a prefix of the current commits (compared by
 * operation id when both sides have them, see `findConfirmedPrefixLength`),
 * returns a virtual state in which `operation` is placed right after them,
 * so that commits made while the request was in flight are kept. Otherwise
 * returns the current state (stale path): the operation is never added
 * locally, and the follow-up pull brings it from the server.
 */
export function withPushedOperation<E>(
  current: EntitySyncState<E>,
  atSend: { commits: GeneralUpdateOperation[]; ids: string[] },
  pushed: { operation: GeneralUpdateOperation; id: string }
): EntitySyncState<E> {
  const currentIds = commitIdsOf(current);
  const n = findConfirmedPrefixLength(
    current.commits,
    atSend.commits,
    currentIds,
    atSend.ids
  );
  if (n < 0) return current;
  const commits = [
    ...atSend.commits,
    pushed.operation,
    ...current.commits.slice(n),
  ];
  // `head` keeps invariant I1 of the virtual state; applyPushResult always
  // removes at least `operation` from it and recomputes head.
  const head = update(current.origin as any, ...commits) as E;
  const { origin, versionId } = current;
  if (currentIds === undefined || atSend.ids.length !== atSend.commits.length) {
    return { origin, versionId, commits, head };
  }
  const commitIds = [...atSend.ids, pushed.id, ...currentIds.slice(n)];
  return { origin, versionId, commits, head, commitIds };
}
