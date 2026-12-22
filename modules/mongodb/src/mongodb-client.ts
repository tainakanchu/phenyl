import {
  $bind,
  FindOperation,
  SimpleFindOperation,
  SortNotation,
  convertToDotNotationString,
  toMongoFindOperation,
  toMongoUpdateOperation,
  update,
  visitFindOperation,
} from "sp2";
import {
  DbClient,
  DbTransactionOutcome,
  DeleteCommand,
  Entity,
  EntityOf,
  GeneralEntityMap,
  IdQuery,
  IdUpdateCommand,
  IdsQuery,
  Key,
  MultiInsertCommand,
  MultiUpdateCommand,
  PreEntity,
  ReplaceOneCommand,
  SingleInsertCommand,
  WhereQuery,
} from "@phenylene/interfaces";

import { MongoDbConnection, PhenylMongoDocument } from "./connection.js";
import { SessionCollection } from "./session-collection.js";
import { attemptMongoTransaction } from "./transaction.js";
import { createServerError } from "@phenylene/utils";
// ObjectId comes from the driver itself (not a separate `bson` dependency),
// so that `instanceof ObjectId` holds for the _id values it deserializes.
import {
  ChangeStream,
  ChangeStreamOptions,
  ClientSession,
  ObjectId,
  UpdateFilter,
} from "mongodb";

// TODO: Remove `id` prop
type MongoEntity<E extends Entity> = E & { _id: string };
type MongoEntityWithObjectId<E extends Entity> = E & { _id: ObjectId };

// convert 24-byte hex lower string to ObjectId
function createObjectId<T>(id: string | ObjectId): string | ObjectId {
  if (isObjectId(id)) return id;
  if (typeof id !== "string") return id;
  try {
    return /^[0-9a-f]{24}$/.test(id) ? new ObjectId(id) : id;
  } catch (e) {
    return id;
  }
}

function convertToObjectIdRecursively(src: any): any {
  if (src instanceof ObjectId) return src;
  if (Array.isArray(src)) return src.map((id) => createObjectId(id));
  if (typeof src !== "object") return createObjectId(src);
  return Object.keys(src).reduce((dst: any, key: string) => {
    dst[key] = convertToObjectIdRecursively(src[key]);
    return dst;
  }, {});
}

function convertIdToObjectIdInWhere(
  simpleFindOperation: SimpleFindOperation
): SimpleFindOperation {
  const { $set, $docPath } = $bind<SimpleFindOperation>();
  return simpleFindOperation.id
    ? update(
        simpleFindOperation,
        $set(
          $docPath("id"),
          convertToObjectIdRecursively(simpleFindOperation.id)
        )
      )
    : simpleFindOperation;
}

function replaceIdInto_idInWhere(
  simpleFindOperation: SimpleFindOperation
): SimpleFindOperation {
  const { $rename, $docPath } = $bind<SimpleFindOperation>();
  return update(
    simpleFindOperation,
    $rename($docPath("id"), "_id")
  ) as SimpleFindOperation;
}

function composedFindOperationFilters(
  simpleFindOperation: SimpleFindOperation
): SimpleFindOperation {
  return [
    convertIdToObjectIdInWhere,
    replaceIdInto_idInWhere,
    toMongoFindOperation,
  ].reduce(
    (operation, filterFunc) => filterFunc(operation),
    simpleFindOperation
  );
}

/**
 * Maps `id` to the stored `_id` and bracket paths to dot paths in a sort
 * notation (keeping the key order, which is the sort precedence). Without it, sorting by `id` sorted by a
 * field that no stored document has, i.e. not at all.
 */
export function filterSortNotation(sort: SortNotation): SortNotation {
  if (typeof sort !== "object" || sort === null) return sort;
  const mapped: { [docPath: string]: 1 | -1 } = {};
  for (const [key, direction] of Object.entries(sort)) {
    // Bracket paths (`items[0].n`) to the dot paths MongoDB sorts by
    // (`items.0.n`), as the where clause already does.
    const path = convertToDotNotationString(key);
    mapped[path === "id" ? "_id" : path] = direction;
  }
  return mapped;
}

export function filterFindOperation(operation: FindOperation): FindOperation {
  return visitFindOperation(operation, {
    simpleFindOperation: composedFindOperationFilters,
  });
}

function convertIdToObjectIdInEntity<E extends Entity>(entity: E): E {
  return entity.id ? update(entity, { id: createObjectId(entity.id) }) : entity;
}

function replaceIdInto_idInEntity<E extends Entity>(entity: E): MongoEntity<E> {
  // update() types a breaking operation ($rename) as returning `Object`.
  return update(entity, { $rename: { id: "_id" } }) as MongoEntity<E>;
}

export function filterInputEntity<E extends PreEntity<Entity>>(
  srcEntity: E
): E {
  // Both filters handle an entity without `id`. The result is the stored
  // document (`_id` instead of `id`), although the signature says E.
  return [convertIdToObjectIdInEntity, replaceIdInto_idInEntity].reduce<Entity>(
    (entity, filterFunc) => filterFunc(entity),
    srcEntity as Entity
  ) as E;
}

function isObjectId(id: any): id is ObjectId {
  return id instanceof ObjectId;
}

function convertObjectIdToStringInMongoEntity<E extends Entity>(
  mongoEntity: MongoEntityWithObjectId<E>
): MongoEntity<E> {
  return (isObjectId(mongoEntity._id)
    ? update(mongoEntity, { _id: mongoEntity._id.toString() })
    : mongoEntity) as unknown as MongoEntity<E>;
}

function replace_idIntoIdInEntity<E extends Entity>(entity: MongoEntity<E>): E {
  // update() types a breaking operation ($rename) as returning `Object`.
  return update(entity, { $rename: { _id: "id" } }) as E;
}

function restoreIdInEntity<E extends Entity>(
  mongoEntityWithObjectId: MongoEntityWithObjectId<E>
): E {
  const intermediate = convertObjectIdToStringInMongoEntity(
    mongoEntityWithObjectId
  );
  return replace_idIntoIdInEntity(intermediate);
}

export class PhenylMongoDbClient<
  M extends GeneralEntityMap,
> implements DbClient<M> {
  conn: MongoDbConnection;
  /** The transaction this client is bound to (see `attemptTransaction`). */
  private clientSession: ClientSession | undefined;

  constructor(conn: MongoDbConnection) {
    this.conn = conn;
  }

  private collection(entityName: string): SessionCollection {
    return new SessionCollection(
      this.conn.collection(entityName),
      this.clientSession
    );
  }

  /**
   * Runs `fn` once in a MongoDB transaction (ADR-0021). Applications call
   * `transaction` of the entity client, which retries, instead.
   */
  async attemptTransaction<R>(
    fn: (tx: DbClient<M>) => Promise<R>
  ): Promise<DbTransactionOutcome<R>> {
    if (this.clientSession !== undefined) {
      throw createServerError(
        "MongoDB transactions cannot be nested.",
        "InternalServer"
      );
    }
    return attemptMongoTransaction(this.conn.dbClient, (clientSession) => {
      const tx = new PhenylMongoDbClient<M>(this.conn);
      tx.clientSession = clientSession;
      return fn(tx);
    });
  }

  async find<N extends Key<M>>(
    query: WhereQuery<N>
  ): Promise<Array<EntityOf<M, N>>> {
    const { entityName, where, skip, limit, sort } = query;
    const coll = this.collection(entityName);
    const options: FindOperation = {};
    if (skip) options.skip = skip;
    if (limit) options.limit = limit;
    if (sort) options.sort = filterSortNotation(sort);

    const result = await coll.find(filterFindOperation(where), options);
    // @TODO: use better type to take place of any
    return result.map((entity) => restoreIdInEntity<any>(entity));
  }

  async findOne<N extends Key<M>>(
    query: WhereQuery<N>
  ): Promise<EntityOf<M, N>> {
    const { entityName, where, skip, sort } = query;
    const coll = this.collection(entityName);
    const options: FindOperation = { limit: 1 };
    if (skip) options.skip = skip;
    if (sort) options.sort = filterSortNotation(sort);
    const result = await coll.find(filterFindOperation(where), options);
    if (result.length === 0) {
      throw createServerError("findOne()", "NotFound");
    }
    // @TODO: use better type to take place of any
    return restoreIdInEntity<any>(result[0] || null);
  }

  async get<N extends Key<M>>(query: IdQuery<N>): Promise<EntityOf<M, N>> {
    const { entityName, id } = query;
    const coll = this.collection(entityName);
    const result = await coll.find({ _id: createObjectId(id) });
    if (result.length === 0) {
      throw createServerError(
        '"PhenylMongodbClient#get()" failed. Could not find any entity with the given query.',
        "NotFound"
      );
    }
    return restoreIdInEntity<any>(result[0]);
  }

  async getByIds<E extends Key<M>>(
    query: IdsQuery<E>
  ): Promise<Array<EntityOf<M, E>>> {
    const { entityName, ids } = query;
    const coll = this.collection(entityName);
    const result = await coll.find({
      _id: { $in: ids.map(createObjectId) },
    });
    if (result.length === 0) {
      throw createServerError(
        '"PhenylMongodbClient#getByIds()" failed. Could not find any entity with the given query.',
        "NotFound"
      );
    }
    // Stored documents always have `_id` (#278).
    return (result as MongoEntityWithObjectId<EntityOf<M, E>>[]).map(
      restoreIdInEntity
    );
  }

  async insertOne<N extends Key<M>>(
    command: SingleInsertCommand<N, PreEntity<M[N]>>
  ): Promise<number> {
    const { entityName, value } = command;
    const coll = this.collection(entityName);
    const result = await coll.insertOne(filterInputEntity(value));
    return result.acknowledged ? 1 : 0;
  }

  async insertMulti<N extends Key<M>>(
    command: MultiInsertCommand<N, PreEntity<EntityOf<M, N>>>
  ): Promise<number> {
    const { entityName } = command;
    const coll = this.collection(entityName);
    const result = await coll.insertMany(command.values.map(filterInputEntity));
    return result.insertedCount;
  }

  async insertAndGet<N extends Key<M>>(
    command: SingleInsertCommand<N, PreEntity<M[N]>>
  ): Promise<M[N]> {
    const { entityName } = command;
    const coll = this.collection(entityName);
    const result = await coll.insertOne(filterInputEntity(command.value));
    // TODO transactional operation needed
    // insertedId may be an ObjectId; get() passes it through createObjectId(),
    // which accepts one.
    return this.get({ entityName, id: result.insertedId as string });
  }

  async insertAndGetMulti<N extends Key<M>>(
    command: MultiInsertCommand<N, PreEntity<EntityOf<M, N>>>
  ): Promise<EntityOf<M, N>[]> {
    const { entityName } = command;
    const coll = this.collection(entityName);

    const result = await coll.insertMany(command.values.map(filterInputEntity));
    // The ids may be ObjectIds; getByIds() passes them through
    // createObjectId(), which accepts them.
    const ids = Object.values(result.insertedIds) as string[];
    // TODO: transactional operation needed
    return this.getByIds({ entityName, ids });
  }

  async replaceOne<EN extends Key<M>>(
    command: ReplaceOneCommand<EN, EntityOf<M, EN>>
  ): Promise<void> {
    const { entityName, id, entity } = command;
    const coll = this.collection(entityName);
    await coll.replaceOne(
      { _id: createObjectId(id) },
      filterInputEntity(entity)
    );
  }

  /**
   * The error of an update by id that matched nothing: NotFound when the
   * entity does not exist; when it exists but does not match the additional
   * filter (e.g. the lock of `PhenylEntityClient#push` is held), a
   * BadRequest, so that a caller can tell the two apart.
   */
  private async throwUnmatched(
    coll: SessionCollection,
    method: string,
    entityName: string,
    id: string,
    hasFilter: boolean
  ): Promise<never> {
    if (
      hasFilter &&
      (await coll.countDocuments({ _id: createObjectId(id) })) > 0
    ) {
      throw createServerError(
        `"PhenylMongodbClient#${method}()" failed. The entity does not match the filter (e.g. it has been locked). entityName: ${entityName}, id: ${id}`,
        "BadRequest"
      );
    }
    throw createServerError(
      `"PhenylMongodbClient#${method}()" failed. Could not find any entity with the given query.`,
      "NotFound"
    );
  }

  async updateById<N extends Key<M>>(
    command: IdUpdateCommand<N>
  ): Promise<void> {
    const {
      entityName,
      id,
      operation,
      filter: additionalFilter = {},
    } = command;
    const hasFilter = Object.keys(additionalFilter).length > 0;
    const filter: Object = Object.assign({}, additionalFilter, {
      _id: createObjectId(id),
    });
    const coll = this.collection(entityName);
    const result = await coll.updateOne(
      filter,
      // sp2's UpdateOperation is not typed against the driver's UpdateFilter.
      toMongoUpdateOperation(operation) as UpdateFilter<PhenylMongoDocument>
    );
    const { matchedCount } = result;
    if (matchedCount === 0) {
      await this.throwUnmatched(coll, "updateById", entityName, id, hasFilter);
    }
  }

  async updateAndGet<N extends Key<M>>(
    command: IdUpdateCommand<N>
  ): Promise<EntityOf<M, N>> {
    const {
      entityName,
      id,
      operation,
      filter: additionalFilter = {},
    } = command;
    const hasFilter = Object.keys(additionalFilter).length > 0;
    const filter: Object = Object.assign({}, additionalFilter, {
      _id: createObjectId(id),
    });
    const coll = this.collection(entityName);
    const result = await coll.updateOne(
      filter,
      // sp2's UpdateOperation is not typed against the driver's UpdateFilter.
      toMongoUpdateOperation(operation) as UpdateFilter<PhenylMongoDocument>
    );
    const { matchedCount } = result;
    if (matchedCount === 0) {
      await this.throwUnmatched(
        coll,
        "updateAndGet",
        entityName,
        id,
        hasFilter
      );
    }
    // TODO: transactional operation needed
    return this.get({ entityName, id });
  }

  // TODO: transactional operation needed
  async updateAndFetch<N extends Key<M>>(
    command: MultiUpdateCommand<N>
  ): Promise<EntityOf<M, N>[]> {
    const { entityName, where, operation } = command;
    const coll = this.collection(entityName);

    const findResult = await this.find({
      entityName,
      where,
    });

    const updateOperation = toMongoUpdateOperation(operation);

    await coll.updateMany(
      filterFindOperation(where),
      // TODO: to resolve below 'as' casting, we need to extend return type of
      // toMongoUPdateOperation method belonging to sp2
      updateOperation as UpdateFilter<PhenylMongoDocument>
    );

    const result = await this.getByIds({
      entityName,
      ids: findResult.map((entity) => entity.id),
    });

    return result;
  }

  async delete<N extends Key<M>>(command: DeleteCommand<N>): Promise<number> {
    const { entityName } = command;
    const coll = this.collection(entityName);
    // A command with an `id` key is a delete by id, whatever its `where`
    // (also an empty id): a delete that names an id never deletes many
    // (D44, as in memory-db).
    if ("id" in command) {
      // Without an id value, nothing matches. Never sent: with
      // ignoreUndefined, { _id: undefined } would be the empty filter.
      if (command.id == null) return 0;
      const { deletedCount } = await coll.deleteOne({
        _id: createObjectId(command.id),
      });
      return deletedCount;
    }
    if (!("where" in command)) return 0;
    const { deletedCount } = await coll.deleteMany(
      filterFindOperation(command.where)
    );
    return deletedCount;
  }

  watch<N extends Key<M>>(
    entityName: N,
    pipeline?: object[],
    options?: ChangeStreamOptions
  ): ChangeStream {
    if (this.clientSession !== undefined) {
      throw createServerError(
        "watch() cannot be used in a transaction.",
        "InternalServer"
      );
    }
    return this.conn.collection(entityName).watch(pipeline, options);
  }
}
