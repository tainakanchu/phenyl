import {
  DbClient,
  DeleteCommand,
  DeleteCommandResult,
  EntityClient,
  EntityTransactionOptions,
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
  TransactionalEntityClient,
  WhereQuery,
  GeneralAuthCommandMap,
} from "@phenylene/interfaces";

import { GeneralUpdateOperation, mergeUpdateOperations } from "sp2";
import {
  assertValidOperationIds,
  createServerError,
  markWriteResult,
} from "@phenylene/utils";
import {
  PhenylSessionClient,
  PhenylSessionEntityMap,
} from "./session-client.js";
import {
  ENTITY_METHODS,
  TransactionScope,
  createTransactionSessionClient,
  guardDbClient,
  recordDatabaseErrors,
  refuseInsideTransaction,
  runCallback,
  runOutsideTransaction,
  wrapMethods,
} from "./transaction-scope.js";
import { Versioning } from "./versioning.js";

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

/** The wait before the next attempt of a transaction (as the MongoDB driver). */
function transactionBackOffMsec(attempts: number): number {
  return Math.random() * Math.min(5 * Math.pow(1.5, attempts), 500);
}

function messageOf(e: unknown): string {
  return e != null && typeof (e as { message?: unknown }).message === "string"
    ? (e as { message: string }).message
    : String(e);
}

/**
 * The error of a push that failed after its operations may have been
 * written (ending the transaction failed, or the rollback failed):
 * `InternalServer`, whatever the DbClient threw, marked
 * `detail.writeResult: "unknown"` (`markWriteResult`). `@phenylene/sync-client`
 * blocks the entity's pushes on it (ADR-0009).
 */
function appliedOrUnknownError(what: string, e: unknown): Error {
  return markWriteResult(
    createServerError(
      `The push may have been applied, but ${what}: ${messageOf(e)}`,
      "InternalServer"
    ),
    "unknown"
  ) as Error;
}

/** The operations of a push to skip, and what its result says of them. */
type PushPlan = {
  skip: number;
  deduplication?: { applied: string[]; duplicates: string[] };
};

/** Refuses a push with malformed `operationIds` (ADR-0012). */
function assertOperationIds<EN extends string>({
  operationIds,
  operations,
}: PushCommand<EN>): void {
  if (operationIds === undefined) return;
  try {
    assertValidOperationIds(operationIds, operations.length);
  } catch (e: any) {
    throw markWriteResult(
      createServerError(e.message, "BadRequest"),
      "notApplied"
    );
  }
}

/**
 * Validates the push against `entity` (with its meta info), and tells how
 * many of its operations to skip. With operationIds (ADR-0012): those
 * already recorded, a prefix of the command.
 */
function planPush<M extends GeneralEntityMap, EN extends Key<M>>(
  client: PhenylEntityClient<M>,
  command: PushCommand<EN>,
  entity: EntityWithMetaInfo<M[EN]>
): PushPlan {
  const { versionId, operations, operationIds } = command;
  client.validatePushCommand(
    command,
    Versioning.stripMeta(entity),
    Versioning.getOperationDiffsByVersion(entity, versionId)
  );
  if (operationIds === undefined) return { skip: 0 };

  const plan = Versioning.planDeduplicatedPush(
    entity,
    versionId,
    operations,
    operationIds
  );
  if ("refuse" in plan) {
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
  return {
    skip: plan.skip,
    deduplication: {
      applied: operationIds.slice(plan.skip),
      duplicates: operationIds.slice(0, plan.skip),
    },
  };
}

/** How one attempt of a transaction ended, for the retry loop. */
type AttemptOutcome<R> =
  | { status: "committed"; result: R }
  | { status: "failed"; error: unknown; writeResult: "notApplied" | "unknown" }
  | { status: "retry"; error: unknown };

const DEFAULT_MAX_RETRY_TIME_MSEC = 10_000;

/**
 * EntityClient used in PhenylRestApi.
 * Support versioning and push/pull synchronization.
 * Pass dbClient: DbClient which accesses to data.
 * Optionally set merge strategy by options.validatePushCommand.
 */
export class PhenylEntityClient<
  M extends GeneralEntityMap,
> implements TransactionalEntityClient<M> {
  static {
    refuseInsideTransaction(this.prototype, [
      ...Object.keys(ENTITY_METHODS),
      "transaction",
    ]);
  }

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
    const metaInfoAttachedCommand =
      Versioning.attachMetaInfoToUpdateCommand(command);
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
    const metaInfoAttachedCommand =
      Versioning.attachMetaInfoToUpdateCommand(command);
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
    assertOperationIds(command);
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
    let skip = 0;
    let deduplication: PushPlan["deduplication"];

    try {
      // A refusal is rolled back below (nothing was written): the lock is
      // released.
      ({ skip, deduplication } = planPush<M, EN>(this, command, entity));
      const toApply = operations.slice(skip);
      const opIdOf = (i: number) => operationIds?.[skip + i];

      if (toApply.length === 1) {
        const transactionEndOperation =
          Versioning.createEndTransactionOperation();
        // The lock is released by the same write, but the version records
        // the pushed operation only (D36).
        const metaInfoAttachedCommand =
          Versioning.attachMetaInfoToUpdateCommand(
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
    AM extends GeneralAuthCommandMap = GeneralAuthCommandMap,
  >(): SessionClient<AM> {
    return new PhenylSessionClient(
      this.dbClient as unknown as DbClient<PhenylSessionEntityMap>
    );
  }

  /**
   * Runs `fn`, whose reads and writes through `tx` are applied all together
   * when it resolves, or not at all when it rejects (ADR-0021).
   *
   * - `fn` runs again on a write conflict (up to `maxRetryTimeMsec`): it must
   *   have no side effect other than through `tx`.
   * - Await each call of `tx` before the next one, and do not use this
   *   client inside `fn`: both are refused.
   * - The error is marked (`detail.writeResult`) "notApplied", or "unknown"
   *   when the result of the commit is unknown.
   *
   * Rejects without calling `fn` when the DbClient has no transactions (for
   * MongoDB: when the server is not a replica set).
   */
  async transaction<R>(
    fn: (tx: EntityClient<M>) => Promise<R>,
    options: EntityTransactionOptions = {}
  ): Promise<R> {
    const { maxRetryTimeMsec = DEFAULT_MAX_RETRY_TIME_MSEC } = options;
    if (!Number.isFinite(maxRetryTimeMsec) || maxRetryTimeMsec < 0) {
      throw new RangeError(
        `maxRetryTimeMsec must be a non-negative finite number: ${maxRetryTimeMsec}`
      );
    }
    const startedAt = Date.now();
    for (let attempts = 1; ; attempts++) {
      const outcome = await this.attemptTransaction(fn);
      if (outcome.status === "committed") return outcome.result;
      if (outcome.status === "failed") {
        throw markWriteResult(outcome.error, outcome.writeResult);
      }
      const backOffMsec = transactionBackOffMsec(attempts);
      const elapsedMsec = Date.now() - startedAt;
      if (elapsedMsec + backOffMsec >= maxRetryTimeMsec) {
        const error = createServerError(
          `The transaction was not applied. Gave up after ${attempts} attempt(s) in ${elapsedMsec} ms: ${messageOf(outcome.error)}`,
          "InternalServer"
        );
        (error as { cause?: unknown }).cause = outcome.error;
        throw markWriteResult(error, "notApplied");
      }
      await wait(backOffMsec);
    }
  }

  /**
   * Runs `fn`, and everything it starts, outside of any running transaction:
   * this client is not refused there, and what it does belongs to no
   * transaction and is not undone. Returns what `fn` returns.
   *
   * For shared code that a transaction's callback may be the first to start
   * (the loop of a queue, a cached initialization), and for a write that must
   * stay when the transaction is undone. On MongoDB, do not await in the
   * callback a write of an entity that the transaction has written: each
   * would wait for the other.
   */
  outsideTransaction<R>(fn: () => R): R {
    return runOutsideTransaction(fn);
  }

  private async attemptTransaction<R>(
    fn: (tx: EntityClient<M>) => Promise<R>
  ): Promise<AttemptOutcome<R>> {
    const { dbClient } = this;
    if (typeof dbClient.attemptTransaction !== "function") {
      return {
        status: "failed",
        error: createServerError(
          "The DbClient of this entity client does not support transactions (it has no `attemptTransaction`). Nothing was executed.",
          "InternalServer"
        ),
        writeResult: "notApplied",
      };
    }
    const scope = new TransactionScope();
    let thrown: { error: unknown } | undefined;
    let committing = false;
    try {
      const outcome = await dbClient.attemptTransaction(async (txDbClient) => {
        const tx = new TransactionEntityClient<M>(
          recordDatabaseErrors(txDbClient, scope),
          { validatePushCommand: this.validatePushCommand.bind(this) },
          scope
        );
        let result: R | undefined;
        try {
          result = await runCallback(scope, dbClient, async () =>
            fn(tx.guarded())
          );
        } catch (error) {
          thrown = { error };
        }
        await scope.close(thrown === undefined);
        // The database's own error first, even if the callback swallowed or
        // wrapped it: the DbClient reads from it whether to retry.
        if (scope.failure !== undefined) throw scope.failure.error;
        if (thrown !== undefined) throw thrown.error;
        committing = true;
        return result as R;
      });
      if (outcome.status === "committed") return outcome;
      if (outcome.status === "unknown") {
        return {
          status: "failed",
          error: outcome.error,
          writeResult: "unknown",
        };
      }
      if (outcome.retryable || scope.lockHeld) {
        return { status: "retry", error: outcome.error };
      }
      return {
        status: "failed",
        error: thrown === undefined ? outcome.error : thrown.error,
        writeResult: "notApplied",
      };
    } catch (error) {
      // The DbClient could not start the transaction (e.g. a standalone
      // MongoDB), or broke its contract after the callback had ended.
      return {
        status: "failed",
        error,
        writeResult: committing ? "unknown" : "notApplied",
      };
    }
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
        const transactionStartOperation =
          Versioning.createStartTransactionOperation(versionId, operations);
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
          // Some DbClients (older @phenylene/memory-db / @phenylene/mongodb,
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

/**
 * The entity client bound to one attempt of a transaction (ADR-0021): `tx` is
 * its `guarded()`. In this file since it extends PhenylEntityClient, which
 * creates it.
 *
 * It takes no push lock: the transaction isolates its writes. An entity
 * locked by an ordinary push is neither read nor written: that push may be
 * half done, and would undo the write if it had to roll back. The whole
 * transaction is retried instead (its snapshot would never see the lock
 * released).
 */
class TransactionEntityClient<
  M extends GeneralEntityMap,
> extends PhenylEntityClient<M> {
  private readonly scope: TransactionScope;

  constructor(
    dbClient: DbClient<M>,
    options: PhenylEntityClientOptions<M>,
    scope: TransactionScope
  ) {
    super(dbClient, options);
    this.scope = scope;
  }

  /** This client for the callback: one call at a time, until the end. */
  guarded(): EntityClient<M> {
    const { scope, dbClient } = this;
    return Object.assign(
      wrapMethods<EntityClient<M>>(this, ENTITY_METHODS, (name, call) =>
        scope.operation(name, call)
      ),
      {
        getDbClient: () => guardDbClient(dbClient, scope),
        createSessionClient: <AM extends GeneralAuthCommandMap>() =>
          createTransactionSessionClient<AM>(
            dbClient as unknown as DbClient<PhenylSessionEntityMap>,
            scope
          ),
        // Not in the type of `tx`; for callers without types.
        transaction: () => scope.refuseMisuse("transactions cannot be nested."),
      }
    );
  }

  async find<EN extends Key<M>>(
    query: WhereQuery<EN>
  ): Promise<QueryResult<M[EN]>> {
    const entities = (await this.dbClient.find(query)) as EntityWithMetaInfo<
      M[EN]
    >[];
    this.refuseLocked(query.entityName, entities);
    return Versioning.createQueryResult(entities);
  }

  async findOne<EN extends Key<M>>(
    query: WhereQuery<EN>
  ): Promise<SingleQueryResult<M[EN]>> {
    const entity = (await this.dbClient.findOne(query)) as EntityWithMetaInfo<
      M[EN]
    >;
    this.refuseLocked(query.entityName, [entity]);
    return Versioning.createSingleQueryResult(entity);
  }

  async get<EN extends Key<M>>(
    query: IdQuery<EN>
  ): Promise<SingleQueryResult<M[EN]>> {
    return Versioning.createSingleQueryResult(await this.getUnlocked(query));
  }

  async getByIds<EN extends Key<M>>(
    query: IdsQuery<EN>
  ): Promise<QueryResult<M[EN]>> {
    const entities = (await this.dbClient.getByIds(
      query
    )) as EntityWithMetaInfo<M[EN]>[];
    this.refuseLocked(query.entityName, entities);
    return Versioning.createQueryResult(entities);
  }

  async pull<EN extends Key<M>>(
    query: PullQuery<EN>
  ): Promise<PullQueryResult<M[EN]>> {
    const { entityName, id, versionId } = query;
    const entity = await this.getUnlocked({ entityName, id });
    return Versioning.createPullQueryResult(entity, versionId);
  }

  async updateAndGet<EN extends Key<M>>(
    command: IdUpdateCommand<EN>
  ): Promise<GetCommandResult<M[EN]>> {
    const entity = (await this.dbClient.updateAndGet(
      Versioning.attachMetaInfoToUpdateCommand(command)
    )) as EntityWithMetaInfo<M[EN]>;
    this.refuseLocked(command.entityName, [entity]);
    return Versioning.createGetCommandResult(entity);
  }

  async updateAndFetch<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>
  ): Promise<MultiValuesCommandResult<M[EN]>> {
    const entities = (await this.dbClient.updateAndFetch(
      Versioning.attachMetaInfoToUpdateCommand(command)
    )) as EntityWithMetaInfo<M[EN]>[];
    this.refuseLocked(command.entityName, entities);
    return Versioning.createMultiValuesCommandResult(entities);
  }

  async push<EN extends Key<M>>(
    command: PushCommand<EN>
  ): Promise<PushCommandResult<M[EN]>> {
    const { entityName, id, versionId, operations, operationIds } = command;
    assertOperationIds(command);
    const entity = await this.getUnlocked({ entityName, id });
    const { skip, deduplication } = planPush<M, EN>(this, command, entity);

    let updatedEntity = entity;
    for (let i = skip; i < operations.length; i++) {
      const operation = operations[i];
      try {
        updatedEntity = (await this.dbClient.updateAndGet(
          Versioning.attachMetaInfoToUpdateCommand(
            { entityName, id, operation },
            operation,
            operationIds?.[i]
          )
        )) as EntityWithMetaInfo<M[EN]>;
      } catch (e) {
        // Half of the push is written: never committed, even if the
        // callback catches the error.
        if (i > skip) this.scope.fail(e);
        throw e;
      }
    }
    return Versioning.createPushCommandResult({
      entity,
      updatedEntity,
      versionId,
      deduplication,
    });
  }

  /** Does not mark its errors: the transaction does, once it has ended. */
  async delete<EN extends Key<M>>(
    command: DeleteCommand<EN>
  ): Promise<DeleteCommandResult> {
    const { entityName } = command;
    if ("id" in command) {
      if (command.id == null) return { n: 0 };
      try {
        await this.getUnlocked({ entityName, id: command.id });
      } catch (e: any) {
        if (e?.type === "NotFound") return { n: 0 };
        throw e;
      }
    } else if (command.where != null) {
      const isLocked = { "_PhenylMeta.locked": { $exists: true } };
      const where = { $and: [command.where, isLocked] };
      this.refuseLocked(
        entityName,
        (await this.dbClient.find({
          entityName,
          where,
          limit: 1,
        })) as EntityWithMetaInfo<M[EN]>[]
      );
    }
    return { n: await this.dbClient.delete(command) };
  }

  private async getUnlocked<EN extends Key<M>>(
    query: IdQuery<EN>
  ): Promise<EntityWithMetaInfo<M[EN]>> {
    const entity = (await this.dbClient.get(query)) as EntityWithMetaInfo<
      M[EN]
    >;
    this.refuseLocked(query.entityName, [entity]);
    return entity;
  }

  private refuseLocked<EN extends Key<M>>(
    entityName: EN,
    entities: EntityWithMetaInfo<M[EN]>[]
  ): void {
    const locked = entities.find((e) => e._PhenylMeta?.locked !== undefined);
    if (locked !== undefined) this.scope.failLocked(entityName, locked.id);
  }
}
