import { reportListenerError } from "@phenyl/client";
import type {
  DevtoolsEvent,
  DevtoolsPersistenceEvent,
  DevtoolsSnapshot,
  Persistence,
  RestoreReport,
  SyncConflict,
  SyncEvent,
} from "@phenyl/client";

/**
 * What a recorder needs of a client: `PhenylClient` (`createClient`) and
 * `ReduxPhenylClient` (`createReduxPhenylClient`) both have it. Without
 * `onDevtoolsEvent` (an older client), only the sync events are recorded
 * (`onSyncEvent`).
 */
export interface RecordableClient {
  getState(): any;
  subscribe(listener: () => void): () => void;
  onDevtoolsEvent?(listener: (event: DevtoolsEvent) => void): () => void;
  onSyncEvent?(listener: (event: SyncEvent) => void): () => void;
  getDevtoolsSnapshot?(): DevtoolsSnapshot;
  getConflicts?(entityName?: string, id?: string): readonly SyncConflict[];
  subscribeConflicts?(listener: () => void): () => void;
}

/** A restore of a persisted LocalState (`recordRestore`), without the dropped values. */
export type DevtoolsRestoreEvent = {
  type: "restore";
  status: RestoreReport["status"];
  format: RestoreReport["format"];
  commitsDropped: boolean;
  /**
   * Where the problems were. `problem` (its text may quote an error
   * message about the data) only with `includeData`.
   */
  issues: { path: string; problem?: string; commitsDropped?: true }[];
};

/** Every kind of event a recorder keeps. */
export type RecordedEvent =
  | DevtoolsEvent
  | DevtoolsPersistenceEvent
  | DevtoolsRestoreEvent;

/**
 * One entry of the timeline: the event (sanitized, see `createSyncRecorder`)
 * with its sequence number and time.
 */
export type TimelineEntry = RecordedEvent & {
  /** 1, 2, ... in order of recording (not reset by `clear`). */
  seq: number;
  /** When it was recorded (`now()`, ms). */
  time: number;
  /**
   * `request` `settled` / `timeout`: since `sent`; `operation` `end`:
   * since `start` (ms).
   */
  durationMs?: number;
  /** `operation` `run`: how long it waited in the entity's queue (ms). */
  waitedMs?: number;
};

/** The sync state of one followed entity (`getEntities`). */
export type EntitySyncView = {
  entityName: string;
  id: string;
  versionId: string | null;
  /** Local commits not confirmed by the server yet. */
  commitCount: number;
  /** Their operation ids (ADR-0007). */
  commitIds: string[];
  /** The entity's unreachedCommits entries: how many commits each. */
  unreachedCommitCounts: number[];
  /** A push of the entity is in flight. */
  inFlight: boolean;
  /** Pushes / deletes of unknown result registered for it (ADR-0009). */
  unknownBlocks: DevtoolsSnapshot["unknownBlocks"];
  /** The kinds of its current conflicts (ADR-0015). */
  conflicts: SyncConflict["kind"][];
  /** `includeData` only: the confirmed origin and the head. */
  origin?: unknown;
  head?: unknown;
};

/** The LocalState as a recorder shows it: no session id, bodies only with `includeData`. */
export type SanitizedLocalState = {
  entities: {
    [entityName: string]: {
      [id: string]: Omit<EntitySyncView, "entityName" | "id" | "unknownBlocks" | "conflicts" | "inFlight"> & {
        commits?: unknown[];
      };
    };
  };
  unreachedCommits: { entityName: string; id: string; commitCount: number }[];
  network: { requests: number; isOnline: boolean };
  error?: { type?: string; at?: string; message?: string; actionTag?: string };
  /** Whether there is a session (never its id). */
  hasSession: boolean;
};

/** `export()`: a JSON value of a stable schema (`format: 1`). */
export type SyncRecorderExport = {
  format: 1;
  /** When it was exported (`now()`, ISO string). */
  exportedAt: string;
  limit: number;
  includeData: boolean;
  /** How many entries were dropped from the front (ring buffer). */
  droppedCount: number;
  events: TimelineEntry[];
  entities: EntitySyncView[];
  state: SanitizedLocalState;
  snapshot: DevtoolsSnapshot;
};

export type SyncRecorderOptions = {
  /** How many entries are kept (the oldest are dropped). Default 500. */
  limit?: number;
  /**
   * Keep entity bodies and operations (`data` of the events, origin / head
   * of the entities, commits in the state), copied. Default `false`:
   * only ids, versionIds, counts and sanitized errors. Never session ids.
   */
  includeData?: boolean;
  /** Also record the saves / clears of this persistence (ADR-0014). */
  persistence?: Pick<Persistence, "onDevtoolsEvent">;
  /** Records this restore report first (`recordRestore`). */
  restoreReport?: RestoreReport;
  /** The clock (ms). Default `Date.now`. */
  now?: () => number;
};

export interface SyncRecorder {
  /**
   * The timeline, oldest first. The same frozen array is returned until it
   * changes (`subscribe`), as `useSyncExternalStore` needs.
   */
  getEvents(): readonly TimelineEntry[];
  /**
   * The sync state of every followed entity. The same frozen array until
   * the LocalState, the conflicts or the timeline change.
   */
  getEntities(): readonly EntitySyncView[];
  /** The LocalState, sanitized (see `SanitizedLocalState`). */
  getState(): SanitizedLocalState;
  /**
   * Calls `listener` when the timeline, the LocalState or the conflicts
   * change. Returns the unsubscribe function. An exception of the
   * listener is reported (`reportListenerError`), never thrown to the
   * client.
   */
  subscribe(listener: () => void): () => void;
  /** Empties the timeline (the sequence numbers go on). */
  clear(): void;
  /** The timeline and the current state as a JSON value (`format: 1`). */
  export(): SyncRecorderExport;
  /** Records a restore report (`createPersistedClient`'s `report`). */
  recordRestore(report: RestoreReport): void;
  /** Stops recording (unsubscribes from the client and the persistence). */
  dispose(): void;
  readonly limit: number;
  readonly includeData: boolean;
}

const EMPTY_SNAPSHOT: DevtoolsSnapshot = Object.freeze({
  unknownBlocks: [],
  inFlight: [],
  serverDeduplicates: false,
}) as DevtoolsSnapshot;

/** Pending start times kept at most (requests / operations that never end). */
const MAX_PENDING = 1000;

/**
 * Records what the client's sync engine does (ADR-0016) in a ring buffer:
 * queued operations, requests (with durations), timeouts, lineage
 * renewals, unknown blocks, confirmed ids, outcomes, sync events and, with
 * `persistence`, saves. Works for `createClient` and
 * `createReduxPhenylClient`. Observation only: the engine does the same
 * with or without a recorder.
 *
 * Sanitized: no session id ever; errors as `SyncErrorSummary`; entity
 * bodies and operations only with `includeData` (copied).
 */
export function createSyncRecorder(
  client: RecordableClient,
  options: SyncRecorderOptions = {}
): SyncRecorder {
  const limit = options.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  const includeData = options.includeData === true;
  const now = options.now ?? Date.now;

  let entries: TimelineEntry[] = [];
  let seq = 0;
  let droppedCount = 0;
  let eventsSnapshot: readonly TimelineEntry[] | undefined;
  let entitiesCache:
    | { state: unknown; version: number; value: readonly EntitySyncView[] }
    | undefined;
  /** Bumped on each change that may change `getEntities` besides the state. */
  let version = 0;
  const listeners = new Set<() => void>();
  const requestStarts = new Map<number, number>();
  const operationStarts = new Map<number, number>();

  // Never throws: it runs inside the client's store subscription (a Redux
  // store would throw a subscriber's exception out of the engine's write).
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        reportListenerError(error);
      }
    }
  };

  const record = (event: RecordedEvent) => {
    const time = now();
    const entry = { ...sanitizeEvent(event, includeData), seq: ++seq, time } as TimelineEntry;
    if (event.type === "request") {
      if (event.phase === "sent") {
        remember(requestStarts, event.requestId, time);
      } else {
        const start = requestStarts.get(event.requestId);
        if (start !== undefined) entry.durationMs = time - start;
        if (event.phase === "settled") requestStarts.delete(event.requestId);
      }
    } else if (event.type === "operation") {
      const start = operationStarts.get(event.operationId);
      if (event.phase === "start") {
        remember(operationStarts, event.operationId, time);
      } else if (start !== undefined) {
        if (event.phase === "run") entry.waitedMs = time - start;
        else {
          entry.durationMs = time - start;
          operationStarts.delete(event.operationId);
        }
      }
    }
    entries.push(entry);
    if (entries.length > limit) {
      const excess = entries.length - limit;
      entries.splice(0, excess);
      droppedCount += excess;
    }
    eventsSnapshot = undefined;
    version++;
    notify();
  };

  const unsubscribes: (() => void)[] = [];
  if (typeof client.onDevtoolsEvent === "function") {
    unsubscribes.push(client.onDevtoolsEvent(record));
  } else if (typeof client.onSyncEvent === "function") {
    // An older client: only its sync events.
    unsubscribes.push(
      client.onSyncEvent((event) => record({ type: "sync", event }))
    );
  }
  if (typeof options.persistence?.onDevtoolsEvent === "function") {
    unsubscribes.push(options.persistence.onDevtoolsEvent(record));
  }
  unsubscribes.push(client.subscribe(notify));
  if (typeof client.subscribeConflicts === "function") {
    unsubscribes.push(
      client.subscribeConflicts(() => {
        version++;
        notify();
      })
    );
  }

  const snapshotOf = (): DevtoolsSnapshot =>
    typeof client.getDevtoolsSnapshot === "function"
      ? client.getDevtoolsSnapshot()
      : EMPTY_SNAPSHOT;

  const recorder: SyncRecorder = {
    limit,
    includeData,
    getEvents() {
      eventsSnapshot ??= Object.freeze([...entries]);
      return eventsSnapshot;
    },
    getEntities() {
      const state = client.getState();
      if (
        entitiesCache !== undefined &&
        entitiesCache.state === state &&
        entitiesCache.version === version
      ) {
        return entitiesCache.value;
      }
      const value = Object.freeze(
        entitiesOf(state, snapshotOf(), client, includeData)
      );
      entitiesCache = { state, version, value };
      return value;
    },
    getState() {
      return sanitizeState(client.getState(), includeData);
    },
    subscribe(listener) {
      const wrapped = () => listener();
      listeners.add(wrapped);
      return () => {
        listeners.delete(wrapped);
      };
    },
    clear() {
      if (entries.length === 0) return;
      entries = [];
      eventsSnapshot = undefined;
      version++;
      notify();
    },
    export() {
      return {
        format: 1,
        exportedAt: new Date(now()).toISOString(),
        limit,
        includeData,
        droppedCount,
        events: entries.map((entry) => ({ ...entry })),
        entities: recorder.getEntities().map((entity) => ({ ...entity })),
        state: recorder.getState(),
        snapshot: snapshotOf(),
      };
    },
    recordRestore(report) {
      record(restoreEventOf(report, includeData));
    },
    dispose() {
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
    },
  };
  if (options.restoreReport !== undefined) {
    recorder.recordRestore(options.restoreReport);
  }
  return recorder;
}

function remember(map: Map<number, number>, key: number, time: number) {
  map.set(key, time);
  if (map.size > MAX_PENDING) {
    map.delete(map.keys().next().value as number);
  }
}

/** The event without what must not be kept (see `createSyncRecorder`). */
export function sanitizeEvent(
  event: RecordedEvent,
  includeData: boolean
): RecordedEvent {
  if (event.type === "request") {
    const { data, ...rest } = event;
    const copy: typeof event = { ...rest };
    if (rest.operationIds) copy.operationIds = [...rest.operationIds];
    if (rest.result) copy.result = copyJSON(rest.result) as typeof rest.result;
    if (rest.error) copy.error = { ...rest.error };
    if (includeData && data !== undefined) copy.data = copyJSON(data);
    return copy;
  }
  if (event.type === "sync") {
    // Already sanitized by the engine (`SyncErrorSummary`); copied.
    return { type: "sync", event: copyJSON(event.event) as SyncEvent };
  }
  return copyJSON(event) as RecordedEvent;
}

function restoreEventOf(
  report: RestoreReport,
  includeData: boolean
): DevtoolsRestoreEvent {
  // `dropped` may hold entity data and the session: never recorded.
  return {
    type: "restore",
    status: report.status,
    format: report.format,
    commitsDropped: report.commitsDropped,
    issues: report.issues.map((issue) => ({
      path: issue.path,
      ...(includeData ? { problem: issue.problem } : {}),
      ...(issue.commitsDropped ? { commitsDropped: true as const } : {}),
    })),
  };
}

/** A JSON copy (`undefined` for a value JSON cannot hold). */
function copyJSON(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return "[not serializable]";
  }
}

function entitiesOf(
  state: any,
  snapshot: DevtoolsSnapshot,
  client: RecordableClient,
  includeData: boolean
): EntitySyncView[] {
  const views: EntitySyncView[] = [];
  const entities = state?.entities ?? {};
  for (const entityName of Object.keys(entities)) {
    for (const id of Object.keys(entities[entityName] ?? {})) {
      const info = entities[entityName][id];
      const view: EntitySyncView = {
        entityName,
        id,
        ...infoView(info, includeData),
        unreachedCommitCounts: (state.unreachedCommits ?? [])
          .filter((u: any) => u.entityName === entityName && u.id === id)
          .map((u: any) => u.commitCount),
        inFlight: snapshot.inFlight.some(
          (f) => f.entityName === entityName && f.id === id
        ),
        unknownBlocks: snapshot.unknownBlocks.filter(
          (b) => b.entityName === entityName && b.id === id
        ),
        conflicts:
          typeof client.getConflicts === "function"
            ? client.getConflicts(entityName, id).map((c) => c.kind)
            : [],
      };
      views.push(view);
    }
  }
  return views;
}

function infoView(info: any, includeData: boolean) {
  const view: {
    versionId: string | null;
    commitCount: number;
    commitIds: string[];
    origin?: unknown;
    head?: unknown;
  } = {
    versionId: typeof info?.versionId === "string" ? info.versionId : null,
    commitCount: Array.isArray(info?.commits) ? info.commits.length : 0,
    commitIds: Array.isArray(info?.commitIds) ? [...info.commitIds] : [],
  };
  if (includeData) {
    view.origin = copyJSON(info?.origin);
    view.head = copyJSON(info?.head);
  }
  return view;
}

/** See `SanitizedLocalState`. */
export function sanitizeState(
  state: any,
  includeData: boolean
): SanitizedLocalState {
  const entities: SanitizedLocalState["entities"] = {};
  for (const entityName of Object.keys(state?.entities ?? {})) {
    const byId: SanitizedLocalState["entities"][string] = {};
    for (const id of Object.keys(state.entities[entityName] ?? {})) {
      const info = state.entities[entityName][id];
      const { versionId, commitCount, commitIds, origin, head } = infoView(
        info,
        includeData
      );
      const unreached = (state.unreachedCommits ?? [])
        .filter((u: any) => u.entityName === entityName && u.id === id)
        .map((u: any) => u.commitCount);
      byId[id] = {
        versionId,
        commitCount,
        commitIds,
        unreachedCommitCounts: unreached,
        ...(includeData
          ? { origin, head, commits: copyJSON(info?.commits) as unknown[] }
          : {}),
      };
    }
    entities[entityName] = byId;
  }
  const error = state?.error;
  return {
    entities,
    unreachedCommits: (state?.unreachedCommits ?? []).map((u: any) => ({
      entityName: u.entityName,
      id: u.id,
      commitCount: u.commitCount,
    })),
    network: {
      requests: state?.network?.requests?.length ?? 0,
      isOnline: state?.network?.isOnline !== false,
    },
    ...(error
      ? {
          error: pick(error, ["type", "at", "message", "actionTag"]),
        }
      : {}),
    hasSession: state?.session != null,
  };
}

function pick(value: any, keys: string[]) {
  const out: any = {};
  for (const key of keys) {
    if (typeof value[key] === "string") out[key] = value[key];
  }
  return out;
}
