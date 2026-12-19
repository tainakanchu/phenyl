import { GeneralTypeMap } from "@phenyl/interfaces";
import { ClientOptions, createClient, PhenylClient } from "./client";
import {
  createPersistence,
  Persistence,
  PersistenceOptions,
  restoreLocalState,
  RestoreOptions,
  RestoreReport,
} from "./persistence";
import { createLocalStore, LocalStoreOptions } from "./store";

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
  };
  /** Options of the `LocalStore` created over the restored state. */
  storeOptions?: LocalStoreOptions;
};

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
 * Rejects when `load` rejects or (unless `discardUnreadable`) when the
 * snapshot cannot be read; nothing is saved then. A snapshot that differs
 * from what would be saved now (format 0, repaired, or saved with a
 * session while `session` is `false`) is rewritten once at start
 * (`saveOnStart`, unless given). The pending commits of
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
  const { persistence: persistenceOptions, storeOptions, ...clientOptions } =
    options;
  const {
    restore,
    discardUnreadable,
    ...saveOptions
  } = persistenceOptions;
  const snapshot = await saveOptions.adapter.load();
  const { state, report } = restoreLocalState<TM>(snapshot, {
    session: saveOptions.session,
    ...restore,
  });
  if (report.status === "rejected" && discardUnreadable !== true) {
    throw new UnreadablePersistedStateError(report, snapshot);
  }
  const client = createClient<TM>({
    ...clientOptions,
    store: createLocalStore<TM>(state, storeOptions),
  });
  const persistence = createPersistence<TM>({
    // Rewrite a snapshot that differs from what would be saved now: of
    // format 0, repaired, or possibly holding a session no longer persisted.
    saveOnStart:
      report.status !== "empty" &&
      (report.format !== 1 ||
        report.status !== "restored" ||
        !saveOptions.session),
    ...saveOptions,
    store: client.store,
  });
  return { client, persistence, report };
}
