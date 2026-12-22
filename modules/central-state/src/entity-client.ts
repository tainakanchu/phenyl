import {
  DbClient,
  DeleteCommand,
  DeleteCommandResult,
  EntityClient,
  EntityMetaInfo,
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
  ReleasePushLocksCommand,
  ReleasePushLocksResult,
  SessionClient,
  SingleInsertCommand,
  SingleInsertCommandResult,
  SingleQueryResult,
  TransactionalEntityClient,
  WhereQuery,
  GeneralAuthCommandMap,
} from "@phenylene/interfaces";

import { GeneralUpdateOperation } from "sp2";
import { createServerError, markWriteResult } from "@phenylene/utils";
import {
  EntityPush,
  assertOperationIds,
  breakExpiredLock,
  messageOf,
  planPush,
  plannedUpdates,
  transactionBackOffMsec,
  wait,
} from "./push.js";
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
  /**
   * Throws to refuse a push. It may run several times for one push (when
   * others write the entity meanwhile), so it must have no side effect.
   */
  validatePushCommand?: PushValidation<M>;
  /**
   * Only for DbClients without transactions (ADR-0022): how long a push of
   * several operations may write nothing before another push takes its lock.
   * It must exceed the longest time between two of its writes: a shorter one
   * stops pushes that are only slow, half done. At least 1,000; 60,000 by
   * default.
   */
  pushLockExpiryMsec?: number;
};

/** How one attempt of a transaction ended, for the retry loop. */
type AttemptOutcome<R> =
  | { status: "committed"; result: R }
  | { status: "failed"; error: unknown; writeResult: "notApplied" | "unknown" }
  | { status: "retry"; error: unknown };

const DEFAULT_MAX_RETRY_TIME_MSEC = 10_000;
const DEFAULT_PUSH_LOCK_EXPIRY_MSEC = 60_000;
const MIN_PUSH_LOCK_EXPIRY_MSEC = 1_000;

/** Refuses an age at which a push is certainly not given up yet. */
function assertLockAge(name: string, msec: number): void {
  if (!Number.isFinite(msec) || msec < MIN_PUSH_LOCK_EXPIRY_MSEC) {
    throw new RangeError(
      `${name} must be a finite number of milliseconds, at least ${MIN_PUSH_LOCK_EXPIRY_MSEC}: ${msec}. A push that is only slow loses its lock after this time.`
    );
  }
}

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
      "releasePushLocks",
    ]);
  }

  dbClient: DbClient<M>;
  validatePushCommand: PushValidation<M>;
  private readonly pushLockExpiryMsec: number;

  constructor(
    dbClient: DbClient<M>,
    options: PhenylEntityClientOptions<M> = {}
  ) {
    this.dbClient = dbClient;
    // compatible-optional-function-type
    this.validatePushCommand =
      options.validatePushCommand || this.validWhenDiffsFound.bind(this);
    const { pushLockExpiryMsec = DEFAULT_PUSH_LOCK_EXPIRY_MSEC } = options;
    assertLockAge("pushLockExpiryMsec", pushLockExpiryMsec);
    this.pushLockExpiryMsec = pushLockExpiryMsec;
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
   * Applies the operations all together or not at all, if the DbClient has
   * transactions; for what remains without them, see ADR-0022.
   */
  async push<EN extends Key<M>>(
    command: PushCommand<EN>
  ): Promise<PushCommandResult<M[EN]>> {
    return new EntityPush<M, EN>(
      this.dbClient,
      this.validatePushCommand.bind(this),
      this.pushLockExpiryMsec,
      command
    ).run();
  }

  /**
   * Removes the push locks of the entities `entityName` that are older than
   * `olderThanMsec` (by default, `pushLockExpiryMsec`): those that crashed
   * servers of 4.x left behind. What their pushes had applied stays. Younger
   * ones are reported as `skipped`: call it again until there are none.
   *
   * Only while no server of 4.x is running: one that is only slow would go on
   * writing, and could erase what others wrote (ADR-0022).
   */
  async releasePushLocks<EN extends Key<M>>({
    entityName,
    olderThanMsec = this.pushLockExpiryMsec,
  }: ReleasePushLocksCommand<EN>): Promise<ReleasePushLocksResult> {
    assertLockAge("olderThanMsec", olderThanMsec);
    const locked = (await this.dbClient.find({
      entityName,
      where: { "_PhenylMeta.locked": { $exists: true } },
    })) as EntityWithMetaInfo<M[EN]>[];
    const result: ReleasePushLocksResult = { released: [], skipped: [] };
    for (const { id, _PhenylMeta } of locked) {
      const retryAfterMsec = await this.releasePushLock(
        { entityName, id },
        _PhenylMeta.locked!,
        olderThanMsec
      );
      if (retryAfterMsec === undefined) result.released.push(id);
      else result.skipped.push({ id, retryAfterMsec });
    }
    return result;
  }

  /** Undefined if it was removed, else when it will be old enough. */
  private async releasePushLock<EN extends Key<M>>(
    target: { entityName: EN; id: string },
    lock: NonNullable<EntityMetaInfo["locked"]>,
    olderThanMsec: number
  ): Promise<number | undefined> {
    try {
      const check = await breakExpiredLock<M, EN>(
        this.dbClient,
        target,
        lock,
        olderThanMsec
      );
      if (check.status === "expired") return undefined;
      if (check.status === "active") return olderThanMsec - check.ageMsec;
      // Of 4.x: only the server that took it tells when. Without a readable
      // time, it is of no running push.
      const { timestamp, id: lockId } = lock;
      const ageMsec = Date.now() - Date.parse(timestamp);
      if (ageMsec < olderThanMsec) return olderThanMsec - ageMsec;
      await this.dbClient.updateById({
        ...target,
        operation: Versioning.createEndTransactionOperation(),
        // The very lock that was found, not one taken since.
        filter: {
          "_PhenylMeta.locked": { $exists: true },
          "_PhenylMeta.locked.timestamp": timestamp ?? { $exists: false },
          "_PhenylMeta.locked.id": lockId ?? { $exists: false },
        },
      });
      return undefined;
    } catch (e: any) {
      if (e?.type !== "NotFound" && e?.type !== "BadRequest") throw e;
      // Released, renewed or taken again meanwhile: the next call tells.
      return olderThanMsec;
    }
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
      if (outcome.status === "unknown" || outcome.status === "unsupported") {
        return {
          status: "failed",
          error: outcome.error,
          writeResult: outcome.status === "unknown" ? "unknown" : "notApplied",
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
      // The DbClient could not start the transaction, or broke its contract after the callback had ended.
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
    const { entityName, id } = command;
    assertOperationIds(command);
    const entity = await this.getUnlocked({ entityName, id });
    const plan = planPush<M, EN>(
      this.validatePushCommand.bind(this),
      command,
      entity
    );
    const updates = plannedUpdates(command, plan);

    let updatedEntity = entity;
    for (const [i, update] of updates.entries()) {
      try {
        updatedEntity = (await this.dbClient.updateAndGet(
          update
        )) as EntityWithMetaInfo<M[EN]>;
      } catch (e) {
        // Half of the push is written: never committed, even if the
        // callback catches the error.
        if (i > 0) this.scope.fail(e);
        throw e;
      }
    }
    return Versioning.createPushCommandResult({
      entity,
      updatedEntity,
      versionId: command.versionId,
      deduplication: plan.deduplication,
      versionIds: updates.map(Versioning.newVersionIdOf),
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
