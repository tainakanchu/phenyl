import {
  DbClient,
  DeleteCommand,
  DeleteCommandResult,
  EntityClient,
  EntityWithMetaInfo,
  GeneralEntityMap,
  GetCommandResult,
  IdQuery,
  IdUpdateCommand,
  IdUpdateCommandResult,
  IdsQuery,
  Key,
  MultiInsertCommand,
  MultiInsertCommandResult,
  MultiUpdateCommand,
  MultiUpdateCommandResult,
  MultiValuesCommandResult,
  PreEntity,
  PullQuery,
  PullQueryResult,
  PushCommand,
  PushCommandResult,
  PushValidation,
  QueryResult,
  SessionClient,
  SingleInsertCommand,
  SingleInsertCommandResult,
  SingleQueryResult,
  WhereQuery,
  GeneralAuthCommandMap,
} from "@phenyl/interfaces";

import { GeneralUpdateOperation, mergeUpdateOperations } from "sp2";
import {
  assertValidOperationIds,
  createServerError,
  markWriteResult,
} from "@phenyl/utils";
import { PhenylSessionClient, PhenylSessionEntityMap } from "./session-client";
import { Versioning } from "./versioning";

export type PhenylEntityClientOptions<M extends GeneralEntityMap> = {
  validatePushCommand?: PushValidation<M>;
};

async function wait(msec: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, msec);
  });
}

// Exponential Backoff Algorithm. See https://en.wikipedia.org/wiki/Exponential_backoff
async function exponentialBackOff<R>(
  fn: () => Promise<{ isSucceeded: boolean; result: R | null }>,
  durationUnitMsec: number,
  trialLimit: number
): Promise<{ isSucceeded: boolean; result: R | null }> {
  let result: R | null = null;
  for (let trial = 1; trial <= trialLimit; trial++) {
    let { isSucceeded, result: fnResult } = await fn();
    result = fnResult;
    if (isSucceeded) {
      return { isSucceeded, result };
    }
    // No wait after the last trial: it would only delay the failure.
    if (trial === trialLimit) break;
    await wait(durationUnitMsec * (Math.pow(2, trial - 1) + Math.random()));
  }
  return { isSucceeded: false, result };
}

/**
 * The error of a push that failed after its operations may have been
 * written (ending the transaction failed, or the rollback failed):
 * `InternalServer`, whatever the DbClient threw, marked
 * `detail.writeResult: "unknown"` (`markWriteResult`). `@phenyl/client`
 * blocks the entity's pushes on it (ADR-0009).
 */
function appliedOrUnknownError(what: string, e: unknown): Error {
  const message =
    e != null && typeof (e as { message?: unknown }).message === "string"
      ? (e as { message: string }).message
      : String(e);
  return markWriteResult(
    createServerError(
      `The push may have been applied, but ${what}: ${message}`,
      "InternalServer"
    ),
    "unknown"
  ) as Error;
}

/**
 * EntityClient used in PhenylRestApi.
 * Support versioning and push/pull synchronization.
 * Pass dbClient: DbClient which accesses to data.
 * Optionally set merge strategy by options.validatePushCommand.
 */
export class PhenylEntityClient<M extends GeneralEntityMap>
  implements EntityClient<M> {
  dbClient: DbClient<M>;
  validatePushCommand: PushValidation<M>;

  constructor(
    dbClient: DbClient<M>,
    options: PhenylEntityClientOptions<M> = {}
  ) {
    this.dbClient = dbClient;
    // compatible-optional-function-type
    this.validatePushCommand =
      options.validatePushCommand || this.validWhenDiffsFound.bind(this);
  }

  getDbClient() {
    return this.dbClient;
  }

  /**
   *
   */
  async find<EN extends Key<M>>(
    query: WhereQuery<EN>
  ): Promise<QueryResult<M[EN]>> {
    const entities = (await this.dbClient.find(query)) as EntityWithMetaInfo<
      M[EN]
    >[];
    return Versioning.createQueryResult(entities);
  }

  /**
   *
   */
  async findOne<EN extends Key<M>>(
    query: WhereQuery<EN>
  ): Promise<SingleQueryResult<M[EN]>> {
    const entity = (await this.dbClient.findOne(query)) as EntityWithMetaInfo<
      M[EN]
    >;
    return Versioning.createSingleQueryResult(entity);
  }

  /**
   *
   */
  async get<EN extends Key<M>>(
    query: IdQuery<EN>
  ): Promise<SingleQueryResult<M[EN]>> {
    const entity = (await this.dbClient.get(query)) as EntityWithMetaInfo<
      M[EN]
    >;
    return Versioning.createSingleQueryResult(entity);
  }

  /**
   *
   */
  async getByIds<EN extends Key<M>>(
    query: IdsQuery<EN>
  ): Promise<QueryResult<M[EN]>> {
    const entities = (await this.dbClient.getByIds(
      query
    )) as EntityWithMetaInfo<M[EN]>[];
    return Versioning.createQueryResult(entities);
  }

  /**
   *
   */
  async pull<EN extends Key<M>>(
    query: PullQuery<EN>
  ): Promise<PullQueryResult<M[EN]>> {
    const { versionId, entityName, id } = query;
    const entity = (await this.dbClient.get({
      entityName,
      id,
    })) as EntityWithMetaInfo<M[EN]>;

    return Versioning.createPullQueryResult(entity, versionId);
  }

  /**
   *
   */
  async insertOne<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<M[EN]>>
  ): Promise<SingleInsertCommandResult> {
    const result = await this.insertAndGet(command);
    return { n: 1, versionId: result.versionId };
  }

  /**
   *
   */
  async insertMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<M[EN]>>
  ): Promise<MultiInsertCommandResult> {
    const result = await this.insertAndGetMulti(command);
    return { n: result.n, versionsById: result.versionsById };
  }

  /**
   *
   */
  async insertAndGet<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<M[EN]>>
  ): Promise<GetCommandResult<M[EN]>> {
    const { entityName, value } = command;
    const valueWithMeta = Versioning.attachMetaInfoToNewEntity(value);
    const entity = (await this.dbClient.insertAndGet({
      entityName,
      // @ts-ignore value has MetaInfo
      value: valueWithMeta,
    })) as EntityWithMetaInfo<M[EN]>;
    return Versioning.createGetCommandResult(entity);
  }

  /**
   *
   */
  async insertAndGetMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<M[EN]>>
  ): Promise<MultiValuesCommandResult<M[EN]>> {
    const { entityName, values } = command;
    const valuesWithMeta = values.map((value) =>
      Versioning.attachMetaInfoToNewEntity(value)
    );
    const entities = (await this.dbClient.insertAndGetMulti({
      entityName,
      // @ts-ignore valuesWithMeta is compatible with ProEntity[]
      values: valuesWithMeta,
    })) as EntityWithMetaInfo<M[EN]>[];
    return Versioning.createMultiValuesCommandResult(entities);
  }

  /**
   *
   */
  async updateById<EN extends Key<M>>(
    command: IdUpdateCommand<EN>
  ): Promise<IdUpdateCommandResult> {
    const result = await this.updateAndGet(command);
    return {
      n: 1,
      prevVersionId: result.prevVersionId,
      versionId: result.versionId,
    };
  }

  /**
   *
   */
  async updateMulti<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>
  ): Promise<MultiUpdateCommandResult> {
    // TODO #276
    const result = await this.updateAndFetch(command);
    return {
      n: result.n,
      prevVersionsById: result.prevVersionsById,
      versionsById: result.versionsById,
    };
  }

  /**
   *
   */
  async updateAndGet<EN extends Key<M>>(
    command: IdUpdateCommand<EN>
  ): Promise<GetCommandResult<M[EN]>> {
    const metaInfoAttachedCommand = Versioning.attachMetaInfoToUpdateCommand(
      command
    );
    const entity = (await this.dbClient.updateAndGet(
      metaInfoAttachedCommand
    )) as EntityWithMetaInfo<M[EN]>;
    return Versioning.createGetCommandResult(entity);
  }

  /**
   *
   */
  async updateAndFetch<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>
  ): Promise<MultiValuesCommandResult<M[EN]>> {
    const metaInfoAttachedCommand = Versioning.attachMetaInfoToUpdateCommand(
      command
    );
    const entities = (await this.dbClient.updateAndFetch(
      metaInfoAttachedCommand
    )) as EntityWithMetaInfo<M[EN]>[];
    return Versioning.createMultiValuesCommandResult(entities);
  }

  /**
   *
   */
  async push<EN extends Key<M>>(
    command: PushCommand<EN>
  ): Promise<PushCommandResult<M[EN]>> {
    const { entityName, id, versionId, operations, operationIds } = command;
    if (operationIds !== undefined) {
      try {
        assertValidOperationIds(operationIds, operations.length);
      } catch (e: any) {
        throw markWriteResult(
          createServerError(e.message, "BadRequest"),
          "notApplied"
        );
      }
    }
    // Nothing is written until the lock is acquired: any failure up to
    // there (NotFound, the lock timeout) is marked "notApplied".
    const { isSucceeded, result: entity } = await this.acquireLock(
      command
    ).catch((e) => {
      throw markWriteResult(e, "notApplied");
    });
    if (!isSucceeded || entity == null) {
      throw markWriteResult(
        new Error(
          `Operation timed out. Cannot acquire lock.\nentityName: ${entityName}\nid: ${id}`
        ),
        "notApplied"
      );
    }
    const masterOperations = Versioning.getOperationDiffsByVersion(
      entity,
      versionId
    );
    // With operationIds (ADR-0012): the operations already recorded (a
    // prefix of the command, decided on the locked snapshot) are skipped.
    let skip = 0;
    let deduplication: { applied: string[]; duplicates: string[] } | undefined;

    try {
      this.validatePushCommand(
        command,
        // @ts-ignore metainfo is stripped
        Versioning.stripMeta(entity),
        masterOperations
      );

      if (operationIds !== undefined) {
        const plan = Versioning.planDeduplicatedPush(
          entity,
          versionId,
          operations,
          operationIds
        );
        if ("refuse" in plan) {
          // Rolled back below (nothing was written): the lock is released.
          // Marked "unknown", not "notApplied": the client must not take it
          // as proof that its operations were never applied.
          throw markWriteResult(
            createServerError(
              `Cannot deduplicate the push: ${plan.refuse}.`,
              "BadRequest"
            ),
            "unknown"
          );
        }
        skip = plan.skip;
        deduplication = {
          applied: operationIds.slice(skip),
          duplicates: operationIds.slice(0, skip),
        };
      }
      const toApply = operations.slice(skip);
      const opIdOf = (i: number) => operationIds?.[skip + i];

      if (toApply.length === 1) {
        const transactionEndOperation = Versioning.createEndTransactionOperation();
        // The lock is released by the same write, but the version records
        // the pushed operation only (D36).
        const metaInfoAttachedCommand = Versioning.attachMetaInfoToUpdateCommand(
          {
            entityName,
            id,
            operation: mergeUpdateOperations(
              toApply[0],
              transactionEndOperation
            ),
          },
          toApply[0],
          opIdOf(0)
        );
        const updatedEntity = (await this.dbClient.updateAndGet(
          metaInfoAttachedCommand
        )) as EntityWithMetaInfo<M[EN]>;
        return Versioning.createPushCommandResult({
          entity,
          updatedEntity,
          versionId,
          deduplication,
        });
      }

      for (let i = 0; i < toApply.length; i++) {
        const operation = toApply[i];
        await this.dbClient.updateById(
          Versioning.attachMetaInfoToUpdateCommand(
            {
              entityName,
              id,
              operation,
            },
            operation,
            opIdOf(i)
          )
        );
      }
    } catch (e) {
      try {
        await this.rollBack(entityName, id, entity);
      } catch (rollbackError) {
        // Some operations may be written: whether the push was applied is
        // unknown (see `appliedOrUnknownError`).
        throw appliedOrUnknownError("the rollback failed", rollbackError);
      }
      // Rolled back (or nothing was written, e.g. the validation failed):
      // the push was not applied, whatever the error is.
      throw markWriteResult(e, "notApplied");
    }

    // Every operation is written from here on: a failure must not read as
    // "not applied" to the client (see `appliedOrUnknownError`).
    const transactionEndOperation = Versioning.createEndTransactionOperation();
    let updatedEntity: EntityWithMetaInfo<M[EN]>;
    try {
      updatedEntity = (await this.dbClient.updateAndGet({
        entityName,
        id,
        operation: transactionEndOperation,
      })) as EntityWithMetaInfo<M[EN]>;
    } catch (e) {
      throw appliedOrUnknownError("ending the transaction failed", e);
    }
    return Versioning.createPushCommandResult({
      entity,
      updatedEntity,
      versionId,
      deduplication,
    });
  }

  /**
   *
   */
  async delete<EN extends Key<M>>(
    command: DeleteCommand<EN>
  ): Promise<DeleteCommandResult> {
    try {
      return { n: await this.dbClient.delete(command) };
    } catch (e: any) {
      // NotFound: there was nothing to delete. Any other failure of the
      // DbClient may follow the delete (e.g. a connection lost before its
      // acknowledgement): whether it was applied is unknown (ADR-0009).
      throw markWriteResult(
        e,
        e != null && e.type === "NotFound" ? "notApplied" : "unknown"
      );
    }
  }

  /**
   *
   */
  createSessionClient<
    AM extends GeneralAuthCommandMap = GeneralAuthCommandMap
  >(): SessionClient<AM> {
    return new PhenylSessionClient(
      (this.dbClient as unknown) as DbClient<PhenylSessionEntityMap>
    );
  }
  /**
   * Validate PushCommand only when masterOperations are found.
   * masterOperations are not found when the versionId in PushCommand is over 100 commits older, as entity saves only 100 commits.
   */
  private validWhenDiffsFound<EN extends Key<M>>(
    command: PushCommand<EN>,
    entity: M[EN],
    masterOperations: Array<GeneralUpdateOperation> | null | undefined
  ) {
    if (masterOperations == null) {
      throw new Error(
        "Cannot apply push operations: Too many diffs from master (over 100)."
      );
    }
  }

  /**
   * Restores `entity` (the entity as it was locked by the push), then
   * releases the lock.
   */
  private async rollBack<EN extends Key<M>>(
    entityName: EN,
    id: string,
    entity: EntityWithMetaInfo<M[EN]>
  ): Promise<void> {
    await this.dbClient.replaceOne({ entityName, id, entity });
    await this.dbClient.updateById({
      entityName,
      id,
      operation: Versioning.createEndTransactionOperation(),
    });
  }

  /**
   * Whether the entity exists (`dbClient.get`): false only when `get`
   * throws NotFound. Any other error of `get` tells nothing, and is taken
   * as "exists" (contention: retried with backoff, as before NotFound was
   * rethrown).
   */
  private async exists<EN extends Key<M>>(
    entityName: EN,
    id: string
  ): Promise<boolean> {
    try {
      await this.dbClient.get({ entityName, id });
      return true;
    } catch (e: any) {
      return !(e != null && e.type === "NotFound");
    }
  }

  private async acquireLock<EN extends Key<M>>(command: PushCommand<EN>) {
    return await exponentialBackOff<EntityWithMetaInfo<M[EN]>>(
      async () => {
        const { entityName, id, operations, versionId } = command;
        const transactionStartOperation = Versioning.createStartTransactionOperation(
          versionId,
          operations
        );
        try {
          const lockedEntity = (await this.dbClient.updateAndGet({
            entityName,
            id,
            operation: transactionStartOperation,
            filter: { "_PhenylMeta.locked": { $exists: false } },
          })) as EntityWithMetaInfo<M[EN]>;
          return { isSucceeded: true, result: lockedEntity };
        } catch (e: any) {
          // A missing entity is not a lock held by another push: rethrown
          // at once (no backoff). Any other error is taken as contention
          // (the DbClient's error when the entity does not match the
          // filter, i.e. the lock is held) and retried.
          // Some DbClients (older @phenyl/memory-db / @phenyl/mongodb,
          // third-party ones) report a filter mismatch as NotFound too, so
          // a NotFound is rethrown only once `get` confirms that the entity
          // does not exist; if it exists, it is contention.
          if (
            e != null &&
            e.type === "NotFound" &&
            !(await this.exists(entityName, id))
          ) {
            throw e;
          }
          return { isSucceeded: false, result: null };
        }
      },
      200,
      5
    );
  }
}
