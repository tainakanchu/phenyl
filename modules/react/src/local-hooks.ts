import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { GeneralUpdateOperation } from "sp2";
import type { EntityHandle } from "@phenylene/sync-client";
import {
  isDeleteResultUnknownError,
  isFollowUpPullError,
  isPushResultUnknownError,
  isPushResultWriteUnknownError,
  isRequestTimeoutError,
} from "@phenylene/sync-client";
import type {
  EntityNameOf,
  GeneralTypeMap,
  LocalEntityInfo,
  LocalStateOf,
  PhenylError,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import { usePhenylClient } from "./context.js";
import type { PhenylReactClient } from "./types.js";
import {
  shallowEqual,
  shallowEqualArrays,
  useStoreSelector,
} from "./use-store-selector.js";

export type UseEntityResult<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = {
  /** The local entity (`head ?? origin`), undefined when not followed. */
  data: ResponseEntityOf<TM, EN> | undefined;
  /** The entity's sync info, undefined when not followed. */
  info: LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined;
  isFollowed: boolean;
  /** Whether there are local commits not yet confirmed by the server. */
  hasPendingCommits: boolean;
  /** Commits locally (applied synchronously). Stable per entity. */
  commit(operation: GeneralUpdateOperation): Promise<void>;
  /** Pushes the pending commits. Stable per entity. */
  push(): Promise<void>;
  /** Pulls the entity from the server. Stable per entity. */
  pull(): Promise<void>;
  /** Follows `entity` (must have this id). Stable per entity. */
  follow(entity: ResponseEntityOf<TM, EN>, versionId: string): Promise<void>;
  /** The client's handle on the entity, undefined when `id` is null / undefined. */
  handle: EntityHandle<TM, EN> | undefined;
};

type EntityActions = Pick<
  UseEntityResult<any, any>,
  "commit" | "push" | "pull" | "follow"
>;

const noopSubscribe = () => () => {};
const getUndefined = () => undefined;

function missingId(): Promise<never> {
  return Promise.reject(
    new Error("useEntity: no id (the hook was given null / undefined).")
  );
}
const MISSING_ID_ACTIONS: EntityActions = Object.freeze({
  commit: missingId,
  push: missingId,
  pull: missingId,
  follow: missingId,
});

/**
 * Subscribes to one entity of the LocalState. Renders again only when this
 * entity's info changes (not on writes to other entities or other parts of
 * the state). Never fetches: follow / pull the entity explicitly (e.g. with
 * `useQuery`). `id` may be null / undefined (nothing is subscribed; the
 * actions reject).
 */
export function useEntity<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(entityName: EN, id: string | null | undefined): UseEntityResult<TM, EN> {
  const client = usePhenylClient<PhenylReactClient<TM>>();
  const handle = useMemo(
    () => (id == null ? undefined : client.entity(entityName, id)),
    [client, entityName, id]
  );
  const [subscribe, getSnapshot, actions] = useMemo((): [
    (listener: () => void) => () => void,
    () => LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined,
    EntityActions,
  ] => {
    if (!handle) return [noopSubscribe, getUndefined, MISSING_ID_ACTIONS];
    return [
      (listener) => handle.subscribe(listener),
      () => handle.info(),
      {
        commit: (operation) => handle.commit(operation),
        push: () => handle.push(),
        pull: () => handle.pull(),
        follow: (entity, versionId) => handle.follow(entity, versionId),
      },
    ];
  }, [handle]);
  const info = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(
    () => ({
      data: info ? (info.head ?? info.origin) : undefined,
      info,
      isFollowed: info !== undefined,
      hasPendingCommits: info !== undefined && info.commits.length > 0,
      ...actions,
      handle,
    }),
    [info, actions, handle]
  );
}

function useClientStore<TM extends GeneralTypeMap>() {
  const client = usePhenylClient<PhenylReactClient<TM>>();
  const subscribe = useMemo(
    () => (listener: () => void) => client.subscribe(listener),
    [client]
  );
  return { client, subscribe };
}

/**
 * Subscribes to a selection of the LocalState. Renders again only when the
 * selection changes (`isEqual`, default `Object.is`). `selector` may be an
 * inline function; return parts of the state (stable references) or pass an
 * `isEqual` such as `shallowEqual` when it builds new objects.
 */
export function useSelector<TM extends GeneralTypeMap, T>(
  selector: (state: LocalStateOf<TM>) => T,
  isEqual?: (a: T, b: T) => boolean
): T {
  const { client, subscribe } = useClientStore<TM>();
  return useStoreSelector(client, subscribe, selector, isEqual);
}

const EMPTY: readonly never[] = Object.freeze([]);

/**
 * Subscribes to several entities of `entityName`:
 * - with `ids`: one item per id, in that order (`undefined` for an id not
 *   followed);
 * - without `ids`: every followed entity of `entityName` (state order).
 *
 * The array keeps its reference while none of its items changed
 * (structural sharing); `ids` may be an inline array.
 */
export function useEntities<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(entityName: EN): readonly ResponseEntityOf<TM, EN>[];
export function useEntities<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(
  entityName: EN,
  ids: readonly string[]
): readonly (ResponseEntityOf<TM, EN> | undefined)[];
export function useEntities<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(
  entityName: EN,
  ids?: readonly string[]
): readonly (ResponseEntityOf<TM, EN> | undefined)[] {
  const idsKey = ids ? JSON.stringify(ids) : undefined;
  const selector = useCallback(
    (state: LocalStateOf<TM>) => {
      const byId = state.entities[entityName] as
        Record<string, LocalEntityInfo<ResponseEntityOf<TM, EN>>> | undefined;
      const list: string[] | undefined =
        idsKey === undefined ? undefined : JSON.parse(idsKey);
      if (!byId) {
        return list && list.length > 0 ? list.map(() => undefined) : EMPTY;
      }
      const infos = list
        ? list.map((id) =>
            Object.prototype.hasOwnProperty.call(byId, id)
              ? byId[id]
              : undefined
          )
        : Object.values(byId);
      const result = infos.map((info) =>
        info ? (info.head ?? info.origin) : undefined
      );
      return result.length === 0 ? EMPTY : result;
    },
    [entityName, idsKey]
  );
  return useSelector<TM, readonly (ResponseEntityOf<TM, EN> | undefined)[]>(
    selector,
    shallowEqualArrays
  );
}

/** The session of the LocalState (`null` when logged out). */
export function useSession<TM extends GeneralTypeMap>(): NonNullable<
  LocalStateOf<TM>["session"]
> | null {
  return useSelector<TM, NonNullable<LocalStateOf<TM>["session"]> | null>(
    selectSession
  );
}
function selectSession(state: LocalStateOf<any>) {
  return state.session ?? null;
}

/**
 * The kind of `state.error` (by the error predicates of `@phenylene/sync-client`:
 * `isFollowUpPullError` etc., which test the message prefixes):
 * - `"followUpPull"`: the push succeeded but the pull after it failed
 *   (`FOLLOW_UP_PULL_ERROR_PREFIX`). Pull; do not re-commit.
 * - `"pushResultWriteUnknown"`: the push succeeded but whether its result
 *   was written is unknown (`PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`). Do
 *   not re-commit.
 * - `"pushResultUnknown"`: the push timed out, or the server answered
 *   without telling whether it applied it (or a push was refused because
 *   of such a push), and the server may have applied it
 *   (`PUSH_RESULT_UNKNOWN_ERROR_PREFIX`). The commits are kept and are not
 *   pushed until its result is known (its response, or a pull that shows
 *   it was not applied), `useResolveUnknown` or a new follow. Do not
 *   re-commit.
 * - `"deleteResultUnknown"`: the same for a delete
 *   (`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`).
 * - `"timeout"`: a request (e.g. a pull) timed out
 *   (`REQUEST_TIMEOUT_ERROR_PREFIX`); it may be retried. A timed-out pull
 *   rejects and is not recorded in `state.error`, so `useSyncStatus` never
 *   reports it: only `syncErrorKind(error)` of a rejection (e.g.
 *   `useQuery`'s `error`) does. (Timed-out pushes / deletes are
 *   `pushResultUnknown` / `deleteResultUnknown`.)
 * - `"other"`: any other error (e.g. a failed push: its commits are kept,
 *   push again).
 */
export type SyncErrorKind =
  | "followUpPull"
  | "pushResultWriteUnknown"
  | "pushResultUnknown"
  | "deleteResultUnknown"
  | "timeout"
  | "other";

// The client's error predicates (by the message prefixes it exports).
const ERROR_KINDS: [(error: unknown) => boolean, SyncErrorKind][] = [
  [isFollowUpPullError, "followUpPull"],
  [isPushResultWriteUnknownError, "pushResultWriteUnknown"],
  [isPushResultUnknownError, "pushResultUnknown"],
  [isDeleteResultUnknownError, "deleteResultUnknown"],
  [isRequestTimeoutError, "timeout"],
];

export type SyncStatus = {
  /**
   * Local commits not yet confirmed by the server: of the entity (with
   * `entityName` and `id`), of every entity of `entityName`, or of all.
   */
  pendingCommits: number;
  /** Entries of `unreachedCommits` (same scope as `pendingCommits`). */
  unreachedCommits: number;
  /**
   * In-flight network requests of the whole client (`network.requests`).
   * Requests are tagged, not attributed to entities, so this is global.
   */
  requests: number;
  isSyncing: boolean;
  isOnline: boolean;
  /**
   * `state.error`: global even when scoped by `entityName` / `id` (the
   * LocalState keeps a single error, overwritten by the latest failure of
   * any operation).
   */
  error: PhenylError | undefined;
  /** `syncErrorKind(state.error)`; never `"timeout"` (see `SyncErrorKind`). */
  errorKind: SyncErrorKind | undefined;
  /**
   * True when the error says that the push itself succeeded
   * (`followUpPull` / `pushResultWriteUnknown`).
   */
  pushSucceeded: boolean;
  /**
   * True when the operations must not be committed again because the
   * server applied, or may have applied, them (`pushSucceeded`, or
   * `pushResultUnknown`): re-committing could apply them twice. Read from
   * the single `state.error`: a later failure of another operation
   * overwrites it and this goes back to false, so false does not mean
   * "re-committing is safe" (push the kept commits, never re-commit).
   */
  mustNotRecommit: boolean;
};

export function syncErrorKind(error: unknown): SyncErrorKind | undefined {
  if (error == null) return undefined;
  for (const [is, kind] of ERROR_KINDS) {
    if (is(error)) return kind;
  }
  return "other";
}

/**
 * The sync status of the client (no argument), of an entity name, or of one
 * entity (`entityName` and `id`). An `id` requires an `entityName` (ids are
 * unique per entity name only). `id: null` means no entity (as with
 * `useEntity`): nothing is counted, `requests` / `error` are still global.
 */
export function useSyncStatus(): SyncStatus;
export function useSyncStatus<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(entityName: EN, id?: string | null): SyncStatus;
export function useSyncStatus<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(entityName?: EN, id?: string | null): SyncStatus {
  if (entityName === undefined && id != null) {
    throw new Error(
      "useSyncStatus: an id needs an entity name (useSyncStatus(entityName, id))."
    );
  }
  const selector = useCallback(
    (state: LocalStateOf<TM>): SyncStatus => {
      let pendingCommits = 0;
      const countEntities = (
        byId: Record<string, LocalEntityInfo<any>> | undefined
      ) => {
        if (!byId || id === null) return;
        if (id !== undefined) {
          if (Object.prototype.hasOwnProperty.call(byId, id)) {
            pendingCommits += byId[id].commits.length;
          }
          return;
        }
        for (const key of Object.keys(byId)) {
          pendingCommits += byId[key].commits.length;
        }
      };
      const entities = state.entities as Record<
        string,
        Record<string, LocalEntityInfo<any>> | undefined
      >;
      if (entityName !== undefined) countEntities(entities[entityName]);
      else
        for (const name of Object.keys(entities)) countEntities(entities[name]);
      const unreachedCommits = state.unreachedCommits.filter(
        (u) =>
          id !== null &&
          (entityName === undefined || u.entityName === entityName) &&
          (id === undefined || u.id === id)
      ).length;
      const requests = state.network.requests.length;
      const errorKind = syncErrorKind(state.error);
      const pushSucceeded =
        errorKind === "followUpPull" || errorKind === "pushResultWriteUnknown";
      return {
        pendingCommits,
        unreachedCommits,
        requests,
        isSyncing: requests > 0,
        isOnline: state.network.isOnline,
        error: state.error,
        errorKind,
        pushSucceeded,
        mustNotRecommit: pushSucceeded || errorKind === "pushResultUnknown",
      };
    },
    [entityName, id]
  );
  return useSelector<TM, SyncStatus>(selector, shallowEqual);
}
