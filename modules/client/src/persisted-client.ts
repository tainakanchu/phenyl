import { GeneralTypeMap } from "@phenylene/interfaces";
import { ClientOptions, createClient, PhenylClient } from "./client.js";
import {
  createPersistence,
  Persistence,
  PersistenceOptions,
  restoreLocalState,
  RestoreOptions,
  RestoreReport,
} from "./persistence.js";
import { createLocalStore, LocalStoreOptions } from "./store.js";

export type PersistedClientOptions<TM extends GeneralTypeMap> = Omit<
  ClientOptions<TM>,
  "store"
> & {
  persistence: Omit<PersistenceOptions<TM>, "store"> & {
    /**
     * Options of `restoreLocalState`. `session` defaults to the `session`
     * of the persistence: a session found in the snapshot is not restored
     * when sessions are not persisted.
     */
    restore?: RestoreOptions;
    /**
     * What to do when the stored snapshot cannot be read (report status
     * `"rejected"`, e.g. a snapshot of a newer format written before a
     * downgrade): by default `createPersistedClient` rejects with an
     * `UnreadablePersistedStateError` (nothing is created, so the snapshot
     * is not overwritten). `true`: start from the initial state; the
     * unreadable snapshot is overwritten by the first save.
     */
    discardUnreadable?: boolean;
    /**
     * What to do when the snapshot was restored with dropped commits
     * (`report.commitsDropped`, e.g. an operation the storage's
     * serialisation could not keep): by default `createPersistedClient`
     * rejects with a `PersistedCommitsDroppedError` (nothing is created, so
     * the snapshot, the only copy of those local changes, is not
     * overwritten; the error carries `report` and `snapshot` for salvage).
     * `true`: start with the restored prefix; the dropped commits are then
     * only in `report` and are lost once the snapshot is next saved.
     */
    acceptDroppedCommits?: boolean;
    /**
     * Whether a snapshot restored with dropped commits
     * (`report.commitsDropped`) is rewritten at start (default `false`).
     * By default it is left in the storage until the next change of a
     * durable part, so that the application can salvage the dropped
     * commits from `report` (or read the storage again) first. A session
     * no longer persisted (`session: false`) also stays in the storage
     * until then.
     */
    rewriteRepaired?: boolean;
  };
  /** Options of the `LocalStore` created over the restored state. */
  storeOptions?: LocalStoreOptions;
};

/**
 * The snapshot was restored with dropped commits (see
 * `acceptDroppedCommits`). `report.issues[].dropped` and `snapshot` may hold
 * entity data and a session id: do not log them as is.
 */
export class PersistedCommitsDroppedError extends Error {
  constructor(
    readonly report: RestoreReport,
    readonly snapshot: unknown
  ) {
    super(
      "Local commits of the persisted LocalState could not be restored (see report.issues); pass acceptDroppedCommits: true to start without them"
    );
    this.name = "PersistedCommitsDroppedError";
  }
}

/** The snapshot could not be read (see `discardUnreadable`). */
export class UnreadablePersistedStateError extends Error {
  constructor(
    readonly report: RestoreReport,
    readonly snapshot: unknown
  ) {
    super(
      `The persisted LocalState cannot be read: ${report.issues
        .map((issue) => issue.problem)
        .join("; ")}`
    );
    this.name = "UnreadablePersistedStateError";
  }
}

/**
 * Loads the snapshot (`adapter.load()`), restores it (`restoreLocalState`),
 * creates a client over a `LocalStore` holding the restored state, and
 * starts saving it (`createPersistence`).
 *
 * Rejects when `load` rejects, (unless `discardUnreadable`) when the
 * snapshot cannot be read, or (unless `acceptDroppedCommits`) when commits
 * had to be dropped; nothing is saved then. A snapshot that differs
 * from what would be saved now (format 0, repaired, or saved with a
 * session while `session` is `false`) is rewritten once at start
 * (`saveOnStart`, unless given), except when commits were dropped
 * (`report.commitsDropped`, unless `rewriteRepaired`). The pending commits of
 * the restored state are not pushed: call `client.resume()` when the
 * application is ready (e.g. after login, when online). `report` tells
 * what was dropped or repaired.
 */
export async function createPersistedClient<TM extends GeneralTypeMap>(
  options: PersistedClientOptions<TM>
): Promise<{
  client: PhenylClient<TM>;
  persistence: Persistence;
  report: RestoreReport;
}> {
  const {
    persistence: persistenceOptions,
    storeOptions,
    ...clientOptions
  } = options;
  const {
    restore,
    discardUnreadable,
    acceptDroppedCommits,
    rewriteRepaired,
    ...saveOptions
  } = persistenceOptions;
  const snapshot = await saveOptions.adapter.load();
  const { state, report } = restoreLocalState<TM>(snapshot, {
    ...restore,
    // An explicit `undefined` means the default too.
    session: restore?.session ?? saveOptions.session,
  });
  if (report.status === "rejected" && discardUnreadable !== true) {
    throw new UnreadablePersistedStateError(report, snapshot);
  }
  if (report.commitsDropped && acceptDroppedCommits !== true) {
    throw new PersistedCommitsDroppedError(report, snapshot);
  }
  const client = createClient<TM>({
    ...clientOptions,
    store: createLocalStore<TM>(state, storeOptions),
  });
  const persistence = createPersistence<TM>({
    ...saveOptions,
    // Rewrite a snapshot that differs from what would be saved now: of
    // format 0, repaired, or possibly holding a session no longer
    // persisted; not when commits were dropped (unless `rewriteRepaired`).
    // An explicit `undefined` means the default too.
    saveOnStart:
      saveOptions.saveOnStart ??
      (report.status !== "empty" &&
        (!report.commitsDropped || rewriteRepaired === true) &&
        (report.format !== 1 ||
          report.status !== "restored" ||
          !saveOptions.session)),
    store: client.store,
  });
  return { client, persistence, report };
}
