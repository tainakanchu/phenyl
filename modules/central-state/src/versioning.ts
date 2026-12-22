import {
  Entity,
  EntityMetaInfo,
  EntityVersion,
  EntityWithMetaInfo,
  GetCommandResult,
  MultiValuesCommandResult,
  ProEntity,
  PullQueryResult,
  PushCommandResult,
  QueryResult,
  SingleQueryResult,
} from "@phenylene/interfaces";
import {
  GeneralUpdateOperation,
  mergeUpdateOperations,
  normalizeUpdateOperation,
} from "sp2";

import { timeStampWithRandomString } from "@phenylene/utils";

const LOCK_PATH = "_PhenylMeta.locked";

/**
 * `operation` without the release of the push lock (`$unset` of
 * "_PhenylMeta.locked"), which servers before the D36 fix stored in the
 * version of a one-operation push. Such versions are kept (up to 100 per
 * entity), so the release is left out when they are read.
 */
function withoutLockRelease(
  operation: GeneralUpdateOperation
): GeneralUpdateOperation {
  const $unset = (operation as { $unset?: unknown } | null)?.$unset;
  if (
    $unset == null ||
    typeof $unset !== "object" ||
    !Object.prototype.hasOwnProperty.call($unset, LOCK_PATH)
  ) {
    return operation;
  }
  const unset: Record<string, unknown> = { ...($unset as object) };
  delete unset[LOCK_PATH];
  const result: Record<string, unknown> = { ...operation };
  if (Object.keys(unset).length > 0) {
    result.$unset = unset;
  } else {
    delete result.$unset;
  }
  return result as GeneralUpdateOperation;
}

/**
 * Utility classes containing static methods to attach versioning system to EntityClients.
 */
export class Versioning {
  /**
   * Create QueryResult with version info from entities.
   */
  public static createQueryResult<E extends Entity>(
    entities: Array<EntityWithMetaInfo<E>>
  ): QueryResult<E> {
    return {
      entities: entities.map(this.stripMeta),
      versionsById: this.getVersionIds(entities),
    };
  }

  /**
   * Create SingleQueryResult with version info from a entity.
   */
  public static createSingleQueryResult<E extends Entity>(
    entity: EntityWithMetaInfo<E>
  ): SingleQueryResult<E> {
    return {
      entity: this.stripMeta(entity),
      versionId: this.getVersionId(entity),
    };
  }

  /**
   * Create PullQueryResult with diff operations.
   */
  public static createPullQueryResult<E extends Entity>(
    entity: EntityWithMetaInfo<E>,
    versionId: string | null
  ): PullQueryResult<E> {
    const operations = this.getOperationDiffsByVersion(entity, versionId);
    if (operations == null) {
      return {
        entity: this.stripMeta(entity),
        versionId: this.getVersionId(entity),
      };
    }
    return { pulled: 1, operations, versionId: this.getVersionId(entity) };
  }

  /**
   * Create GetCommandResult from entity.
   */
  public static createGetCommandResult<E extends Entity>(
    entity: EntityWithMetaInfo<E>
  ): GetCommandResult<E> {
    const versionId = this.getVersionId(entity);
    if (versionId == null) {
      throw new Error("Entity must contain versionId after GetCommand.");
    }
    return {
      n: 1,
      entity: this.stripMeta(entity),
      prevVersionId: this.getPrevVersionId(entity),
      versionId,
    };
  }

  /**
   * Create MultiValuesCommandResult from entities.
   */
  public static createMultiValuesCommandResult<E extends Entity>(
    entities: Array<EntityWithMetaInfo<E>>
  ): MultiValuesCommandResult<E> {
    return {
      n: entities.length,
      entities: entities.map(this.stripMeta),
      prevVersionsById: this.getPrevVersionIds(entities),
      versionsById: this.getVersionIds(entities),
    };
  }

  /**
   * Create PushCommandResult from entity, updated entity and local versionId.
   */
  public static createPushCommandResult<E extends Entity>({
    entity,
    updatedEntity,
    versionId,
    deduplication,
    versionIds = [],
    isInterrupted = false,
  }: {
    entity: EntityWithMetaInfo<E>;
    updatedEntity: EntityWithMetaInfo<E>;
    versionId: string | null;
    /**
     * Only for a command with `operationIds` (ADR-0012): the ids it applied
     * and those it skipped as already applied. With a skipped id the result
     * is the full entity: a diff (master operations + the sent operations)
     * would apply the skipped operations twice on the client.
     */
    deduplication?: { applied: string[]; duplicates: string[] };
    /** The versions that the push wrote on `entity`, in this order. */
    versionIds?: string[];
    /** Whether others wrote versions between those. */
    isInterrupted?: boolean;
  }): PushCommandResult<E> {
    const ids =
      deduplication === undefined
        ? {}
        : {
            appliedOperationIds: deduplication.applied,
            duplicateOperationIds: deduplication.duplicates,
          };
    // The client applies the diff up to `entity`, then its own operations: it
    // must not get a version that has more than that. So the versions are
    // those of the push, not the latest ones, and if others wrote between its
    // operations (only without transactions), there is no diff.
    const operations =
      (deduplication !== undefined && deduplication.duplicates.length > 0) ||
      isInterrupted
        ? null
        : this.getOperationDiffsByVersion(entity, versionId);
    const isDiff = operations != null && versionIds.length > 0;
    const latestVersionId = isDiff
      ? versionIds[versionIds.length - 1]
      : this.getVersionId(updatedEntity);
    // With several operations, an intermediate version (D12).
    const prevVersionId = !isDiff
      ? this.getPrevVersionId(updatedEntity)
      : versionIds.length > 1
        ? versionIds[versionIds.length - 2]
        : this.getVersionId(entity);
    if (latestVersionId == null) {
      throw new Error("Entity must contain latestVersionId after PushCommand.");
    }
    if (operations != null) {
      return {
        n: 1,
        hasEntity: 0,
        operations,
        prevVersionId,
        versionId: latestVersionId,
        ...ids,
      };
    }
    return {
      n: 1,
      hasEntity: 1,
      entity: this.stripMeta(updatedEntity),
      prevVersionId,
      versionId: latestVersionId,
      ...ids,
    };
  }

  /**
   * Which operations of a push with `operationIds` to apply (ADR-0012),
   * decided on `entity` as it was locked by the push (so no other push can
   * record an id meanwhile):
   * - `{ skip: n }`: the first `n` operations are already recorded (their
   *   ids, on the same operations, in this order) and are skipped; none of
   *   the others is recorded. `n` is 0 when no id is recorded.
   * - `{ refuse: reason }`: anything else (a recorded id after a new one,
   *   recorded ids in another order, a recorded id on another operation),
   *   or, once versions may have been trimmed (100 stored, the first one not
   *   the creation of the entity), a base `versionId` that is
   *   not among the stored versions (null, or trimmed: the ids of older
   *   versions are gone, so their absence proves nothing). Nothing must be
   *   applied.
   */
  public static planDeduplicatedPush<E extends Entity>(
    entity: EntityWithMetaInfo<E>,
    versionId: string | null,
    operations: GeneralUpdateOperation[],
    operationIds: string[]
  ): { skip: number } | { refuse: string } {
    const versions: EntityVersion[] = entity._PhenylMeta?.versions ?? [];
    // The absence of an id is proven by the stored versions when none was
    // ever trimmed, or for the operations applied since the base version,
    // when it is stored. Versions are only ever trimmed to the latest 100
    // (`$slice: -100`), so fewer than 100 were never trimmed; 100 starting
    // with the creation of the entity (operation "") neither.
    const untrimmed = versions.length < 100 || versions[0].op === "";
    if (
      !untrimmed &&
      (versionId == null || !versions.some((v) => v.id === versionId))
    ) {
      return {
        refuse:
          "the base version of the push is not among the stored versions, so operations applied before it cannot be told apart",
      };
    }
    const recorded = new Map<string, number>();
    versions.forEach((version, index) => {
      if (typeof version.opId === "string") recorded.set(version.opId, index);
    });
    let skip = 0;
    while (skip < operationIds.length && recorded.has(operationIds[skip])) {
      skip++;
    }
    for (let i = skip; i < operationIds.length; i++) {
      if (recorded.has(operationIds[i])) {
        return {
          refuse: `the operation id "${operationIds[i]}" was already applied, but an operation before it was not`,
        };
      }
    }
    for (let i = 0; i < skip; i++) {
      const index = recorded.get(operationIds[i])!;
      if (i > 0 && index <= recorded.get(operationIds[i - 1])!) {
        return {
          refuse:
            "the already applied operation ids were applied in another order",
        };
      }
      if (versions[index].op !== JSON.stringify(operations[i])) {
        return {
          refuse: `the operation id "${operationIds[i]}" was applied with another operation`,
        };
      }
    }
    return { skip };
  }

  /**
   * Merge operations into one operation and attach metaInfo.
   * TODO This merge process (using mergeUpdateOperations) is incomplete.
   */
  public static mergeUpdateOperations(
    ...operations: GeneralUpdateOperation[]
  ): GeneralUpdateOperation {
    const mergedOperation = mergeUpdateOperations(...operations);
    const { operation } = this.attachMetaInfoToUpdateCommand({
      operation: mergedOperation,
    });
    return operation;
  }

  /**
   * Attach meta info ("_PhenylMeta" property) to the given entity.
   */
  public static attachMetaInfoToNewEntity<E extends ProEntity>(
    entity: E
  ): EntityWithMetaInfo<E> {
    const versionId = timeStampWithRandomString();
    const _PhenylMeta = {
      versions: [{ id: versionId, op: "" }],
    };
    return Object.assign({}, entity, { _PhenylMeta });
  }

  /**
   * Attach meta info to the given update command: a new version, whose
   * operation (returned to clients by pull / push) is `recordedOperation`,
   * by default the operation of the command, and whose `opId` is the client
   * operation id of a pushed operation (ADR-0012), when given.
   */
  public static attachMetaInfoToUpdateCommand<
    T extends { operation: GeneralUpdateOperation },
  >(
    command: T,
    recordedOperation: GeneralUpdateOperation = command.operation,
    opId?: string
  ): T {
    const normalizedOperation = normalizeUpdateOperation(command.operation);
    // `opId` only when given (ADR-0012): versions without it are stored as
    // before.
    const version: EntityVersion =
      opId === undefined
        ? {
            id: timeStampWithRandomString(),
            op: JSON.stringify(recordedOperation),
          }
        : {
            id: timeStampWithRandomString(),
            op: JSON.stringify(recordedOperation),
            opId,
          };
    const $push = Object.assign({}, normalizedOperation.$push, {
      "_PhenylMeta.versions": { $each: [version], $slice: -100 },
    });
    const newOperation = Object.assign({}, normalizedOperation, { $push });
    return Object.assign({}, command, { operation: newOperation });
  }

  /** The id of the version that `attachMetaInfoToUpdateCommand` attached. */
  public static newVersionIdOf(command: {
    operation: GeneralUpdateOperation;
  }): string {
    const { $push } = command.operation as unknown as {
      $push: { "_PhenylMeta.versions": { $each: [EntityVersion] } };
    };
    return $push["_PhenylMeta.versions"].$each[0].id;
  }

  /**
   * Create meta info of starting transaction: the lock `lockId` of a push.
   *
   * `id` and the times that the database sets (`renewedAt`, `checkedAt`) are
   * what counts. The others are for whoever looks at the entity.
   */
  public static createStartTransactionOperation(
    clientHeadVersionId: string | null,
    operations: GeneralUpdateOperation[],
    lockId: string
  ) {
    // Path by path: `renewedAt` is set by another operator of the same update.
    return {
      $set: {
        "_PhenylMeta.locked.id": lockId,
        "_PhenylMeta.locked.timestamp": new Date().toISOString(),
        "_PhenylMeta.locked.clientHeadVersionId": clientHeadVersionId,
        "_PhenylMeta.locked.ops": operations.map((op) => JSON.stringify(op)),
      },
    };
  }

  /**
   * Clear meta info of transaction
   */
  public static createEndTransactionOperation(): GeneralUpdateOperation {
    return {
      $unset: {
        "_PhenylMeta.locked": "",
      },
    };
  }

  /**
   * Get operation diffs by the given versionId.
   */
  public static getOperationDiffsByVersion<E extends Entity>(
    entity: EntityWithMetaInfo<E>,
    versionId: string | null
  ): GeneralUpdateOperation[] | null {
    if (versionId == null) return null;
    if (!entity.hasOwnProperty("_PhenylMeta")) return null;
    try {
      const { versions }: EntityMetaInfo = entity._PhenylMeta;
      const idx = versions.findIndex((version) => version.id === versionId);
      if (idx === -1) return null;

      return versions
        .slice(idx + 1)
        .map((version) => withoutLockRelease(JSON.parse(version.op)));
    } catch (e) {
      // Error while parsing metaInfo? It's OK
      return null;
    }
  }
  /**
   * Strip meta info ("_PhenylMeta" property) from the given entity.
   */
  public static stripMeta<E extends Entity>(entity: EntityWithMetaInfo<E>): E {
    if (entity.hasOwnProperty("_PhenylMeta")) {
      const copied: E & { _PhenylMeta?: EntityMetaInfo } = Object.assign(
        {},
        entity
      );
      delete copied._PhenylMeta;
      return copied;
    }
    return entity;
  }

  /**
   * Extract current version id from entity with meta info.
   */
  private static getVersionId<E extends Entity>(
    entity: EntityWithMetaInfo<E>
  ): string | null {
    const metaInfo = entity._PhenylMeta;
    if (metaInfo == null) return null;
    if (metaInfo.versions == null) return null;
    if (metaInfo.versions[metaInfo.versions.length - 1] == null) return null;
    return metaInfo.versions[metaInfo.versions.length - 1].id;
  }

  /**
   * Extract previous version id from entity with meta info.
   */
  private static getPrevVersionId<E extends Entity>(
    entity: EntityWithMetaInfo<E>
  ): string | null {
    try {
      const metaInfo: EntityMetaInfo = entity._PhenylMeta;
      return metaInfo.versions[metaInfo.versions.length - 2].id;
    } catch (e) {
      return null;
    }
  }

  /**
   * Extract current version ids from entities with meta info.
   */
  private static getVersionIds<E extends Entity>(
    entities: Array<EntityWithMetaInfo<E>>
  ): { [entityId: string]: string | null } {
    const versionsById: { [entityId: string]: string | null } = {};
    entities.forEach((entity: any) => {
      versionsById[entity.id] = this.getVersionId(entity);
    });
    return versionsById;
  }

  /**
   * Extract previous version ids from entities with meta info.
   */
  private static getPrevVersionIds<E extends Entity>(
    entities: Array<EntityWithMetaInfo<E>>
  ): { [entityId: string]: string | null } {
    const versionsById: { [entityId: string]: string | null } = {};
    entities.forEach((entity) => {
      versionsById[entity.id] = this.getPrevVersionId(entity);
    });
    return versionsById;
  }
}
