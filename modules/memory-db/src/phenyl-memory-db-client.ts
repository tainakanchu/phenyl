import {
  DbClient,
  DeleteCommand,
  EntityOf,
  EntityState,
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
import { PhenylStateFinder, PhenylStateUpdater } from "@phenylene/state";
import { createServerError, timeStampWithRandomString } from "@phenylene/utils";

import { getNestedValue, update, retrieve } from "sp2";

type MemoryClientParams<M extends GeneralEntityMap> = {
  entityState?: EntityState<M>;
};
// sp2's update() returns `Object` for a GeneralUpdateOperation (it may be
// breaking). The operations from PhenylStateUpdater only touch
// `pool.<entityName>.<id>`, so the result is still an EntityState<M>.
export class PhenylMemoryDbClient<
  M extends GeneralEntityMap,
> implements DbClient<M> {
  entityState: EntityState<M>;

  constructor(params: MemoryClientParams<M> = {}) {
    this.entityState =
      params.entityState ||
      ({
        pool: {},
      } as EntityState<M>);
  }

  /**
   *
   */
  async find<N extends Key<M>>(query: WhereQuery<N>): Promise<Array<M[N]>> {
    return PhenylStateFinder.find(this.entityState, query);
  }

  /**
   *
   */
  async findOne<N extends Key<M>>(query: WhereQuery<N>): Promise<M[N]> {
    const entity = PhenylStateFinder.findOne(this.entityState, query);

    if (entity == null) {
      throw createServerError(
        '"PhenylMemoryClient#findOne()" failed. Could not find any entity with the given query',
        "NotFound"
      );
    }

    return entity;
  }
  /**
   *
   */

  async get<N extends Key<M>>(query: IdQuery<N>): Promise<M[N]> {
    try {
      return PhenylStateFinder.get(this.entityState, query);
    } catch (e: any) {
      if (e.constructor.name === "Error") {
        // Error from entityState
        throw createServerError(
          `"PhenylMemoryClient#get()" failed. Could not find any entity with the given id: "${query.id}"`,
          "NotFound"
        );
      }

      throw e;
    }
  }
  /**
   *
   */

  async getByIds<N extends Key<M>>(query: IdsQuery<N>): Promise<Array<M[N]>> {
    try {
      return PhenylStateFinder.getByIds(this.entityState, query);
    } catch (e: any) {
      if (e.constructor.name === "Error") {
        // Error from entityState
        throw createServerError(
          `"PhenylMemoryClient#getByIds()" failed. Some ids are not found. ids: "${query.ids.join(
            ", "
          )}"`, // TODO: prevent from showing existing ids
          "NotFound"
        );
      }

      throw e;
    }
  }
  /**
   *
   */

  async insertOne<N extends Key<M>>(
    command: SingleInsertCommand<N, PreEntity<M[N]>>
  ): Promise<number> {
    await this.insertAndGet(command);
    return 1;
  }
  /**
   *
   */

  async insertMulti<N extends Key<M>>(
    command: MultiInsertCommand<N, PreEntity<M[N]>>
  ): Promise<number> {
    const entities = await this.insertAndGetMulti(command);
    return entities.length;
  }
  /**
   *
   */

  async insertAndGet<N extends Key<M>>(
    command: SingleInsertCommand<N, PreEntity<M[N]>>
  ): Promise<M[N]> {
    const { entityName, value } = command;
    // A value with an id is already a complete entity.
    const newValue: M[N] = value.id
      ? (value as M[N])
      : update<M[N], PreEntity<M[N]>>(value, {
          id: timeStampWithRandomString(),
        });
    const operation = PhenylStateUpdater.register(
      this.entityState,
      entityName,
      newValue
    );
    this.entityState = update(this.entityState, operation) as EntityState<M>;
    return newValue;
  }
  /**
   *
   */

  async insertAndGetMulti<N extends Key<M>>(
    command: MultiInsertCommand<N, PreEntity<M[N]>>
  ): Promise<Array<M[N]>> {
    const { entityName, values } = command;
    // A value with an id is already a complete entity.
    const newValues: M[N][] = values.map((value) =>
      value.id
        ? (value as M[N])
        : update<M[N], PreEntity<M[N]>>(value, {
            id: timeStampWithRandomString(),
          })
    );

    for (const newValue of newValues) {
      const operation = PhenylStateUpdater.register(
        this.entityState,
        entityName,
        newValue
      );
      this.entityState = update(this.entityState, operation) as EntityState<M>;
    }

    return newValues;
  }

  async replaceOne<EN extends Key<M>>(
    command: ReplaceOneCommand<EN, EntityOf<M, EN>>
  ): Promise<void> {
    const { entityName, entity } = command;
    const operation = PhenylStateUpdater.register(
      this.entityState,
      entityName,
      entity
    );
    this.entityState = update(this.entityState, operation) as EntityState<M>;
  }

  /**
   *
   */
  async updateById<N extends Key<M>>(
    command: IdUpdateCommand<N>
  ): Promise<void> {
    await this.updateAndGet(command as IdUpdateCommand<N>); // eslint-disable-line no-unused-vars
  }
  /**
   *
   */

  async updateMulti<N extends Key<M>>(
    command: MultiUpdateCommand<N>
  ): Promise<number> {
    const entities = await this.updateAndFetch(
      command as MultiUpdateCommand<N>
    );
    return entities.length;
  }
  /**
   *
   */

  async updateAndGet<N extends Key<M>>(
    command: IdUpdateCommand<N>
  ): Promise<M[N]> {
    const { entityName, id, filter } = command;
    let entity: M[N];
    try {
      entity = PhenylStateFinder.get(this.entityState, { entityName, id });
    } catch (error) {
      throw createServerError(
        '"PhenylMemoryClient#updateAndGet()" failed. Could not find any entity with the given query.',
        "NotFound"
      );
    }
    if (filter && retrieve([entity], filter).length !== 1) {
      // The entity exists but does not match the filter (e.g. the lock of
      // `PhenylEntityClient#push` is held): not NotFound, so that a caller
      // can tell the two apart.
      throw createServerError(
        `"PhenylMemoryClient#updateAndGet()" failed. The entity does not match the filter (e.g. it has been locked). entityName: ${entityName}, id: ${id}`,
        "BadRequest"
      );
    }
    try {
      const operation = PhenylStateUpdater.updateById(
        this.entityState,
        command
      );
      this.entityState = update(this.entityState, operation) as EntityState<M>;
      return PhenylStateFinder.get(this.entityState, {
        entityName,
        id,
      });
    } catch (error) {
      throw createServerError(
        '"PhenylMemoryClient#updateAndGet()" failed. Could not find any entity with the given query.',
        "NotFound"
      );
    }
  }
  /**
   *
   */

  async updateAndFetch<N extends Key<M>>(
    command: MultiUpdateCommand<N>
  ): Promise<Array<M[N]>> {
    const { entityName, where } = command; // TODO Performance issue: find() runs twice for just getting N

    const values = PhenylStateFinder.find(this.entityState, {
      entityName,
      where,
    });
    const ids = values.map((value) => value.id);
    const operation = PhenylStateUpdater.updateMulti(this.entityState, command);
    this.entityState = update(this.entityState, operation) as EntityState<M>;
    const updatedValues = PhenylStateFinder.getByIds(this.entityState, {
      ids,
      entityName,
    });
    return updatedValues;
  }
  /**
   *
   */

  async delete<N extends Key<M>>(command: DeleteCommand<N>): Promise<number> {
    const { entityName } = command;
    let operation;
    let n;
    if ("id" in command) {
      // A command with an `id` key is a delete by id, whatever its `where`
      // (D44, as in @phenylene/mongodb). Without an id value, nothing matches.
      if (command.id == null) return 0;
      // The entity is looked up at the document path insertOne stores it
      // at (an id with "." or "[n]" is nested), and only an entity of this
      // very id counts: "a.name" is the field `name` of "a", not an entity.
      const docPath = ["pool", entityName, command.id].join(".");
      const stored = getNestedValue(this.entityState, docPath);
      n = stored != null && stored.id === command.id ? 1 : 0;
      operation = PhenylStateUpdater.deleteById(this.entityState, command);
    } else {
      if (!("where" in command)) return 0;
      // TODO Performance issue: find() runs twice for just getting N
      n = PhenylStateFinder.find(this.entityState, {
        where: command.where,
        entityName,
      }).length;
      operation = PhenylStateUpdater.deleteByFindOperation(
        this.entityState,
        command
      );
    }
    // Nothing to delete (as @phenylene/mongodb, which returns its deletedCount).
    if (n === 0) return 0;
    this.entityState = update(this.entityState, operation) as EntityState<M>;
    return n;
  }
}
