import { GeneralUpdateOperation } from "sp2";
import {
  CommitActionPayload,
  EntityNameOf,
  FollowActionOf,
  GeneralTypeMap,
  LocalEntityInfo,
  LocalStateOf,
  PullActionPayloadOf,
  PushActionPayloadOf,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import { LocalStateFinder } from "./local-state-finder.js";

/**
 * A handle on one entity of the LocalState. It holds no state: every method
 * reads the store or calls the client. `client.entity(entityName, id)`
 * returns the same handle for the same entity, so its methods (e.g.
 * `subscribe` for `useSyncExternalStore`) are stable references.
 */
export interface EntityHandle<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> {
  readonly entityName: EN;
  readonly id: string;
  /** The local entity (`head ?? origin`), or undefined when not followed. */
  get(): ResponseEntityOf<TM, EN> | undefined;
  /** The entity's sync info, or undefined when not followed. */
  info(): LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined;
  /**
   * Follows `entity`, which must be this handle's entity (`entity.id ===
   * id`); otherwise the returned promise rejects (nothing is written).
   */
  follow(entity: ResponseEntityOf<TM, EN>, versionId: string): Promise<void>;
  commit(operation: GeneralUpdateOperation): Promise<void>;
  push(): Promise<void>;
  pull(): Promise<void>;
  /**
   * Called after a write that replaced this entity's info (followed, changed,
   * or unfollowed); writes to other parts of the state do not call it.
   */
  subscribe(listener: () => void): () => void;
}

/**
 * What the entity handles read and call: the LocalState and its
 * subscription, and the client's operations. Both `PhenylClient` and the
 * Redux-backed client of `@phenylene/redux` give their own.
 */
export interface EntityHandleTarget<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  subscribe(listener: () => void): () => void;
  follow<EN extends EntityNameOf<TM>>(
    payload: FollowActionOf<TM, EN>["payload"]
  ): Promise<void>;
  commit<EN extends EntityNameOf<TM>>(
    payload: CommitActionPayload<EN>
  ): Promise<void>;
  push<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): Promise<void>;
  pull<EN extends EntityNameOf<TM>>(
    payload: PullActionPayloadOf<TM, EN>
  ): Promise<void>;
}

/**
 * The `entity(entityName, id)` of a client over `target`: returns the same
 * handle for the same entity. Handles are kept for the lifetime of the
 * returned function (also after unfollow / delete / reset), so the cache
 * grows with the number of distinct entities asked for.
 */
export function createEntityHandles<TM extends GeneralTypeMap>(
  target: EntityHandleTarget<TM>
): <EN extends EntityNameOf<TM>>(
  entityName: EN,
  id: string
) => EntityHandle<TM, EN> {
  const handles = new Map<string, Map<string, EntityHandle<TM, any>>>();
  return <EN extends EntityNameOf<TM>>(entityName: EN, id: string) => {
    let byId = handles.get(entityName);
    if (!byId) {
      byId = new Map();
      handles.set(entityName, byId);
    }
    let handle = byId.get(id);
    if (!handle) {
      handle = createEntityHandle(target, entityName, id);
      byId.set(id, handle);
    }
    return handle as EntityHandle<TM, EN>;
  };
}

function createEntityHandle<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(
  target: EntityHandleTarget<TM>,
  entityName: EN,
  id: string
): EntityHandle<TM, EN> {
  // Own properties only (an id such as "constructor" is an id like any other).
  const readInfo = () =>
    LocalStateFinder.findEntityInfo(target.getState(), { entityName, id }) as
      LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined;
  return {
    entityName,
    id,
    info: readInfo,
    get: () => {
      const info = readInfo();
      return info ? (info.head ?? info.origin) : undefined;
    },
    follow: (entity, versionId) => {
      if (entity.id !== id) {
        return Promise.reject(
          new Error(
            `Cannot follow the entity "${entity.id}" through the handle of "${entityName}" "${id}".`
          )
        );
      }
      return target.follow({ entityName, entity, versionId });
    },
    commit: (operation) => target.commit({ entityName, id, operation }),
    push: () => target.push({ entityName, id } as PushActionPayloadOf<TM, EN>),
    pull: () => target.pull({ entityName, id } as PullActionPayloadOf<TM, EN>),
    subscribe: (listener) => {
      let last = readInfo();
      return target.subscribe(() => {
        const current = readInfo();
        if (current === last) return;
        last = current;
        listener();
      });
    },
  };
}
