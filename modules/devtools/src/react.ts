import { useCallback, useMemo, useSyncExternalStore } from "react";
import type {
  EntitySyncView,
  SyncRecorder,
  SyncRecorderExport,
  TimelineEntry,
} from "./recorder.js";

/** What `usePhenylDevtools` returns. */
export type PhenylDevtoolsView = {
  /** The recorder's timeline, oldest first (`getEvents`). */
  events: readonly TimelineEntry[];
  /** The sync state of each followed entity (`getEntities`). */
  entities: readonly EntitySyncView[];
  /** Empties the timeline. */
  clear(): void;
  /** The timeline and state as a JSON value (`format: 1`). */
  exportJSON(): SyncRecorderExport;
};

/**
 * The timeline and per-entity sync state of a recorder
 * (`createSyncRecorder`), for building an in-app debug screen. Re-renders
 * when they change (`useSyncExternalStore`). Uses no DOM API: works on
 * React Native. Create the recorder once, at start (it records only from
 * then on), e.g. next to `createClient`.
 */
export function usePhenylDevtools(recorder: SyncRecorder): PhenylDevtoolsView {
  const subscribe = useCallback(
    (listener: () => void) => recorder.subscribe(listener),
    [recorder]
  );
  const getEvents = useCallback(() => recorder.getEvents(), [recorder]);
  const getEntities = useCallback(() => recorder.getEntities(), [recorder]);
  const events = useSyncExternalStore(subscribe, getEvents, getEvents);
  const entities = useSyncExternalStore(subscribe, getEntities, getEntities);
  return useMemo(
    () => ({
      events,
      entities,
      clear: () => recorder.clear(),
      exportJSON: () => recorder.export(),
    }),
    [events, entities, recorder]
  );
}

export type {
  EntitySyncView,
  SyncRecorder,
  SyncRecorderExport,
  TimelineEntry,
} from "./recorder.js";
