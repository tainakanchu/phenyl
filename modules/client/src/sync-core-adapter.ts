/**
 * Small helpers that connect the Redux LocalState to `@phenylene/sync-core`.
 *
 * `LocalEntityInfo` (interfaces) and `EntitySyncState` (sync-core) have the
 * same shape; the only difference is `versionId`, which sync-core types as
 * `string | null | undefined` while LocalEntityInfo uses `string | null`.
 * sync-core never invents a versionId: it only copies values that came from
 * the server or from the LocalState itself, so the narrowing cast in
 * `toLocalEntityInfo` does not introduce new values.
 */
import { createDocumentPath, GeneralUpdateOperation } from "sp2";
import { Entity, LocalEntityInfo, VersionDiff } from "@phenylene/interfaces";
import { EntitySyncState, VersionDiffInput } from "@phenylene/sync-core";

export function toSyncState<E extends Entity>(
  info: LocalEntityInfo<E>
): EntitySyncState<E> {
  return info;
}

export function toLocalEntityInfo<E extends Entity>(
  s: EntitySyncState<E>
): LocalEntityInfo<E> {
  // Narrow cast, see the module comment.
  return s as LocalEntityInfo<E>;
}

/**
 * An operation that replaces the whole entity info at
 * `entities.<entityName>.<id>` with a single `$set`.
 */
export function entityInfoToOperation<E extends Entity>(
  entityName: string,
  id: string,
  s: EntitySyncState<E>
): GeneralUpdateOperation {
  return {
    $set: {
      [createDocumentPath("entities", entityName, id)]: toLocalEntityInfo(s),
    },
  };
}

/**
 * An operation that sets `origin`, `versionId` and `head` of the entity info
 * field by field (commits are left untouched). Used for transitions that never
 * change commits (pull, patch), and keeps the payload shape of the legacy
 * `LocalStateUpdater.rebase` / `patch`.
 */
export function originChangeToOperation<E extends Entity>(
  entityName: string,
  id: string,
  s: EntitySyncState<E>
): GeneralUpdateOperation {
  return {
    $set: {
      [createDocumentPath("entities", entityName, id, "origin")]: s.origin,
      [createDocumentPath("entities", entityName, id, "versionId")]:
        s.versionId,
      [createDocumentPath("entities", entityName, id, "head")]: s.head,
    },
  };
}

/**
 * `VersionDiff` of `@phenylene/interfaces` does not declare `operation`, but
 * servers broadcasting diffs (e.g. `updateMulti`) attach it. Read it without
 * widening the interface.
 */
export function toVersionDiffInput(
  versionDiff: VersionDiff<string>
): VersionDiffInput {
  const { prevVersionId, versionId } = versionDiff;
  const { operation } = versionDiff as VersionDiff<string> & {
    operation?: GeneralUpdateOperation | null;
  };
  return { prevVersionId, versionId, operation };
}
