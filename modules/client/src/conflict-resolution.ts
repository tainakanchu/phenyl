import { EntityNameOf, GeneralTypeMap, LocalStateOf } from "@phenyl/interfaces";
import { OperationOutcome } from "./outcome";
import { SyncConflict } from "./sync-events";

/** What the resolution helpers use of a client (`PhenylClient` or the Redux-backed one). */
export interface ConflictResolutionTarget<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  follow(payload: {
    entityName: EntityNameOf<TM>;
    entity: any;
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
 * forgets the notification and pushes the commits as they are. The server
 * applies them after the operations of others (its order decides; nothing
 * is merged). Resolves with the push's outcome.
 */
export async function keepLocal<TM extends GeneralTypeMap>(
  target: ConflictResolutionTarget<TM>,
  payload: { entityName: EntityNameOf<TM>; id: string }
): Promise<OperationOutcome> {
  target.dismissConflict(payload, "samePath");
  return target.pushWithOutcome(payload);
}

/**
 * `retryPush` (ADR-0015): pushes the entity's commits again, e.g. after
 * logging in again (`unauthorized`). The failure conflicts of the entity are
 * forgotten first (a push that fails again reports its own). With a push /
 * delete of unknown result, `resolveUnknown(payload, "retry")` is called
 * first: the commits may then be applied twice (ADR-0009). Resolves with
 * the push's outcome.
 */
export async function retryPush<TM extends GeneralTypeMap>(
  target: ConflictResolutionTarget<TM>,
  payload: { entityName: EntityNameOf<TM>; id: string }
): Promise<OperationOutcome> {
  const conflicts = target.getConflicts(payload.entityName, payload.id);
  if (
    conflicts.some(
      (c) =>
        c.kind === "unknown" &&
        (c.reason === "pushResult" || c.reason === "deleteResult")
    )
  ) {
    await target.resolveUnknown(payload, "retry");
  }
  for (const kind of [
    "unauthorized",
    "invalid",
    "unknown",
    "deleted",
  ] as const) {
    target.dismissConflict(payload, kind);
  }
  return target.pushWithOutcome(payload);
}
