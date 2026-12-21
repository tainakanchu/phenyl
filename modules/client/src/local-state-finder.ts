import {
  LocalEntityInfo,
  GeneralTypeMap,
  EntityNameOf,
  LocalStateOf,
  ResponseEntityOf,
  IdQuery,
} from "@phenylene/interfaces";

const hasOwn = (object: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key);

/**
 * The entity info of `entityName` / `id`, by own properties only: an id or
 * entity name such as "constructor" or "__proto__" must not reach
 * `Object.prototype`.
 */
function ownEntityInfo(
  state: { entities: object },
  entityName: string,
  id: string
): any {
  const { entities } = state;
  if (entities == null || !hasOwn(entities, entityName)) return undefined;
  const byId = (entities as any)[entityName];
  if (byId == null || !hasOwn(byId, id)) return undefined;
  return byId[id];
}

/**
 * Get value(s) of LocalState.
 */

export class LocalStateFinder {
  /**
   * Check if LocalState has given id and entityName.
   */
  static hasEntityField<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN
  ): boolean {
    return (
      hasOwn(state.entities, entityName) && state.entities[entityName] != null
    );
  }

  /**
   * Check if LocalState has given id and entityName.
   */
  static hasEntity<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    query: IdQuery<EN>
  ): boolean {
    const { entityName, id } = query;
    return ownEntityInfo(state, entityName, id) != null;
  }

  /**
   * Get head entity by id and entityName.
   * "head" is like git's "HEAD", the current entity in local state.
   */
  static getHeadEntity<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    query: IdQuery<EN>
  ): ResponseEntityOf<TM, EN> {
    const { entityName, id } = query;
    if (!this.hasEntityField(state, entityName))
      throw new Error(
        `LocalStateFinder#getHeadEntity(). No entityName found: "${entityName}".`
      );
    const entityInfo = ownEntityInfo(state, entityName, id);
    if (entityInfo == null)
      throw new Error(
        `LocalStateFinder#getHeadEntity(). No id found in entityName: "${entityName}". id: "${id}".`
      ); // If no head, meaning origin is the head (= commits.length === 0)

    return entityInfo.head ? entityInfo.head : entityInfo.origin;
  }

  /**
   * Get LocalEntityInfo by id and entityName.
   * It contains origin, head, commits and versionId.
   * head may be null.
   */
  static getEntityInfo<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    query: IdQuery<EN>
  ): LocalEntityInfo<ResponseEntityOf<TM, EN>> {
    const { entityName, id } = query;
    if (!this.hasEntityField(state, entityName))
      throw new Error(
        `LocalStateFinder#getEntityInfo(). No entityName found: "${entityName}".`
      );
    const entityInfo = ownEntityInfo(state, entityName, id);
    if (entityInfo == null)
      throw new Error(
        `LocalStateFinder#getEntityInfo(). No id found in entityName: "${entityName}". id: "${id}".`
      );
    return entityInfo;
  }

  /**
   * The LocalEntityInfo of the entity, or undefined when it is not followed
   * (or its entity name is not in use). Unlike `getEntityInfo`, never throws.
   */
  static findEntityInfo<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    query: IdQuery<EN>
  ): LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined {
    return ownEntityInfo(state, query.entityName, query.id) ?? undefined;
  }

  static hasDiffBetweenOriginAndHead<
    TM extends GeneralTypeMap,
    EN extends EntityNameOf<TM>,
  >(state: LocalStateOf<TM>, query: IdQuery<EN>): boolean {
    const head = this.getHeadEntity(state, query);
    const origin = this.getEntityInfo(state, query).origin;
    return head !== origin;
  }
}
