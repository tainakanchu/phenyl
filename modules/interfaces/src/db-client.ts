import {
  DeleteCommand,
  IdUpdateCommand,
  MultiInsertCommand,
  MultiUpdateCommand,
  SingleInsertCommand,
  GeneralSingleInsertCommand,
  GeneralMultiInsertCommand,
  GeneralIdUpdateCommand,
  GeneralMultiUpdateCommand,
  GeneralDeleteCommand,
} from "./command.js";
import { Entity, PreEntity } from "./entity.js";
import {
  IdQuery,
  IdsQuery,
  WhereQuery,
  GeneralWhereQuery,
  GeneralIdQuery,
  GeneralIdsQuery,
} from "./query.js";

import { GeneralEntityMap } from "./entity-rest-info-map.js";
import { Key } from "./utils.js";

export type EntityOf<EM extends GeneralEntityMap, EN extends Key<EM>> = EM[EN];

export type ReplaceOneCommand<EN extends string, E extends Entity> = {
  id: string;
  entityName: EN;
  entity: E;
};

export type GeneralReplaceOneCommand = ReplaceOneCommand<string, Entity>;

/**
 * How one attempt of a transaction (`DbClient#attemptTransaction`) ended.
 *
 * - `committed`: every write is applied.
 * - `aborted`: no write is applied. `retryable` when running the same
 *   function again may succeed (e.g. a write conflict).
 * - `unknown`: the commit was sent, but whether it was applied is unknown
 *   (e.g. the connection was lost before its acknowledgement).
 * - `unsupported`: the database has no transactions (e.g. a standalone
 *   MongoDB); the function was not called.
 */
export type DbTransactionOutcome<R> =
  | { status: "committed"; result: R }
  | { status: "aborted"; error: unknown; retryable: boolean }
  | { status: "unknown"; error: unknown }
  | { status: "unsupported"; error: unknown };

export interface GeneralDbClient {
  find(query: GeneralWhereQuery): Promise<Entity[]>;
  findOne(query: GeneralWhereQuery): Promise<Entity>;
  get(query: GeneralIdQuery): Promise<Entity>;
  getByIds(query: GeneralIdsQuery): Promise<Entity[]>;
  insertOne(command: GeneralSingleInsertCommand): Promise<number>;
  insertMulti(command: GeneralMultiInsertCommand): Promise<number>;
  insertAndGet(command: GeneralSingleInsertCommand): Promise<Entity>;
  insertAndGetMulti(command: GeneralMultiInsertCommand): Promise<Entity[]>;
  replaceOne(command: GeneralReplaceOneCommand): Promise<void>;
  updateById(command: GeneralIdUpdateCommand): Promise<void>;
  // TODO #276
  //updateMulti(command: GeneralMultiUpdateCommand): Promise<number>;
  updateAndGet(command: GeneralIdUpdateCommand): Promise<Entity>;
  updateAndFetch(command: GeneralMultiUpdateCommand): Promise<Entity[]>;
  delete(command: GeneralDeleteCommand): Promise<number>;
  /** See `DbClient#attemptTransaction`. */
  attemptTransaction?<R>(
    fn: (tx: GeneralDbClient) => Promise<R>
  ): Promise<DbTransactionOutcome<R>>;
}

export interface DbClient<M extends GeneralEntityMap> extends GeneralDbClient {
  find<EN extends Key<M>>(
    query: WhereQuery<EN>
  ): Promise<Array<EntityOf<M, EN>>>;

  findOne<EN extends Key<M>>(query: WhereQuery<EN>): Promise<EntityOf<M, EN>>;

  get<EN extends Key<M>>(query: IdQuery<EN>): Promise<EntityOf<M, EN>>;

  getByIds<EN extends Key<M>>(
    query: IdsQuery<EN>
  ): Promise<Array<EntityOf<M, EN>>>;

  insertOne<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<EntityOf<M, EN>>>
  ): Promise<number>;

  insertMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<EntityOf<M, EN>>>
  ): Promise<number>;

  insertAndGet<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<EntityOf<M, EN>>>
  ): Promise<EntityOf<M, EN>>;

  insertAndGetMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<EntityOf<M, EN>>>
  ): Promise<EntityOf<M, EN>[]>;

  replaceOne<EN extends Key<M>>(
    command: ReplaceOneCommand<EN, EntityOf<M, EN>>
  ): Promise<void>;

  /**
   * Updates one entity. Throws `NotFound` if there is none, and `BadRequest`
   * if it does not match `filter`.
   *
   * `push` depends on `filter` (ADR-0022): it must be evaluated in the same
   * atomic step as the update, and support equality (`{ $eq: value }` of any
   * value, or the value itself) and `{ $exists: boolean }` on dotted paths,
   * also with an array index (`_PhenylMeta.versions.3.id`).
   *
   * An error of the database after which nothing is written should be marked
   * `detail.writeResult: "notApplied"` (`markWriteResult` of
   * `@phenylene/utils`). After any other error, `push` looks whether it was
   * applied, and else reports an unknown result.
   */
  updateById<EN extends Key<M>>(command: IdUpdateCommand<EN>): Promise<void>;

  /**
   * As `updateById`, and returns the entity as this update left it: not as a
   * later read finds it, which may contain later writes.
   */
  updateAndGet<EN extends Key<M>>(
    command: IdUpdateCommand<EN>
  ): Promise<EntityOf<M, EN>>;

  updateAndFetch<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>
  ): Promise<EntityOf<M, EN>[]>;

  delete<EN extends Key<M>>(command: DeleteCommand<EN>): Promise<number>;

  /**
   * Optional: the DbClient supports transactions over several entities
   * (ADR-0021). `EntityClient`s call it; applications call
   * `TransactionalEntityClient#transaction` instead.
   *
   * Calls `fn` once, with a DbClient whose every read and write belongs to
   * one transaction. When `fn` resolves, commits; when it rejects, undoes
   * every write and returns `aborted` with that very error, `retryable` if
   * the error says that another attempt may succeed. It does not retry.
   * Without calling `fn`, it returns `unsupported` when the database has no
   * transactions, and rejects when it cannot tell or cannot start one (e.g.
   * no connection).
   */
  attemptTransaction?<R>(
    fn: (tx: DbClient<M>) => Promise<R>
  ): Promise<DbTransactionOutcome<R>>;
}
