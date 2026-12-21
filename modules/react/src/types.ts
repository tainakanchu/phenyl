import type { EntityHandle } from "@phenylene/sync-client";
import type {
  EntityNameOf,
  GeneralTypeMap,
  LocalStateOf,
} from "@phenylene/interfaces";

/**
 * The minimal client the hooks need (ADR-0010). `PhenylClient` of
 * `@phenylene/sync-client` satisfies it; a Redux-backed implementation (Phase 3)
 * only has to provide the same three members over the Redux store:
 *
 * - `getState()` must return the same reference while the LocalState has not
 *   changed (as `useSyncExternalStore` requires);
 * - `subscribe(listener)` calls the listener after each change;
 * - `entity(name, id)` must return the same handle for the same entity (its
 *   `subscribe` is passed to `useSyncExternalStore` and must be stable), and
 *   the handle's `info()` must keep its reference while the entity's info
 *   has not changed.
 *
 * It is an interface, not the `PhenylClient` class, so that a plain object
 * (e.g. an adapter around a Redux store) can be passed to `PhenylProvider`.
 */
export interface PhenylReactClient<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  subscribe(listener: () => void): () => void;
  entity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): EntityHandle<TM, EN>;
}

/**
 * A `PhenylReactClient` of any TypeMap (what `PhenylProvider` accepts). The
 * generic `entity` of a `PhenylReactClient<TM>` is not assignable to that of
 * `PhenylReactClient<any>`, hence this looser shape.
 */
export interface AnyPhenylReactClient {
  getState(): LocalStateOf<any>;
  subscribe(listener: () => void): () => void;
  entity(entityName: any, id: string): EntityHandle<any, any>;
}
