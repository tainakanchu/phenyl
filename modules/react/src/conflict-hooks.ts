import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { SyncConflict } from "@phenylene/sync-client";
import { usePhenylClient } from "./context.js";
import type { AnyPhenylReactClient } from "./types.js";

/** A client that may have the conflict API of ADR-0015. */
type ConflictClient = AnyPhenylReactClient & {
  getConflicts?(entityName?: string, id?: string): readonly SyncConflict[];
  subscribeConflicts?(listener: () => void): () => void;
};

const NO_CONFLICTS: readonly SyncConflict[] = Object.freeze([]);
const noSubscription = () => () => {};

/**
 * The current sync conflicts (ADR-0015) of the client (no argument), of an
 * entity name, or of one entity (`entityName` and `id`; `id: null` means no
 * entity: always empty). Re-renders only when they change (the client
 * returns the same frozen array until then; `useSyncExternalStore` over
 * `subscribeConflicts` / `getConflicts`). With a client that has no
 * conflict API (only the members of `PhenylReactClient`), always empty.
 *
 * Each conflict carries its kind (`samePath`, `deleted`, `unauthorized`,
 * `invalid`, `unknown`), the entity, the overlapping `paths`, the sanitized
 * error and the suggested `resolutions`; the client's `keepLocal`,
 * `discardLocal`, `retryPush`, `resolveUnknown` and `dismissConflict`
 * resolve them. The informational `rebased` event is never a conflict: use
 * the client's `onSyncEvent` for it.
 */
export function useConflicts(
  entityName?: string,
  id?: string | null
): readonly SyncConflict[] {
  if (entityName === undefined && id != null) {
    throw new Error(
      "useConflicts: an id needs an entity name (useConflicts(entityName, id))."
    );
  }
  const client = usePhenylClient() as ConflictClient;
  const subscribe = useMemo(
    () =>
      typeof client.subscribeConflicts === "function"
        ? (listener: () => void) => client.subscribeConflicts!(listener)
        : noSubscription,
    [client]
  );
  const getSnapshot = useCallback(
    () =>
      id === null || typeof client.getConflicts !== "function"
        ? NO_CONFLICTS
        : client.getConflicts(entityName, id),
    [client, entityName, id]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
