import {
  EntityNameOf,
  GeneralTypeMap,
  LocalStateOf,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import { OperationOutcome } from "./outcome.js";
import { SyncConflict } from "./sync-events.js";

/** What the resolution helpers use of a client (`PhenylClient` or the Redux-backed one). */
export interface ConflictResolutionTarget<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  follow(payload: {
    entityName: EntityNameOf<TM>;
    entity: ResponseEntityOf<TM, EntityNameOf<TM>>;
    versionId: string | null | undefined;
  }): Promise<void>;
  pull(payload: { entityName: EntityNameOf<TM>; id: string }): Promise<void>;
  pushWithOutcome(payload: {
    entityName: EntityNameOf<TM>;
    id: string;
  }): Promise<OperationOutcome>;
  resolveUnknown(
    payload: { entityName: EntityNameOf<TM>; id: string },
    mode: "retry" | "discard"
  ): Promise<void>;
  getConflicts(entityName?: string, id?: string): readonly SyncConflict[];
  dismissConflict(
    payload: { entityName: string; id: string },
    kind?: SyncConflict["kind"]
  ): void;
}

/**
 * `discardLocal` (ADR-0015): drops the entity's local commits and takes the
 * server's state. The entity is followed again with its confirmed origin
 * and versionId (a `follow`, so its lineage is renewed: its conflicts and
 * any unknown-result block go, a response still in flight is handled as one
 * of an older lineage, and its `unreachedCommits` entries are removed),
 * then pulled. Rejects when the entity is not followed, or as `pull` when
 * the pull fails (the commits are dropped all the same). Commits whose push
 * may have reached the server (an unknown result) may still be applied
 * there. Not for a `deleted` entity (the pull answers NotFound): unfollow
 * it instead.
 */
export async function discardLocal<TM extends GeneralTypeMap>(
  target: ConflictResolutionTarget<TM>,
  payload: { entityName: EntityNameOf<TM>; id: string }
): Promise<void> {
  const { entityName, id } = payload;
  const info = (target.getState().entities as any)?.[entityName]?.[id];
  if (info == null) {
    throw new Error(
      `discardLocal: the entity "${String(
        entityName
      )}" "${id}" is not followed.`
    );
  }
  await target.follow({
    entityName,
    entity: info.origin,
    versionId: info.versionId,
  });
  await target.pull({ entityName, id });
}

/**
 * `keepLocal` (ADR-0015), for a `samePath` conflict of pending commits:
 * pushes the commits as they are. The server applies them after the
 * operations of others (its order decides; nothing is merged). The
 * notification goes once the push is confirmed (a confirmed push clears
 * the `samePath` of the commits it sent); a push that fails or is refused
 * keeps it. Resolves with the push's outcome.
 */
export async function keepLocal<TM extends GeneralTypeMap>(
  target: ConflictResolutionTarget<TM>,
  payload: { entityName: EntityNameOf<TM>; id: string }
): Promise<OperationOutcome> {
  return target.pushWithOutcome(payload);
}

/** Options of `retryPush`. */
export type RetryPushOptions = {
  /**
   * With a push / delete of unknown result: give it up first
   * (`resolveUnknown(payload, "retry")`) and push, accepting that the
   * commits may be applied twice by a server that does not deduplicate
   * (ADR-0009). Default `false`: the push is sent only when the engine can
   * resend safely (the server has proven that it deduplicates, ADR-0012);
   * otherwise it is refused (outcome `unknown`) and the `unknown` conflict
   * stays.
   */
  acceptDoubleApply?: boolean;
};

/**
 * `retryPush` (ADR-0015): pushes the entity's commits again, e.g. after
 * logging in again (`unauthorized`). The failure conflicts of the entity are
 * forgotten first (a push that fails again reports its own). A push / delete
 * of unknown result is given up (`resolveUnknown(payload, "retry")`, the
 * commits may then be applied twice) only with `acceptDoubleApply`; without
 * it the push goes through only as a safe resend to a deduplicating server,
 * and is otherwise refused (outcome `unknown`, the conflict stays).
 * Resolves with the push's outcome.
 */
export async function retryPush<TM extends GeneralTypeMap>(
  target: ConflictResolutionTarget<TM>,
  payload: { entityName: EntityNameOf<TM>; id: string },
  options: RetryPushOptions = {}
): Promise<OperationOutcome> {
  const conflicts = target.getConflicts(payload.entityName, payload.id);
  const unknownResult = conflicts.some(isUnknownResult);
  if (unknownResult && options.acceptDoubleApply === true) {
    await target.resolveUnknown(payload, "retry");
  }
  for (const kind of ["unauthorized", "invalid", "deleted"] as const) {
    target.dismissConflict(payload, kind);
  }
  // An unknown-result conflict stays until the engine resolves it (a
  // confirmed resend, `resolveUnknown`); the others go now.
  for (const conflict of target.getConflicts(payload.entityName, payload.id)) {
    if (conflict.kind === "unknown" && !isUnknownResult(conflict)) {
      target.dismissConflict(payload, "unknown");
    }
  }
  return target.pushWithOutcome(payload);
}

function isUnknownResult(c: SyncConflict): boolean {
  return (
    c.kind === "unknown" &&
    (c.reason === "pushResult" || c.reason === "deleteResult")
  );
}
