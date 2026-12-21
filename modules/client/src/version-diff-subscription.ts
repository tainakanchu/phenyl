import {
  GeneralTypeMap,
  LocalStateOf,
  VersionDiff,
  VersionDiffSubscriber,
} from "@phenylene/interfaces";
import { LocalStateFinder } from "./local-state-finder.js";
import { reportListenerError } from "./store.js";

/**
 * What `subscribeVersionDiffs` feeds: a `PhenylClient` or a `SyncEngine`
 * (anything with these methods).
 */
export interface VersionDiffTarget<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  patch(versionDiff: VersionDiff): Promise<unknown>;
  pull(payload: { entityName: string; id: string }): Promise<unknown>;
}

export type SubscribeVersionDiffsOptions = {
  /**
   * Pull the entity when a VersionDiff could not be applied and leaves the
   * local versionId behind (`applyVersionDiff` of `@phenylene/sync-core`
   * reports `needsPull`): the diffs the server publishes for push /
   * updateById carry no operation, so without this option they change
   * nothing locally. Opt-in (default false): every such diff then costs a
   * pull, including the diffs of the client's own pushes when they arrive
   * before the push response (the pull is queued after the push and finds
   * nothing new). Pulls are coalesced per entity: while one is in flight,
   * further diffs of the entity cause at most one more pull after it.
   */
  pullOnNeedsPull?: boolean;
  /**
   * Called with a rejection of `patch` or of a pull this subscription
   * triggered (pulls reject on failure, see `SyncEngine.pull`), and the diff
   * that caused it. Defaults to `reportListenerError` (`console.error`).
   * Must not throw (an exception is reported with `reportListenerError`).
   */
  onError?: (error: unknown, versionDiff: VersionDiff) => void;
};

/**
 * Feeds the VersionDiffs of `source` (e.g. a `PhenylWebSocketClient`, or
 * any `VersionDiffSubscriber`) into `target.patch` (a `PhenylClient` or a
 * `SyncEngine`). A diff for an entity that is not followed is ignored by
 * `patch`. With `pullOnNeedsPull`, a diff that leaves the local versionId
 * behind triggers a pull of the entity (see `SubscribeVersionDiffsOptions`).
 *
 * Returns a function that stops feeding: `VersionDiffSubscriber` has no way
 * to remove a listener, so the listener stays registered with the source
 * but does nothing any more (if `subscribeVersionDiff` returns a function,
 * it is called as well). Note that `PhenylWebSocketClient` keeps a single
 * listener: a later `subscribeVersionDiff` call on it replaces this one.
 */
export function subscribeVersionDiffs<TM extends GeneralTypeMap>(
  source: VersionDiffSubscriber,
  target: VersionDiffTarget<TM>,
  options: SubscribeVersionDiffsOptions = {}
): () => void {
  const { pullOnNeedsPull = false } = options;
  const onError = (error: unknown, versionDiff: VersionDiff) => {
    try {
      (options.onError ?? reportListenerError)(error, versionDiff);
    } catch (e) {
      reportListenerError(e);
    }
  };
  let active = true;
  /** Entities with a pull in flight (key -> latest diff seen meanwhile). */
  const pulling = new Map<string, { next: VersionDiff | undefined }>();

  const needsPull = (versionDiff: VersionDiff): boolean => {
    const info = LocalStateFinder.findEntityInfo(target.getState() as any, {
      entityName: versionDiff.entityName,
      id: versionDiff.id,
    }) as { versionId?: string | null } | undefined;
    return info !== undefined && info.versionId !== versionDiff.versionId;
  };

  const pullIfNeeded = (versionDiff: VersionDiff): void => {
    if (!active || !needsPull(versionDiff)) return;
    const key = versionDiff.entityName + "\u0000" + versionDiff.id;
    const running = pulling.get(key);
    if (running) {
      running.next = versionDiff;
      return;
    }
    const entry = { next: undefined as VersionDiff | undefined };
    pulling.set(key, entry);
    const run = (diff: VersionDiff): void => {
      settleCall(() =>
        target.pull({ entityName: diff.entityName, id: diff.id })
      ).then((error) => {
        if (error !== undefined) onError(error.value, diff);
        const next = entry.next;
        entry.next = undefined;
        if (next !== undefined && active && needsPull(next)) {
          run(next);
        } else {
          pulling.delete(key);
        }
      });
    };
    run(versionDiff);
  };

  const listener = (versionDiff: VersionDiff): void => {
    if (!active) return;
    void settleCall(() => target.patch(versionDiff)).then((error) => {
      if (error !== undefined) {
        onError(error.value, versionDiff);
        return;
      }
      if (pullOnNeedsPull) pullIfNeeded(versionDiff);
    });
  };

  const unsubscribe = source.subscribeVersionDiff(listener);
  return () => {
    active = false;
    if (typeof unsubscribe === "function") unsubscribe();
  };
}

/**
 * Calls `fn` and resolves with `undefined` when it fulfils, or with the
 * error (boxed, so that `undefined` can be told apart) when it throws or
 * rejects. Never rejects.
 */
async function settleCall(
  fn: () => Promise<unknown>
): Promise<{ value: unknown } | undefined> {
  try {
    await fn();
    return undefined;
  } catch (value) {
    return { value };
  }
}
