import { entityKey, fromEntityKey } from "./keyed-queue.js";
import { writeResultOf } from "@phenylene/utils";
import {
  isDeleteResultUnknownError,
  isFollowUpPullError,
  isPushResultUnknownError,
  isPushResultWriteUnknownError,
  isRequestTimeoutError,
  isServerError,
  isUnknownServerFailure,
} from "./settle.js";
import { reportListenerError } from "./store.js";

/**
 * The kinds of sync conflicts (ADR-0015). Each is a notification about one
 * entity; none is resolved by the library (no last-write-wins): the server
 * applies operations in the order it receives them, and the application
 * decides what to do (`SyncResolution`).
 *
 * - `samePath`: local operations and concurrent operations of others touched
 *   overlapping document paths (`paths`). From a push (`source: "push"`):
 *   the server applied the pushed operations after the others' (already
 *   done). From a pull / VersionDiff (`"pull"` / `"patch"`): commits not
 *   sent yet will be applied after the others' when pushed.
 * - `deleted`: the server answered NotFound for a followed entity (push,
 *   pull or delete): it was deleted on the server; local commits cannot be
 *   pushed.
 * - `unauthorized`: the server refused the request (Unauthorized /
 *   Forbidden). `reason`: `"unauthenticated"` (Unauthorized: no session,
 *   an expired session, or an `authorize` that returned false, which the
 *   server answers with Unauthorized) or `"forbidden"` (a definition threw
 *   a Forbidden error). The commits are kept.
 * - `invalid`: the server's validation refused the push ("Validation
 *   Failed. " message, whatever its type, or another BadRequest that the
 *   server marked as not applied). The commits are kept; pushing them again
 *   fails again.
 * - `unknown`: whether the server applied a push / delete is unknown, or a
 *   pull that the LocalState needs failed (`reason`).
 */
export type SyncConflictKind =
  "samePath" | "deleted" | "unauthorized" | "invalid" | "unknown";

/**
 * A `SyncConflictKind`, or `rebased`: the server had operations of others
 * that the local ones were rebased over (or will be) without touching the
 * same paths. Informational only: never kept as a conflict.
 */
export type SyncEventKind = SyncConflictKind | "rebased";

/** See `SyncConflictKind` (`unauthorized`). */
export type UnauthorizedReason = "unauthenticated" | "forbidden";

/**
 * See `SyncConflictKind` (`unknown`):
 * - `pushResult` / `deleteResult`: the result of a push / delete is unknown
 *   (ADR-0009: timed out, answered without telling, or refused because of
 *   such a push);
 * - `pushResultWrite`: a push was applied but whether its result was
 *   written to the LocalState is unknown;
 * - `followUpPull`: a push was applied, the pull that follows it failed;
 * - `pullTimeout`: a pull timed out.
 */
export type UnknownReason =
  | "pushResult"
  | "deleteResult"
  | "pushResultWrite"
  | "followUpPull"
  | "pullTimeout";

/**
 * What the application may do about a conflict (the helpers are on the
 * clients, see ADR-0015):
 * - `keepLocal`: push the local commits as they are (the server applies
 *   them after the others' operations);
 * - `discardLocal`: drop the local commits and take the server's state
 *   (re-follow the confirmed origin, then pull);
 * - `retryPush`: push again (e.g. after logging in again; an unknown
 *   result is given up first only with `acceptDoubleApply`);
 * - `resolveUnknown`: `resolveUnknown(entity, "retry" | "discard")`;
 * - `pull`: pull the entity;
 * - `unfollow`: stop following the entity (it is gone);
 * - `reauthenticate`: log in again (then `retry`);
 * - `dismiss`: forget the notification (`dismissConflict`).
 */
export type SyncResolution =
  | "keepLocal"
  | "discardLocal"
  | "retryPush"
  | "resolveUnknown"
  | "pull"
  | "unfollow"
  | "reauthenticate"
  | "dismiss";

/**
 * The error of a conflict, reduced to what is safe to show or log: no
 * stack and no `detail` (an application's error detail may carry data).
 */
export type SyncErrorSummary = {
  type?: string;
  at?: string;
  message: string;
  /** The server's `detail.writeResult` mark (ADR-0009), when present. */
  writeResult?: "notApplied" | "unknown";
};

/** A sync event about one entity (`onSyncEvent`). */
export type SyncEvent = {
  kind: SyncEventKind;
  entityName: string;
  id: string;
  /** The operation that observed it. */
  source: "push" | "pull" | "patch" | "delete";
  /** The network request tag (`state.error.actionTag`), when there is one. */
  tag?: string;
  /** `samePath`: the overlapping paths of both sides (dot notation, sorted). */
  paths?: string[];
  /** `unauthorized` / `unknown`: see `UnauthorizedReason` / `UnknownReason`. */
  reason?: UnauthorizedReason | UnknownReason;
  /** The error that caused it, sanitized (`SyncErrorSummary`). */
  error?: SyncErrorSummary;
  /** Suggested resolutions, the most usual first. */
  resolutions: SyncResolution[];
};

/** A conflict kept until it no longer holds or is dismissed. */
export type SyncConflict = SyncEvent & { kind: SyncConflictKind };

/** What `classifySyncFailure` found. */
export type SyncFailureClass =
  | { kind: "deleted" }
  | { kind: "invalid" }
  | { kind: "unauthorized"; reason: UnauthorizedReason }
  | { kind: "unknown"; reason: UnknownReason };

const VALIDATION_FAILED_PREFIX = "Validation Failed.";

/**
 * Classifies the error of a failed push / pull / delete (the error the
 * request rejected with, or an outcome's `error`; `state.error` works too
 * but has lost the server's `detail`), in this order:
 *
 * 1. result unknown (ADR-0009): the result-unknown errors of the engine
 *    (`isPushResultUnknownError`, `isDeleteResultUnknownError`,
 *    `isPushResultWriteUnknownError`, `isFollowUpPullError`, a timed-out
 *    pull) and a raw server error that leaves the result unknown (marked
 *    "unknown", or an unmarked InternalServer): `unknown`;
 * 2. a server error whose message starts with "Validation Failed." (the
 *    server's validation, whatever the error type): `invalid`;
 * 3. NotFound: `deleted`;
 * 4. Unauthorized / Forbidden: `unauthorized`;
 * 5. another BadRequest: `invalid`;
 * 6. anything else (a network failure, an InternalServer error proven not
 *    applied, a client-side error): `undefined`, not a conflict.
 *
 * Only errors the server sent (`at: "server"`) are classified by type: a
 * client-side error of the same type proves nothing about the server.
 */
export function classifySyncFailure(
  error: unknown,
  source: "push" | "pull" | "delete" = "push"
): SyncFailureClass | undefined {
  if (isPushResultUnknownError(error)) return unknown("pushResult");
  if (isDeleteResultUnknownError(error)) return unknown("deleteResult");
  if (isPushResultWriteUnknownError(error)) return unknown("pushResultWrite");
  if (isFollowUpPullError(error)) return unknown("followUpPull");
  if (isRequestTimeoutError(error)) return unknown("pullTimeout");
  if (!isServerError(error)) return undefined;
  if (isUnknownServerFailure(error) && source !== "pull") {
    return unknown(source === "delete" ? "deleteResult" : "pushResult");
  }
  const { type, message } = error as { type: string; message?: unknown };
  if (
    typeof message === "string" &&
    message.startsWith(VALIDATION_FAILED_PREFIX)
  ) {
    return { kind: "invalid" };
  }
  switch (type) {
    case "NotFound":
      return { kind: "deleted" };
    case "Unauthorized":
      return { kind: "unauthorized", reason: "unauthenticated" };
    case "Forbidden":
      return { kind: "unauthorized", reason: "forbidden" };
    case "BadRequest":
      return { kind: "invalid" };
    default:
      return undefined;
  }
}

function unknown(reason: UnknownReason): SyncFailureClass {
  return { kind: "unknown", reason };
}

/** The resolutions suggested for an event (`SyncEvent.resolutions`). */
export function resolutionsOf(
  kind: SyncEventKind,
  source: SyncEvent["source"],
  reason?: SyncEvent["reason"]
): SyncResolution[] {
  switch (kind) {
    case "rebased":
      return [];
    case "samePath":
      // From a push, the server has applied the local operations already
      // (`rebaseEvent` also suggests keepLocal / discardLocal when commits
      // still to push are involved).
      return source === "push"
        ? ["dismiss"]
        : ["keepLocal", "discardLocal", "dismiss"];
    case "deleted":
      return ["unfollow", "dismiss"];
    case "unauthorized":
      // A refused pull changes nothing local: pull again (once logged in
      // again), or stop following what may not be read.
      if (source === "pull") {
        return reason === "unauthenticated"
          ? ["reauthenticate", "pull", "dismiss"]
          : ["unfollow", "dismiss"];
      }
      return reason === "unauthenticated"
        ? ["reauthenticate", "retryPush", "discardLocal", "dismiss"]
        : ["discardLocal", "retryPush", "dismiss"];
    case "invalid":
      return source === "pull"
        ? ["pull", "dismiss"]
        : ["discardLocal", "dismiss"];
    case "unknown":
      return reason === "pushResult" || reason === "deleteResult"
        ? ["resolveUnknown", "dismiss"]
        : ["pull", "dismiss"];
  }
}

/**
 * `SyncErrorSummary` of an error; `undefined` for none. Total: an error
 * that cannot be read (a null-prototype object, a getter that throws)
 * gives what could be read, and never throws.
 */
export function summarizeSyncError(
  error: unknown
): SyncErrorSummary | undefined {
  if (error == null) return undefined;
  if (typeof error !== "object") return { message: safeString(error) };
  const e = error as { type?: unknown; at?: unknown; message?: unknown };
  const message = read(() => e.message);
  const summary: SyncErrorSummary = {
    message: typeof message === "string" ? message : safeString(error),
  };
  const type = read(() => e.type);
  if (typeof type === "string") summary.type = type;
  const at = read(() => e.at);
  if (typeof at === "string") summary.at = at;
  const mark = read(() => writeResultOf(error));
  if (mark !== undefined) summary.writeResult = mark;
  return summary;
}

function read<T>(get: () => T): T | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "unreadable error";
  }
}

/** The event of a failure, or `undefined` when it is not a conflict. */
export function failureEvent(
  entityName: string,
  id: string,
  source: "push" | "pull" | "delete",
  error: unknown,
  tag?: string
): SyncConflict | undefined {
  let found: SyncFailureClass | undefined;
  try {
    found = classifySyncFailure(error, source);
  } catch {
    // An error that cannot be read (e.g. a getter that throws).
    return undefined;
  }
  if (found === undefined) return undefined;
  const reason = "reason" in found ? found.reason : undefined;
  return withoutUndefined({
    kind: found.kind,
    entityName,
    id,
    source,
    tag,
    reason,
    error: summarizeSyncError(error),
    resolutions: resolutionsOf(found.kind, source, reason),
  });
}

function withoutUndefined<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

/**
 * An event of `samePath` / `rebased`. `pendingAffected`: the overlap
 * involves commits still to push (always so from a pull or a VersionDiff):
 * `keepLocal` / `discardLocal` are suggested; otherwise (a push the server
 * applied after the others') only `dismiss`.
 */
export function rebaseEvent(
  entityName: string,
  id: string,
  source: SyncEvent["source"],
  found: { kind: "samePath"; paths: string[] } | { kind: "rebased" },
  tag?: string,
  pendingAffected = source !== "push"
): SyncEvent {
  const resolutions: SyncResolution[] =
    found.kind === "rebased"
      ? []
      : pendingAffected
        ? ["keepLocal", "discardLocal", "dismiss"]
        : ["dismiss"];
  return withoutUndefined({
    kind: found.kind,
    entityName,
    id,
    source,
    tag,
    paths: found.kind === "samePath" ? found.paths : undefined,
    resolutions,
  });
}

const EMPTY: readonly SyncConflict[] = Object.freeze([]);

/**
 * The sync events and the current conflicts of one engine (in memory only,
 * not in the LocalState: they are not persisted and change no action, no
 * request and no LocalState; ADR-0015).
 *
 * Changes are queued by the engine (`queue`, `queueClear`) while it computes
 * a write and applied by `flush` right after the write, so that a listener
 * sees the LocalState that goes with the event, and a listener that starts
 * another operation does not run between the engine's read and its write.
 *
 * One conflict per entity and slot is kept (the latest; `slotOf`): per
 * kind, and for `unauthorized` / `invalid` / `unknown` per side too (a
 * pull's, or a push's / delete's), so that a refused pull neither replaces
 * a refused push's conflict nor lets a later successful pull clear it while
 * the refused commits are still pending. A conflict is
 * removed when the engine finds that it no longer holds (see
 * `SyncEngine`), when the entity's lineage is renewed (follow, unfollow,
 * delete, resolveUnknown, logout, reset), or by `dismiss`.
 */
export class SyncEventHub {
  private listeners = new Set<(event: SyncEvent) => void>();
  private conflictListeners = new Set<() => void>();
  private conflicts = new Map<string, readonly SyncConflict[]>();
  /**
   * `getConflicts` results of several entities (not empty), until the next
   * change (cleared by every change, `put` / `remove` / clear all).
   */
  private snapshots = new Map<string, readonly SyncConflict[]>();
  private pending: (() => boolean)[] = [];

  constructor(
    private readonly onListenerError: (
      error: unknown
    ) => void = reportListenerError,
    /** Sees each event before the listeners (the developer-tool events). */
    private readonly tap?: (event: SyncEvent) => void
  ) {}

  /** Queues an event (and the conflict it is, if any). */
  queue(event: SyncEvent): void {
    this.pending.push(() => {
      const changed = isConflict(event) ? this.put(event) : false;
      this.emit(event);
      return changed;
    });
  }

  /**
   * Queues the removal of the entity's conflicts (`kinds`, or those
   * matching `which`; all of them when neither is given).
   */
  queueClear(
    entityName: string,
    id: string,
    which?: (conflict: SyncConflict) => boolean
  ): void {
    this.pending.push(() => this.remove(entityKey(entityName, id), which));
  }

  /** Queues the removal of every conflict (logout / reset). */
  queueClearAll(): void {
    this.pending.push(() => {
      if (this.conflicts.size === 0) return false;
      this.conflicts.clear();
      this.snapshots.clear();
      return true;
    });
  }

  /** Applies the queued changes and notifies (see the class comment). */
  flush(): void {
    while (this.pending.length > 0) {
      const changes = this.pending;
      this.pending = [];
      let changed = false;
      for (const change of changes) changed = change() || changed;
      if (changed) this.notifyConflicts();
    }
  }

  /** Removes the entity's conflicts now (all, or those matching `which`). */
  dismiss(
    entityName: string,
    id: string,
    which?: (conflict: SyncConflict) => boolean
  ): void {
    if (this.remove(entityKey(entityName, id), which)) this.notifyConflicts();
  }

  onSyncEvent(listener: (event: SyncEvent) => void): () => void {
    const wrapped = (event: SyncEvent) => listener(event);
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
    };
  }

  subscribeConflicts(listener: () => void): () => void {
    const wrapped = () => listener();
    this.conflictListeners.add(wrapped);
    return () => {
      this.conflictListeners.delete(wrapped);
    };
  }

  /**
   * The current conflicts: of one entity, of every entity of a name, or
   * all. The same (frozen) array is returned until they change, as
   * `useSyncExternalStore` needs (also inside an `onSyncEvent` listener:
   * the snapshots are renewed by each change, before its event). No
   * conflict: one shared frozen empty array. Only the lists of several
   * entities are cached, and only when not empty, so the cache holds at
   * most one entry per entity name with conflicts, plus one.
   */
  getConflicts(entityName?: string, id?: string): readonly SyncConflict[] {
    if (entityName !== undefined && id !== undefined) {
      // Already a stable frozen array (`put` / `remove`).
      return this.conflicts.get(entityKey(entityName, id)) ?? EMPTY;
    }
    const cacheKey = entityName === undefined ? "" : "n" + entityName;
    const cached = this.snapshots.get(cacheKey);
    if (cached !== undefined) return cached;
    const all: SyncConflict[] = [];
    for (const [key, list] of this.conflicts) {
      if (
        entityName === undefined ||
        fromEntityKey(key).entityName === entityName
      ) {
        all.push(...list);
      }
    }
    if (all.length === 0) return EMPTY;
    const result = Object.freeze(all);
    this.snapshots.set(cacheKey, result);
    return result;
  }

  private put(conflict: SyncConflict): boolean {
    const key = entityKey(conflict.entityName, conflict.id);
    const slot = slotOf(conflict);
    const others = (this.conflicts.get(key) ?? EMPTY).filter(
      (c) => slotOf(c) !== slot
    );
    this.conflicts.set(
      key,
      Object.freeze([...others, Object.freeze(conflict)])
    );
    this.snapshots.clear();
    return true;
  }

  private remove(
    key: string,
    which?: (conflict: SyncConflict) => boolean
  ): boolean {
    const list = this.conflicts.get(key);
    if (list === undefined) return false;
    const kept = which === undefined ? [] : list.filter((c) => !which(c));
    if (kept.length === list.length) return false;
    if (kept.length === 0) this.conflicts.delete(key);
    else this.conflicts.set(key, Object.freeze(kept));
    this.snapshots.clear();
    return true;
  }

  private emit(event: SyncEvent): void {
    if (this.tap !== undefined) this.call(() => this.tap!(event));
    for (const listener of [...this.listeners]) {
      this.call(() => listener(event));
    }
  }

  private notifyConflicts(): void {
    for (const listener of [...this.conflictListeners]) this.call(listener);
  }

  private call(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      try {
        this.onListenerError(error);
      } catch (reportError) {
        reportListenerError(reportError);
      }
    }
  }
}

/**
 * The slot of a conflict (`SyncEventHub`): its kind, and for a failure
 * that depends on the request (`unauthorized`, `invalid`, `unknown`) the
 * side that observed it: a pull's, or a push's / delete's (both keep local
 * changes pending). `samePath` and `deleted` hold whatever the source.
 */
function slotOf(conflict: SyncConflict): string {
  switch (conflict.kind) {
    case "unauthorized":
    case "invalid":
    case "unknown":
      return conflict.kind + (conflict.source === "pull" ? ":pull" : ":write");
    default:
      return conflict.kind;
  }
}

function isConflict(event: SyncEvent): event is SyncConflict {
  return event.kind !== "rebased";
}
