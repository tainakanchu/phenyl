/**
 * The write of an ordinary push (ADR-0022): an entity is never left half
 * pushed where the database can prevent it, and never locked for good.
 *
 * - One operation: one update, on the condition that the entity still has the
 *   version that the push was planned on.
 * - Several operations: one transaction of the database.
 * - Several operations on a DbClient without transactions (the degraded
 *   mode): one update each, under a lock whose id every write compares.
 */
import {
  DbClient,
  EntityMetaInfo,
  EntityVersion,
  EntityWithMetaInfo,
  GeneralEntityMap,
  IdUpdateCommand,
  Key,
  PushCommand,
  PushCommandResult,
  PushValidation,
} from "@phenylene/interfaces";
import {
  GeneralUpdateOperation,
  SimpleFindOperation,
  convertToDotNotationString,
  normalizeUpdateOperation,
  parseDocumentPath,
} from "sp2";
import {
  assertValidOperationIds,
  createServerError,
  markWriteResult,
  timeStampWithRandomString,
  writeResultOf,
} from "@phenylene/utils";
import { Versioning } from "./versioning.js";

/** How often a push finds the entity locked before it gives up. */
const LOCK_TRIAL_LIMIT = 5;
const LOCK_BACK_OFF_MSEC = 200;
/** How long a push is tried again because others write the entity. */
const CONTENTION_LIMIT_MSEC = 3_500;
/**
 * How often a write is refused although the entity is as the push has read it.
 * Not at once an error of the operation: a DbClient refuses that and a filter
 * that does not match alike, and the entity may have changed back.
 */
const REFUSAL_LIMIT = 3;
const UNDO_TRIAL_LIMIT = 5;

const LOCK = "_PhenylMeta.locked";
const LOCK_ID = `${LOCK}.id`;
const LOCK_RENEWED_AT = `${LOCK}.renewedAt`;
const LOCK_CHECKED_AT = `${LOCK}.checkedAt`;

export async function wait(msec: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, msec);
  });
}

/** The wait before the next attempt of a transaction (as the MongoDB driver). */
export function transactionBackOffMsec(attempts: number): number {
  return Math.random() * Math.min(5 * Math.pow(1.5, attempts), 500);
}

export function messageOf(e: unknown): string {
  return e != null && typeof (e as { message?: unknown }).message === "string"
    ? (e as { message: string }).message
    : String(e);
}

/** The operations of a push to skip, and what its result says of them. */
export type PushPlan = {
  skip: number;
  deduplication?: { applied: string[]; duplicates: string[] };
};

/** Refuses a push with malformed `operationIds` (ADR-0012). */
export function assertOperationIds<EN extends string>({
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
export function planPush<M extends GeneralEntityMap, EN extends Key<M>>(
  validatePushCommand: PushValidation<M>,
  command: PushCommand<EN>,
  entity: EntityWithMetaInfo<M[EN]>
): PushPlan {
  const { versionId, operations, operationIds } = command;
  validatePushCommand(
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

/** The updates that `plan` leaves to apply: one version per operation. */
export function plannedUpdates<EN extends string>(
  { entityName, id, operations, operationIds }: PushCommand<EN>,
  { skip }: PushPlan
): IdUpdateCommand<EN>[] {
  return operations
    .slice(skip)
    .map((operation, i) =>
      Versioning.attachMetaInfoToUpdateCommand(
        { entityName, id, operation },
        operation,
        operationIds?.[skip + i]
      )
    );
}

/** The outcome of one attempt of a push, for the retry loop. */
type PushAttempt<R> =
  | { status: "done"; result: R }
  | { status: "failed"; error: unknown; writeResult: "notApplied" | "unknown" }
  /** Another push holds the lock. */
  | { status: "locked" }
  /** Others changed the entity: to be planned again, on what is stored. */
  | { status: "changed"; error?: unknown }
  /** The database refused the write, though nothing seems to have changed. */
  | { status: "refused"; error: unknown };

const failed = (
  error: unknown,
  writeResult: "notApplied" | "unknown"
): PushAttempt<never> => ({ status: "failed", error, writeResult });

/** Refused by the DbClient before any write (NotFound / BadRequest of Phenyl). */
function isRefusal(e: unknown): boolean {
  const type = (e as { type?: unknown } | null | undefined)?.type;
  return type === "NotFound" || type === "BadRequest";
}

/** `error` as `InternalServer`, whatever the DbClient threw. */
function interrupted(error: unknown): Error {
  const wrapped = createServerError(
    `The push may have been applied, in whole or in part: ${messageOf(error)}`,
    "InternalServer"
  );
  (wrapped as { cause?: unknown }).cause = error;
  return wrapped;
}

function versionsOf(entity: EntityWithMetaInfo<any>): EntityVersion[] {
  return (entity._PhenylMeta as EntityMetaInfo | undefined)?.versions ?? [];
}

function lockOf(entity: EntityWithMetaInfo<any>): EntityMetaInfo["locked"] {
  return (entity._PhenylMeta as EntityMetaInfo | undefined)?.locked;
}

function hasVersion(entity: EntityWithMetaInfo<any>, id: string): boolean {
  return versionsOf(entity).some((version) => version.id === id);
}

function headOf(entity: EntityWithMetaInfo<any>): string | undefined {
  return versionsOf(entity).at(-1)?.id;
}

/** Whether the version `id` comes directly after `previousId`. */
function follows(
  entity: EntityWithMetaInfo<any>,
  previousId: string,
  id: string
): boolean {
  const versions = versionsOf(entity);
  const index = versions.findIndex((version) => version.id === id);
  return versions[index - 1]?.id === previousId;
}

/** Matches while the latest version is that of `entity`. */
function sameVersion(entity: EntityWithMetaInfo<any>): SimpleFindOperation {
  const versions = versionsOf(entity);
  const n = versions.length;
  // Dots, not brackets: MongoDB gets the filter as it is. At the limit of 100
  // versions each write shifts them, so the first condition no longer holds.
  return {
    ...(n > 0 && {
      [`_PhenylMeta.versions.${n - 1}.id`]: versions[n - 1].id,
    }),
    [`_PhenylMeta.versions.${n}`]: { $exists: false },
  };
}

/** Matches while the top-level `fields` have the values of `entity`. */
function sameFields(
  entity: Record<string, any>,
  fields: Set<string>
): SimpleFindOperation {
  return Object.fromEntries(
    [...fields].map((field) => [
      field,
      field in entity ? { $eq: entity[field] } : { $exists: false },
    ])
  );
}

/**
 * The top-level fields that `operations` write, or undefined when they cannot
 * be told or restored.
 */
function writtenFields(
  operations: GeneralUpdateOperation[]
): Set<string> | undefined {
  const fields = new Set<string>();
  for (const operation of operations) {
    const operators = normalizeUpdateOperation(operation) as Record<
      string,
      Record<string, unknown>
    >;
    for (const [operator, operand] of Object.entries(operators)) {
      for (const [docPath, value] of Object.entries(operand ?? {})) {
        const path = parseDocumentPath(docPath);
        const field = String(path[0]);
        // An escaped path is another one for MongoDB (D48).
        if (convertToDotNotationString(docPath).split(".")[0] !== field) {
          return undefined;
        }
        fields.add(field);
        // The new name of a renamed top-level field.
        if (operator === "$rename" && path.length === 1) {
          fields.add(String(value));
        }
      }
    }
  }
  const special = ["", "undefined", "id", "_id", "_PhenylMeta"];
  return special.some((field) => fields.has(field)) ? undefined : fields;
}

/** `operation` with the operands `more` (of other paths) added. */
function withOperands(
  operation: GeneralUpdateOperation,
  more: Record<string, Record<string, unknown>>
): GeneralUpdateOperation {
  const result = { ...operation } as Record<string, object>;
  for (const [operator, operand] of Object.entries(more)) {
    result[operator] = { ...result[operator], ...operand };
  }
  return result as GeneralUpdateOperation;
}

const RELEASE = { $unset: { [LOCK]: "" } };

/** One ordinary push of one entity. */
export class EntityPush<M extends GeneralEntityMap, EN extends Key<M>> {
  constructor(
    private readonly dbClient: DbClient<M>,
    private readonly validatePushCommand: PushValidation<M>,
    private readonly lockExpiryMsec: number,
    private readonly command: PushCommand<EN>
  ) {}

  /** Every error is marked (`detail.writeResult`, ADR-0009). */
  async run(): Promise<PushCommandResult<M[EN]>> {
    assertOperationIds(this.command);
    const startedAt = Date.now();
    let waitedMsec = 0;
    let locks = 0;
    let refusals = 0;
    for (let attempts = 1; ; attempts++) {
      const outcome = await this.attempt();
      if (outcome.status === "done") return outcome.result;
      if (outcome.status === "failed") {
        throw markWriteResult(outcome.error, outcome.writeResult);
      }
      let backOffMsec = transactionBackOffMsec(attempts);
      if (outcome.status === "locked") {
        if (++locks === LOCK_TRIAL_LIMIT) throw this.timedOut();
        backOffMsec =
          LOCK_BACK_OFF_MSEC * (Math.pow(2, locks - 1) + Math.random());
      } else {
        if (outcome.status === "refused" && ++refusals === REFUSAL_LIMIT) {
          throw markWriteResult(outcome.error, "notApplied");
        }
        const elapsedMsec = Math.max(Date.now() - startedAt, waitedMsec);
        if (elapsedMsec + backOffMsec >= CONTENTION_LIMIT_MSEC) {
          throw this.timedOut(outcome.error);
        }
      }
      waitedMsec += backOffMsec;
      await wait(backOffMsec);
    }
  }

  private timedOut(cause?: unknown): Error {
    const { entityName, id } = this.command;
    // Not always others: a transaction may also take too long.
    const reason = cause === undefined ? "" : `\nreason: ${messageOf(cause)}`;
    const error = new Error(
      `Operation timed out. Cannot acquire lock.\nentityName: ${entityName}\nid: ${id}${reason}`
    );
    if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
    return markWriteResult(error, "notApplied");
  }

  private async attempt(): Promise<PushAttempt<PushCommandResult<M[EN]>>> {
    const { command } = this;
    let entity: EntityWithMetaInfo<M[EN]>;
    let plan: PushPlan;
    let updates: IdUpdateCommand<EN>[];
    try {
      entity = await this.read();
    } catch (error) {
      return (error as { type?: unknown } | null)?.type === "NotFound"
        ? this.confirmMissing()
        : failed(error, "notApplied");
    }
    try {
      const lock = lockOf(entity);
      if (lock !== undefined) {
        return (await this.breakExpired(lock))
          ? { status: "changed" }
          : { status: "locked" };
      }
      plan = planPush<M, EN>(this.validatePushCommand, command, entity);
      updates = plannedUpdates(command, plan);
      if (updates.length === 0) {
        return this.done(entity, entity, plan, []);
      }
    } catch (error) {
      return failed(error, "notApplied");
    }

    const versionIds = updates.map(Versioning.newVersionIdOf);
    const finish = (
      updated: EntityWithMetaInfo<M[EN]>,
      isInterrupted = false
    ) => this.done(entity, updated, plan, versionIds, isInterrupted);

    if (updates.length === 1) {
      return this.updateOnce(entity, updates[0], versionIds[0], finish);
    }
    return (
      (await this.updateInTransaction(entity, updates, versionIds, finish)) ??
      this.updateUnderLock(
        entity,
        updates,
        versionIds,
        command.operations.slice(plan.skip),
        finish
      )
    );
  }

  private done(
    entity: EntityWithMetaInfo<M[EN]>,
    updatedEntity: EntityWithMetaInfo<M[EN]>,
    { deduplication }: PushPlan,
    versionIds: string[],
    isInterrupted = false
  ): PushAttempt<PushCommandResult<M[EN]>> {
    return {
      status: "done",
      result: Versioning.createPushCommandResult({
        entity,
        updatedEntity,
        versionId: this.command.versionId,
        deduplication,
        versionIds,
        isInterrupted,
      }),
    };
  }

  private async read(): Promise<EntityWithMetaInfo<M[EN]>> {
    const { entityName, id } = this.command;
    return (await this.dbClient.get({ entityName, id })) as EntityWithMetaInfo<
      M[EN]
    >;
  }

  private async write(
    operation: GeneralUpdateOperation,
    filter: SimpleFindOperation
  ): Promise<EntityWithMetaInfo<M[EN]>> {
    const { entityName, id } = this.command;
    return (await this.dbClient.updateAndGet({
      entityName,
      id,
      operation,
      filter,
    })) as EntityWithMetaInfo<M[EN]>;
  }

  /**
   * Asks again with an update, which no database answers from a replica that
   * is behind. It writes nothing: no lock has this id.
   */
  private async confirmMissing(): Promise<PushAttempt<never>> {
    try {
      await this.write(RELEASE, { [LOCK_ID]: timeStampWithRandomString() });
    } catch (error) {
      if ((error as { type?: unknown } | null)?.type === "NotFound") {
        return failed(error, "notApplied");
      }
    }
    return { status: "changed" };
  }

  /**
   * After an error of the write of the version `versionId`, of a push planned
   * on `entity`: what is stored tells whether it was applied. Nothing is
   * rolled back: others may have written since.
   */
  private async settle<R>(
    entity: EntityWithMetaInfo<M[EN]>,
    versionId: string,
    error: unknown,
    finish: (stored: EntityWithMetaInfo<M[EN]>) => PushAttempt<R>
  ): Promise<PushAttempt<R>> {
    const refused = isRefusal(error);
    const notApplied = refused || writeResultOf(error) === "notApplied";
    let stored: EntityWithMetaInfo<M[EN]>;
    try {
      stored = await this.read();
    } catch (readError) {
      if (!notApplied) return failed(interrupted(error), "unknown");
      return failed(isRefusal(readError) ? readError : error, "notApplied");
    }
    if (hasVersion(stored, versionId)) return finish(stored);
    // Nor is it if the write is still under way: it may yet be applied.
    if (!notApplied) return failed(interrupted(error), "unknown");
    if (!refused) return failed(error, "notApplied");
    const unchanged =
      lockOf(stored) === undefined && headOf(stored) === headOf(entity);
    return { status: unchanged ? "refused" : "changed", error };
  }

  private async updateOnce<R>(
    entity: EntityWithMetaInfo<M[EN]>,
    { operation }: IdUpdateCommand<EN>,
    versionId: string,
    finish: (updated: EntityWithMetaInfo<M[EN]>) => PushAttempt<R>
  ): Promise<PushAttempt<R>> {
    let updated: EntityWithMetaInfo<M[EN]>;
    try {
      updated = await this.write(operation, unchangedFilter(entity));
    } catch (error) {
      return this.settle(entity, versionId, error, finish);
    }
    return finish(updated);
  }

  /** Undefined, with nothing written, when there are no transactions. */
  private async updateInTransaction<R>(
    entity: EntityWithMetaInfo<M[EN]>,
    updates: IdUpdateCommand<EN>[],
    versionIds: string[],
    finish: (updated: EntityWithMetaInfo<M[EN]>) => PushAttempt<R>
  ): Promise<PushAttempt<R> | undefined> {
    const { dbClient } = this;
    if (typeof dbClient.attemptTransaction !== "function") return undefined;
    const settle = (error: unknown) =>
      this.settle(entity, versionIds[versionIds.length - 1], error, finish);
    let committing = false;
    let outcome;
    try {
      outcome = await dbClient.attemptTransaction(async (tx) => {
        const [first, ...rest] = updates;
        const last = rest.pop()!;
        await tx.updateById({ ...first, filter: unchangedFilter(entity) });
        for (const update of rest) await tx.updateById(update);
        const updated = await tx.updateAndGet(last);
        committing = true;
        return updated as EntityWithMetaInfo<M[EN]>;
      });
    } catch (error) {
      // It could not start, or broke its contract after the writes.
      return committing
        ? settle(interrupted(error))
        : failed(error, "notApplied");
    }
    switch (outcome.status) {
      case "committed":
        return finish(outcome.result);
      case "unsupported":
        return undefined;
      case "unknown":
        return settle(interrupted(outcome.error));
      default:
        if (outcome.retryable) {
          return { status: "changed", error: outcome.error };
        }
        return isRefusal(outcome.error)
          ? settle(outcome.error)
          : failed(outcome.error, "notApplied");
    }
  }

  /**
   * Without transactions: one write per operation. The first one takes the
   * lock, the last one releases it, and each compares its id, so that a push
   * whose lock was taken from it stops.
   *
   * If an operation fails, those before it are undone, but only as long as
   * nobody else wrote the fields that they wrote: such a write would be undone
   * too. Otherwise they stay, as after a crash, and the result is unknown.
   */
  private async updateUnderLock<R>(
    entity: EntityWithMetaInfo<M[EN]>,
    updates: IdUpdateCommand<EN>[],
    versionIds: string[],
    operations: GeneralUpdateOperation[],
    finish: (
      updated: EntityWithMetaInfo<M[EN]>,
      isInterrupted: boolean
    ) => PushAttempt<R>
  ): Promise<PushAttempt<R>> {
    const lockId = versionIds[0];
    const mine = { [LOCK_ID]: lockId };
    const lock = Versioning.createStartTransactionOperation(
      this.command.versionId,
      this.command.operations,
      lockId
    );
    const fields = writtenFields(operations);
    /** The entity after the last write of this push. */
    let current = entity;
    /** Whether only this push has written `fields` since `entity`. */
    let undoable = fields !== undefined;
    /** Whether others wrote a version between those of this push. */
    let isInterrupted = false;

    for (let i = 0; i < updates.length; i++) {
      const isFirst = i === 0;
      const isLast = i === updates.length - 1;
      const operation = withOperands(updates[i].operation, {
        ...(isFirst ? lock : isLast ? RELEASE : {}),
        ...(isLast ? {} : { $currentDate: { [LOCK_RENEWED_AT]: true } }),
      });
      const filter = isFirst ? unchangedFilter(entity) : mine;
      const write = (alsoSameFields: boolean) =>
        this.write(
          operation,
          alsoSameFields
            ? { ...filter, ...sameFields(current, fields!) }
            : filter
        );
      try {
        try {
          current = await write(undoable);
        } catch (error) {
          if (!undoable || !isRefusal(error)) throw error;
          // The fields may be what does not match: then the push goes on, but
          // can no longer be undone.
          current = await write(false);
          undoable = false;
        }
      } catch (error) {
        if (isFirst) {
          const settled = await this.settle<EntityWithMetaInfo<M[EN]>>(
            entity,
            versionIds[i],
            error,
            (stored) => ({ status: "done", result: stored })
          );
          if (settled.status !== "done") return settled;
          current = settled.result;
        } else {
          let stored: EntityWithMetaInfo<M[EN]>;
          try {
            stored = await this.read();
          } catch {
            // The lock expires.
            return failed(interrupted(error), "unknown");
          }
          if (!hasVersion(stored, versionIds[i])) {
            const undone =
              undoable &&
              (await this.undo(entity, current, fields!, versionIds, mine));
            if (undone) return failed(error, "notApplied");
            await this.release(mine).catch(() => {});
            return failed(interrupted(error), "unknown");
          }
          current = stored;
        }
        // Applied, only its answer was lost. What others wrote before
        // `current` was read cannot be told apart.
        undoable = false;
      }
      isInterrupted ||=
        !isFirst && !follows(current, versionIds[i - 1], versionIds[i]);
    }
    return finish(current, isInterrupted);
  }

  /**
   * Restores the `fields` that the push wrote to those of `entity`, removes
   * its versions and its lock, in one write; false if others wrote the fields
   * since `current`, or if it is not known.
   */
  private async undo(
    entity: EntityWithMetaInfo<M[EN]>,
    current: EntityWithMetaInfo<M[EN]>,
    fields: Set<string>,
    versionIds: string[],
    mine: SimpleFindOperation
  ): Promise<boolean> {
    const before = entity as unknown as Record<string, unknown>;
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, string> = {};
    for (const field of fields) {
      if (field in before) $set[field] = before[field];
      else $unset[field] = "";
    }
    for (let trial = 1; trial <= UNDO_TRIAL_LIMIT; trial++) {
      let stored: EntityWithMetaInfo<M[EN]>;
      try {
        stored = await this.read();
      } catch {
        return false;
      }
      const versions = versionsWithout(versionIds, entity, stored, fields);
      if (versions === undefined) return false;
      const operation =
        versions.length === 0
          ? { $set, $unset: { ...$unset, _PhenylMeta: "" } }
          : {
              $set: { ...$set, "_PhenylMeta.versions": versions },
              $unset: { ...$unset, [LOCK]: "" },
            };
      if (Object.keys(operation.$set).length === 0) {
        delete (operation as { $set?: unknown }).$set;
      }
      try {
        await this.write(operation, {
          ...mine,
          ...sameVersion(stored),
          ...sameFields(current, fields),
        });
        return true;
      } catch {
        // Applied, only its answer was lost?
        const after = await this.read().catch(() => undefined);
        if (after === undefined) return false;
        const last = versions.at(-1)?.id;
        if (
          !versionIds.some((id) => hasVersion(after, id)) &&
          (last === undefined || hasVersion(after, last))
        ) {
          return true;
        }
        // Another version since `stored`: tried again. Else the fields differ.
        if (headOf(after) === headOf(stored)) return false;
      }
    }
    return false;
  }

  private async release(filter: SimpleFindOperation): Promise<void> {
    const { entityName, id } = this.command;
    await this.dbClient.updateById({
      entityName,
      id,
      operation: RELEASE,
      filter,
    });
  }

  private async breakExpired(
    lock: NonNullable<EntityMetaInfo["locked"]>
  ): Promise<boolean> {
    const { entityName, id } = this.command;
    try {
      const { status } = await breakExpiredLock(
        this.dbClient,
        { entityName, id },
        lock,
        this.lockExpiryMsec
      );
      return status === "expired";
    } catch {
      return false;
    }
  }
}

export type LockCheck =
  | { status: "expired" }
  | { status: "active"; ageMsec: number }
  | { status: "unknown" };

/**
 * Removes the `lock` of an entity if its push has written nothing for too
 * long. A lock without an id (of a 4.x server) is left: its push would not
 * notice, and its age is `unknown`.
 *
 * Both times are of the clock of the database, not of the servers. If the push
 * is only slow, it stops at its next write, having erased nothing.
 */
export async function breakExpiredLock<
  M extends GeneralEntityMap,
  EN extends Key<M>,
>(
  dbClient: DbClient<M>,
  target: { entityName: EN; id: string },
  lock: NonNullable<EntityMetaInfo["locked"]>,
  expiryMsec: number
): Promise<LockCheck> {
  if (typeof lock.id !== "string") return { status: "unknown" };
  const mine = { [LOCK_ID]: lock.id };
  const checked = lockOf(
    (await dbClient.updateAndGet({
      ...target,
      operation: { $currentDate: { [LOCK_CHECKED_AT]: true } },
      filter: mine,
    })) as EntityWithMetaInfo<M[EN]>
  );
  const renewedAt = checked?.renewedAt as any;
  const ageMsec =
    new Date(checked?.checkedAt as any).getTime() -
    new Date(renewedAt).getTime();
  if (Number.isNaN(ageMsec)) return { status: "unknown" };
  if (ageMsec < expiryMsec) return { status: "active", ageMsec };
  await dbClient.updateById({
    ...target,
    operation: RELEASE,
    filter: { ...mine, [LOCK_RENEWED_AT]: { $eq: renewedAt } },
  });
  return { status: "expired" };
}

/** Matches while nobody has written a version or taken a lock. */
function unchangedFilter(entity: EntityWithMetaInfo<any>): SimpleFindOperation {
  return { ...sameVersion(entity), [LOCK]: { $exists: false } };
}

/**
 * The versions of `stored` without those of a push (`versionIds`) that was
 * planned on `entity`. Undefined if a version written meanwhile by others
 * writes one of its `fields`, or if so many were that this cannot be told.
 *
 * The versions of others get new ids: whoever pulled one of them has the
 * operations of the push too, and must get the whole entity at the next pull.
 */
function versionsWithout(
  versionIds: string[],
  entity: EntityWithMetaInfo<any>,
  stored: EntityWithMetaInfo<any>,
  fields: Set<string>
): EntityVersion[] | undefined {
  const before = versionsOf(entity);
  const all = versionsOf(stored);
  const start = all.findIndex((version) => version.id === headOf(entity));
  if (before.length > 0 && start === -1) return undefined;
  const others = all
    .slice(start + 1)
    .filter((version) => !versionIds.includes(version.id));
  for (const { op } of others) {
    let written: Set<string> | undefined;
    try {
      written = writtenFields([JSON.parse(op)]);
    } catch {
      return undefined;
    }
    if (written === undefined || [...written].some((f) => fields.has(f))) {
      return undefined;
    }
  }
  return [
    ...before,
    ...others.map((version) => ({
      ...version,
      id: timeStampWithRandomString(),
    })),
  ].slice(-100);
}
