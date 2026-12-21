/**
 * Persistence of the LocalState across restarts of the application
 * (ADR-0014): which part of the LocalState is durable, a versioned snapshot
 * format, a validating restore, and a throttled saver over a storage
 * adapter.
 *
 * Durable: `entities` (origin, versionId, commits, commitIds; `head` is
 * recomputed on restore), `unreachedCommits`, and `session` when the
 * application opts in. Per-process (never saved, reset on restore):
 * `network.requests` (tags of requests of a process that is gone),
 * `network.isOnline` (re-detected by the application), `error` (it names a
 * request of that process), and every in-memory record of the engine
 * (lineages, confirmed operation ids, unknown pushes, the deduplication
 * proof).
 */
import { update } from "sp2";
import { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import { createInitialState } from "./initial-state.js";
import { reportListenerError, Store } from "./store.js";
import { summarizeSyncError } from "./sync-events.js";
import { DevtoolsPersistenceEvent } from "./devtools-events.js";

/** The current snapshot format (`PersistedLocalState.format`). */
export const PERSISTED_STATE_FORMAT = 1;

/**
 * The durable part of a LocalState, as saved by `toPersistedState`.
 * `head` is not saved (recomputed from `origin` and `commits` on restore).
 * `session` is present only when it was saved (`session: true`).
 */
export type PersistedLocalStateBody = {
  entities: Record<
    string,
    Record<
      string,
      {
        origin: unknown;
        versionId: string | null;
        commits: unknown[];
        commitIds?: string[];
      }
    >
  >;
  unreachedCommits: unknown[];
  session?: unknown;
};

/** A snapshot of the LocalState (`toPersistedState`). JSON-serializable when the entities are. */
export type PersistedLocalState = {
  format: typeof PERSISTED_STATE_FORMAT;
  state: PersistedLocalStateBody;
};

export type ToPersistedStateOptions = {
  /**
   * Whether the session (`state.session`, whose `id` authenticates every
   * request) is saved. Required: saving it keeps the user logged in across
   * restarts, but puts a bearer credential in the storage (readable by
   * whoever can read that storage, and kept until it expires on the
   * server). Without it, the restored client sends requests without a
   * session until the application logs in again (`setSession` / `login`);
   * the restored commits are kept and can be pushed then.
   */
  session: boolean;
};

function hasOwn(o: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/**
 * The snapshot to save: the durable part of `state` (see the module
 * comment). Pure; the parts of `state` are shared, not copied.
 */
export function toPersistedState<TM extends GeneralTypeMap>(
  state: LocalStateOf<TM>,
  options: ToPersistedStateOptions
): PersistedLocalState {
  const entities: PersistedLocalStateBody["entities"] = {};
  for (const entityName of Object.keys(state.entities)) {
    const byId = (state.entities as Record<string, Record<string, any>>)[
      entityName
    ];
    const saved: PersistedLocalStateBody["entities"][string] = {};
    for (const id of Object.keys(byId)) {
      const info = byId[id];
      const entry: PersistedLocalStateBody["entities"][string][string] = {
        origin: info.origin,
        versionId: info.versionId,
        commits: info.commits,
      };
      if (info.commitIds !== undefined) entry.commitIds = info.commitIds;
      defineOwn(saved, id, entry);
    }
    defineOwn(entities, entityName, saved);
  }
  const body: PersistedLocalStateBody = {
    entities,
    unreachedCommits: state.unreachedCommits,
  };
  if (options.session && state.session !== undefined) {
    body.session = state.session;
  }
  return { format: PERSISTED_STATE_FORMAT, state: body };
}

/** One problem found by `restoreLocalState`. */
export type RestoreIssue = {
  /** Where, e.g. `state.entities.memo.m1.commitIds`. */
  path: string;
  /** What was wrong and what was done. */
  problem: string;
  /**
   * The input value that was dropped (an entity info, an unreached-commit
   * entry, the session, or `{ commits, commitIds? }`: the commits dropped
   * from an entity, from the first one that cannot be applied), so that the
   * application can salvage it. May hold entity data and, for the session,
   * its id (a credential): do not log it blindly.
   */
  dropped?: unknown;
  /** `true` when local commits were dropped with it (they are not in `state`). */
  commitsDropped?: true;
};

export type RestoreReport = {
  /**
   * - `"empty"`: no snapshot (`null` / `undefined`): the initial state.
   * - `"restored"`: every durable part was restored as saved.
   * - `"repaired"`: restored, but some parts were dropped or repaired
   *   (`issues`).
   * - `"rejected"`: the input is not a snapshot this version can read
   *   (not an object, an unknown or newer `format`, a body of the wrong
   *   shape): the initial state.
   */
  status: "empty" | "restored" | "repaired" | "rejected";
  /**
   * The format read: `1` (`toPersistedState`), `0` (a whole LocalState
   * without envelope, e.g. the `state.phenyl` saved by redux-persist before
   * this format existed), or `null` (nothing read).
   */
  format: 0 | 1 | null;
  issues: RestoreIssue[];
  /**
   * Whether local commits were dropped (some issue has `commitsDropped`):
   * the only copy of those changes is then in `issues[].dropped` and in the
   * stored snapshot. `createPersistedClient` does not rewrite the snapshot
   * at start in that case (unless `rewriteRepaired`).
   */
  commitsDropped: boolean;
};

export type RestoreResult<TM extends GeneralTypeMap> = {
  state: LocalStateOf<TM>;
  report: RestoreReport;
};

export type RestoreOptions = {
  /**
   * Whether a session found in the snapshot is restored (default `true`).
   * `false` drops it (e.g. the application stopped persisting sessions, or
   * reads a whole LocalState saved with its session).
   */
  session?: boolean;
};

/**
 * The LocalState to start from, read from a snapshot (`toPersistedState`,
 * or a whole LocalState of format 0). Pure, and never throws: input it
 * cannot read gives the initial state and a report.
 *
 * - Per-process parts are reset: `network.requests` is empty,
 *   `network.isOnline` is `true` (the application re-detects it and calls
 *   `offline()`), `error` is absent.
 * - Each entity info is validated: `origin` a plain object (with no `id`
 *   other than its key), `versionId` a string, `null` or missing (kept as
 *   `undefined`), `commits` an array. Otherwise (or when `origin` cannot be
 *   compared, see `isComparable`) the info is dropped
 *   (reported with the value). Commits are kept as they are (never
 *   rewritten: a resend is compared with what the server recorded).
 * - `head` is recomputed from `origin` and `commits` (a saved `head` is not
 *   trusted). The longest prefix of commits that are plain objects and can
 *   be applied in order is kept: from the first one that cannot (e.g. a
 *   RegExp turned into `{}` by a JSON storage, or one that gives a head
 *   sp2 cannot compare, such as `{ valueOf: false }`), the commits and their
 *   `commitIds` are dropped and reported (`dropped: { commits, commitIds? }`,
 *   `commitsDropped`).
 * - `commitIds` are kept (cut to the kept commits) when they are strings,
 *   unique and as many as the saved commits; otherwise they are dropped
 *   (the engine then assigns legacy ids
 *   when it reads the entity, and pushes of its commits carry no operation
 *   ids: a resend to a deduplicating server is not recognized, H7).
 * - `unreachedCommits` entries of the wrong shape are dropped (the commits
 *   stay in their entity and are pushed by `resume`).
 * - A session without a string `id` is dropped.
 * - Unknown keys (of the envelope, the body, an entity info) are ignored:
 *   later versions add fields within format 1 only when older readers may
 *   ignore them; a change that may not be ignored gets a new `format`,
 *   which this version rejects.
 */
export function restoreLocalState<TM extends GeneralTypeMap>(
  snapshot: unknown,
  options: RestoreOptions = {}
): RestoreResult<TM> {
  try {
    return restore<TM>(snapshot, options);
  } catch (error) {
    return {
      state: createInitialState<TM>(),
      report: {
        status: "rejected",
        format: null,
        issues: [
          { path: "", problem: `unreadable snapshot: ${describe(error)}` },
        ],
        commitsDropped: false,
      },
    };
  }
}

function describe(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "unknown error";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Defines an own enumerable property (also for keys such as `__proto__`). */
function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function rejected<TM extends GeneralTypeMap>(
  format: 0 | 1 | null,
  problem: string
): RestoreResult<TM> {
  return {
    state: createInitialState<TM>(),
    report: {
      status: "rejected",
      format,
      issues: [{ path: "", problem }],
      commitsDropped: false,
    },
  };
}

function restore<TM extends GeneralTypeMap>(
  snapshot: unknown,
  options: RestoreOptions
): RestoreResult<TM> {
  if (snapshot === null || snapshot === undefined) {
    return {
      state: createInitialState<TM>(),
      report: {
        status: "empty",
        format: null,
        issues: [],
        commitsDropped: false,
      },
    };
  }
  if (!isPlainObject(snapshot)) {
    return rejected(null, "not an object");
  }
  let format: 0 | 1;
  let body: Record<string, unknown>;
  let base: string;
  if (hasOwn(snapshot, "format")) {
    if (snapshot.format !== PERSISTED_STATE_FORMAT) {
      return rejected(
        null,
        `unsupported format ${
          JSON.stringify(snapshot.format) ?? String(snapshot.format)
        }`
      );
    }
    if (!isPlainObject(snapshot.state)) {
      return rejected(1, "`state` is not an object");
    }
    format = 1;
    body = snapshot.state;
    base = "state";
  } else if (hasOwn(snapshot, "entities")) {
    format = 0;
    body = snapshot;
    base = "";
  } else {
    return rejected(null, "neither a snapshot nor a LocalState");
  }
  const at = (key: string) => (base === "" ? key : `${base}.${key}`);
  if (!isPlainObject(body.entities)) {
    return rejected(format, `\`${at("entities")}\` is not an object`);
  }

  const issues: RestoreIssue[] = [];
  const state = createInitialState<TM>() as LocalStateOf<TM>;
  const entities = state.entities as Record<string, Record<string, unknown>>;

  for (const entityName of Object.keys(body.entities)) {
    const byId = body.entities[entityName];
    const path = `${at("entities")}.${entityName}`;
    if (!isPlainObject(byId)) {
      issues.push({
        path,
        problem: "not an object: dropped",
        dropped: byId,
        // Unreadable: may have held entity infos with commits.
        ...(byId === null || byId === undefined
          ? {}
          : { commitsDropped: true as const }),
      });
      continue;
    }
    const restored: Record<string, unknown> = {};
    for (const id of Object.keys(byId)) {
      const info = restoreEntityInfo(byId[id], id, `${path}.${id}`, issues);
      if (info !== undefined) defineOwn(restored, id, info);
    }
    defineOwn(entities, entityName, restored);
  }

  if (hasOwn(body, "unreachedCommits")) {
    const entries = body.unreachedCommits;
    const path = at("unreachedCommits");
    if (!Array.isArray(entries)) {
      issues.push({ path, problem: "not an array: dropped", dropped: entries });
    } else {
      entries.forEach((entry, i) => {
        if (isUnreachedCommit(entry)) {
          state.unreachedCommits.push(entry as any);
        } else {
          issues.push({
            path: `${path}.${i}`,
            problem: "malformed entry: dropped",
            dropped: entry,
          });
        }
      });
    }
  }

  if (hasOwn(body, "session") && options.session !== false) {
    const session = body.session;
    if (session === null) {
      state.session = null;
    } else if (session !== undefined) {
      if (isPlainObject(session) && typeof session.id === "string") {
        state.session = session as any;
      } else {
        issues.push({
          path: at("session"),
          problem: "malformed session: dropped",
          dropped: session,
        });
      }
    }
  }

  return {
    state,
    report: {
      status: issues.length === 0 ? "restored" : "repaired",
      format,
      issues,
      commitsDropped: issues.some((issue) => issue.commitsDropped === true),
    },
  };
}

/**
 * Whether sp2 can write `value` over a copy of itself (it compares the old
 * and the new value with fast-deep-equal, which calls an own `valueOf` /
 * `toString`): a commit or a write of the entity info would throw on it
 * later (e.g. `{ valueOf: false }`, a bare-operand commit that sets it).
 */
function isComparable(value: unknown): boolean {
  try {
    update({ v: value } as any, { $set: { v: deepCopy(value) } } as any);
    return true;
  } catch {
    return false;
  }
}

/**
 * A copy of the arrays and plain (`Object.prototype`) objects of `value`;
 * anything else (a `Date`, a null-prototype object, ...) is shared, as
 * sp2 shares what an operation does not change. Comparing a shared value
 * with itself never calls its methods, so only what a plain copy would be
 * compared through is probed.
 */
function deepCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deepCopy);
  if (
    value === null ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }
  const copy = {};
  for (const key of Object.keys(value)) {
    defineOwn(copy, key, deepCopy((value as Record<string, unknown>)[key]));
  }
  return copy;
}

function restoreEntityInfo(
  info: unknown,
  id: string,
  path: string,
  issues: RestoreIssue[]
): Record<string, unknown> | undefined {
  const drop = (problem: string) => {
    const commits = isPlainObject(info) ? info.commits : info;
    const empty =
      commits === undefined ||
      commits === null ||
      (Array.isArray(commits) && commits.length === 0);
    issues.push({
      path,
      problem: `${problem}: dropped`,
      dropped: info,
      ...(empty ? {} : { commitsDropped: true as const }),
    });
    return undefined;
  };
  if (!isPlainObject(info)) return drop("not an object");
  const { origin, versionId } = info;
  let { commits } = info;
  if (!isPlainObject(origin)) return drop("`origin` is not an object");
  if (hasOwn(origin, "id") && origin.id !== id) {
    return drop("`origin.id` differs from its key");
  }
  if (!isComparable(origin)) {
    return drop("`origin` cannot be compared (e.g. an own `valueOf`)");
  }
  // Missing (`undefined`, dropped by JSON) when the entity was followed
  // without one: kept as is (no base version, as before the restart).
  if (
    typeof versionId !== "string" &&
    versionId !== null &&
    versionId !== undefined
  ) {
    return drop("`versionId` is neither a string, null nor missing");
  }
  if (!Array.isArray(commits)) {
    return drop("`commits` is not an array of operations");
  }
  // The longest prefix of commits that are operations and can be applied
  // in order: a commit that cannot (e.g. a RegExp turned into `{}` by a JSON
  // storage, or not an object) drops itself and the following ones (they
  // were made on top of it), not the entity.
  const savedCount = commits.length;
  let head: unknown = origin;
  let kept = 0;
  let failure: string | undefined;
  for (; kept < savedCount; kept++) {
    const commit = commits[kept];
    if (!isPlainObject(commit)) {
      failure = "is not an operation";
      break;
    }
    let next: unknown;
    try {
      next = update(head as any, commit as any);
    } catch (error) {
      failure = `cannot be applied (${describe(error)})`;
      break;
    }
    if (!isComparable(next)) {
      failure = "gives a head that cannot be compared (e.g. an own `valueOf`)";
      break;
    }
    head = next;
  }
  let validIds: string[] | undefined;
  let idsIssue: unknown;
  if (hasOwn(info, "commitIds")) {
    const { commitIds } = info;
    if (
      Array.isArray(commitIds) &&
      commitIds.length === savedCount &&
      commitIds.every((c) => typeof c === "string" && c.length > 0) &&
      new Set(commitIds).size === commitIds.length
    ) {
      validIds = commitIds;
    } else if (commitIds !== undefined) {
      idsIssue = commitIds;
    }
  }
  if (failure !== undefined) {
    const tail: { commits: unknown[]; commitIds?: string[] } = {
      commits: commits.slice(kept),
    };
    if (validIds !== undefined) tail.commitIds = validIds.slice(kept);
    issues.push({
      path: `${path}.commits`,
      problem: `commit ${kept} ${failure}: it and the ${
        savedCount - kept - 1
      } following commit(s) dropped`,
      dropped: tail,
      commitsDropped: true,
    });
    commits = commits.slice(0, kept);
    if (validIds !== undefined) validIds = validIds.slice(0, kept);
  }
  const restored: Record<string, unknown> = {
    origin,
    versionId,
    commits,
    head: kept > 0 ? head : null,
  };
  if (hasOwn(info, "commitIds")) {
    if (validIds !== undefined) {
      restored.commitIds = validIds;
    } else if (idsIssue !== undefined) {
      issues.push({
        path: `${path}.commitIds`,
        problem:
          "not unique strings aligned with `commits`: dropped (legacy ids are assigned, no operation ids are sent)",
        dropped: idsIssue,
      });
    }
  }
  return restored;
}

function isUnreachedCommit(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const { entityName, id, commitCount, commitIds } = entry;
  return (
    typeof entityName === "string" &&
    typeof id === "string" &&
    typeof commitCount === "number" &&
    Number.isInteger(commitCount) &&
    commitCount >= 0 &&
    (commitIds === undefined ||
      (Array.isArray(commitIds) &&
        commitIds.every((c) => typeof c === "string")))
  );
}

/**
 * Where snapshots are kept. `load` resolves with the last saved snapshot,
 * or `null` when there is none; `save` replaces it. Calls are never
 * concurrent (`createPersistence` waits for each to settle). Snapshots are
 * plain values: an adapter for a string storage serializes them with
 * `JSON.stringify` (and `load` parses).
 */
export interface PersistenceAdapter {
  load(): Promise<unknown | null>;
  save(snapshot: PersistedLocalState): Promise<void>;
  /** Removes the saved snapshot (optional; see `Persistence.clear`). */
  clear?(): Promise<void>;
}

/**
 * An adapter keeping the snapshot in memory as a JSON string (a JSON round
 * trip, as a real storage does). For tests and demos.
 */
export function createInMemoryPersistenceAdapter(
  initial: unknown = null
): PersistenceAdapter & { readonly saved: string | null; saves: number } {
  let saved: string | null = initial === null ? null : JSON.stringify(initial);
  const adapter = {
    get saved() {
      return saved;
    },
    saves: 0,
    async load() {
      return saved === null ? null : JSON.parse(saved);
    },
    async save(snapshot: PersistedLocalState) {
      saved = JSON.stringify(snapshot);
      adapter.saves++;
    },
    async clear() {
      saved = null;
    },
  };
  return adapter;
}

export type PersistenceOptions<TM extends GeneralTypeMap> = {
  adapter: PersistenceAdapter;
  /**
   * The state to persist: a `PhenylClient`, a `ReduxPhenylClient`, a
   * `LocalStore` (anything with `getState` / `subscribe` of a LocalState).
   */
  store: Store<LocalStateOf<TM>>;
  /** Whether the session is saved (required; see `ToPersistedStateOptions`). */
  session: boolean;
  /**
   * Minimum delay (ms) between a change and its save (default 1000).
   * Changes within the delay are saved together, as the latest state.
   * A change made less than this before the process ends is lost unless
   * `flush()` is called (e.g. when the application goes to the background).
   */
  throttleMs?: number;
  /**
   * Receives each error of the adapter (`save` / `clear`). Defaults to
   * `console.error`. Never thrown to the store or the engine.
   */
  onError?: (error: unknown) => void;
  /**
   * Saves the current state once at start (after `throttleMs`), even if it
   * does not change: e.g. to rewrite a snapshot of format 0, one restored
   * with repairs, or one holding a session that is no longer persisted
   * (otherwise kept in the storage until the next change). Default `false`.
   */
  saveOnStart?: boolean;
};

export interface Persistence {
  /**
   * Saves the latest state now if it was not saved yet (cancelling the
   * pending delay, after the save in progress). Resolves with `true` when
   * the latest durable state is saved, `false` when a save failed (the
   * error went to `onError`) or after `stop()`. Never rejects.
   */
  flush(): Promise<boolean>;
  /**
   * Removes the saved snapshot (`adapter.clear`, or saving the initial
   * state when the adapter has no `clear`), after the save in progress, and
   * cancels the pending save. Changes made from then on are saved again.
   * Resolves with `true` when removed, `false` when it failed (the error
   * went to `onError`; not retried) or after `stop()`. Never rejects.
   */
  clear(): Promise<boolean>;
  /**
   * Stops saving: unsubscribes, a pending save is cancelled (not flushed),
   * and `flush()` / `clear()` do nothing from then on. Resolves once the
   * save in progress (if any) has settled. On logout, to remove the saved
   * state and stop: `await persistence.clear(); await persistence.stop();`.
   * If the adapter's save never settles, neither does `stop()`: give the
   * adapter its own timeout if the storage can hang.
   */
  stop(): Promise<void>;
  /**
   * Calls `listener` with each save / clear (ADR-0016), delivered in a
   * microtask of its own (never inside a save). For developer tools;
   * optional in the interface (a `Persistence` of your own may lack it).
   * Returns the unsubscribe function.
   */
  onDevtoolsEvent?(
    listener: (event: DevtoolsPersistenceEvent) => void
  ): () => void;
}

/** The first delay (ms) before a failed save is retried (at least `throttleMs`). */
const RETRY_MIN_MS = 1000;
/** The longest delay (ms) between retries of a failed save. */
const RETRY_MAX_MS = 60_000;

function reportPersistenceError(error: unknown): void {
  try {
    const { console } = globalThis as {
      console?: { error?: (...args: unknown[]) => void };
    };
    if (console && typeof console.error === "function") {
      console.error("Saving the LocalState failed:", error);
    }
  } catch {
    // Nowhere left to report it.
  }
}

type Durable = readonly [unknown, unknown, unknown];

/** Differs from every state part: the state is dirty until saved. */
const NEVER_SAVED: unique symbol = Symbol("never saved");

/** The host's timers (typed here: the package is built without DOM / Node types). */
const timers = globalThis as unknown as {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/**
 * Saves snapshots of the store's state (`toPersistedState`) through the
 * adapter: after each change of a durable part, once `throttleMs` has
 * passed, the latest state is saved.
 *
 * - Never blocks writes: the store listener only schedules; the snapshot is
 *   taken when the save starts.
 * - One save at a time; changes during a save are saved after it, as the
 *   latest state (last write wins; an older snapshot never overwrites a
 *   newer one).
 * - Changes of per-process parts only (network requests, online flag,
 *   error) are not saved (the durable parts keep their references).
 * - Adapter errors go to `onError`. A failed save is retried on a timer
 *   while there are unsaved changes, after `max(throttleMs, 1 s)`, doubling
 *   after each failure up to 60 s (and at `flush()`). A failed `clear()` is
 *   not retried.
 */
export function createPersistence<TM extends GeneralTypeMap>(
  options: PersistenceOptions<TM>
): Persistence {
  const { adapter, store, session } = options;
  const throttleMs = options.throttleMs ?? 1000;
  if (!(throttleMs >= 0) || !Number.isFinite(throttleMs)) {
    throw new TypeError(
      `throttleMs must be a non-negative finite number (got ${String(
        throttleMs
      )})`
    );
  }
  const onError = options.onError ?? reportPersistenceError;
  const report = (error: unknown) => {
    try {
      onError(error);
    } catch (handlerError) {
      reportPersistenceError(error);
      reportPersistenceError(handlerError);
    }
  };

  const durableOf = (): Durable => {
    const s = store.getState();
    return [s.entities, s.unreachedCommits, session ? s.session : undefined];
  };
  const same = (a: Durable, b: Durable) =>
    a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

  let saved: Durable = durableOf();
  let timer: unknown;
  let inFlight: Promise<boolean> | undefined;
  let stopped = false;
  /** Consecutive failed saves (not clears): the retry backoff. */
  let failedSaves = 0;
  /** How the last write ended. */
  let last: "ok" | "saveFailed" | "clearFailed" = "ok";

  const dirty = () => !same(durableOf(), saved);

  const cancelTimer = () => {
    if (timer !== undefined) {
      timers.clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = (delay = throttleMs) => {
    if (stopped || timer !== undefined) return;
    timer = timers.setTimeout(() => {
      timer = undefined;
      // A save in progress reschedules when it ends.
      if (inFlight === undefined && dirty()) void save();
    }, delay);
  };

  const retryDelay = () =>
    Math.min(
      Math.max(throttleMs, RETRY_MIN_MS) * 2 ** Math.min(failedSaves - 1, 30),
      RETRY_MAX_MS
    );

  const devtools = persistenceDevtools();

  const run = async (
    write: () => Promise<void>,
    next: Durable,
    kind: "save" | "clear"
  ) => {
    devtools.notify(kind, "start");
    try {
      await write();
      saved = next;
      failedSaves = 0;
      last = "ok";
      devtools.notify(kind, "done");
      return true;
    } catch (error) {
      if (kind === "save") failedSaves++;
      last = kind === "save" ? "saveFailed" : "clearFailed";
      devtools.notify(kind, "failed", error);
      report(error);
      return false;
    }
  };

  const settle = (task: Promise<boolean>) => {
    inFlight = task.finally(() => {
      inFlight = undefined;
      if (!dirty()) return;
      if (last === "saveFailed") schedule(retryDelay());
      else if (last === "ok") schedule();
      // After a failed clear, nothing is retried: the next change saves.
    });
    return inFlight;
  };

  const save = () => {
    const next = durableOf();
    const snapshot = toPersistedState(store.getState(), { session });
    return settle(run(() => adapter.save(snapshot), next, "save"));
  };

  /**
   * Waits until no write is in progress. `await settled()` itself adds a
   * hop, during which another waiter may start a write, so callers that
   * then write re-check `inFlight` after it and start their write in the
   * same synchronous stretch as that check (see flush / clear): adapter
   * calls are never concurrent.
   */
  const settled = async () => {
    while (inFlight !== undefined) await inFlight;
  };

  if (options.saveOnStart === true) {
    saved = [NEVER_SAVED, NEVER_SAVED, NEVER_SAVED];
    schedule();
  }

  const unsubscribe = store.subscribe(() => {
    if (!stopped && dirty()) schedule();
  });

  return {
    async flush() {
      if (stopped) return false;
      cancelTimer();
      // Re-check after every wait: another flush / clear may have started
      // a write in the hop after `settled()` resolved.
      while (inFlight !== undefined) {
        await settled();
        if (stopped) return false;
      }
      if (!dirty()) return true;
      cancelTimer();
      return save();
    },
    async clear() {
      if (stopped) return false;
      cancelTimer();
      while (inFlight !== undefined) {
        await settled();
        if (stopped) return false;
      }
      cancelTimer();
      const next = durableOf();
      return settle(
        run(
          () =>
            adapter.clear
              ? adapter.clear()
              : adapter.save(
                  toPersistedState(createInitialState<TM>(), { session })
                ),
          next,
          "clear"
        )
      );
    },
    async stop() {
      stopped = true;
      cancelTimer();
      unsubscribe();
      await settled();
    },
    onDevtoolsEvent: devtools.subscribe,
  };
}

/**
 * The developer-tool events of a `Persistence` (ADR-0016): queued and
 * delivered in a microtask, so a listener never runs inside a save (e.g.
 * a listener calling `flush()` cannot start a concurrent adapter call).
 * Nothing is built while nothing listens. Listener exceptions are
 * reported (`reportListenerError`).
 */
function persistenceDevtools() {
  const listeners = new Set<(event: DevtoolsPersistenceEvent) => void>();
  let pending: DevtoolsPersistenceEvent[] = [];
  let scheduled = false;
  const deliver = () => {
    scheduled = false;
    const events = pending;
    pending = [];
    for (const event of events) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch (error) {
          reportListenerError(error);
        }
      }
    }
  };
  return {
    notify(
      action: DevtoolsPersistenceEvent["action"],
      phase: DevtoolsPersistenceEvent["phase"],
      error?: unknown
    ): void {
      if (listeners.size === 0) return;
      const summary =
        phase === "failed" ? summarizeSyncError(error) : undefined;
      pending.push({
        type: "persistence",
        action,
        phase,
        ...(summary ? { error: summary } : {}),
      });
      if (scheduled) return;
      scheduled = true;
      void Promise.resolve().then(deliver);
    },
    subscribe(listener: (event: DevtoolsPersistenceEvent) => void): () => void {
      const wrapped = (event: DevtoolsPersistenceEvent) => listener(event);
      listeners.add(wrapped);
      return () => {
        listeners.delete(wrapped);
      };
    },
  };
}
