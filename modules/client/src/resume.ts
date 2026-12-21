/**
 * Resuming the pending pushes of a LocalState (ADR-0014): after a restart
 * (a restored LocalState) or when the network is back.
 */
import { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import { OperationOutcome } from "./outcome.js";

/**
 * What `resumePendingPushes` needs of a client: `PhenylClient` and the
 * Redux-backed client of `@phenylene/redux` have it.
 */
export interface ResumeTarget {
  getState(): LocalStateOf<GeneralTypeMap>;
  pushWithOutcome(payload: {
    entityName: string;
    id: string;
  }): Promise<OperationOutcome>;
  repush(): Promise<void>;
}

/** The push of one entity by `resumePendingPushes`. */
export type ResumedPush = {
  entityName: string;
  id: string;
  /** The outcome of its push; absent when the push rejected (`error`). */
  outcome?: OperationOutcome;
  /** Why the push rejected (a writer exception, see `PhenylClient`). */
  error?: unknown;
};

/**
 * Pushes the commits of every entity that has commits, concurrently (one
 * push per entity, queued behind its other requests as any push), and
 * resolves with one `ResumedPush` per entity, in the order of the
 * LocalState. A push that rejects does not stop the others. Never rejects.
 *
 * Each push is a normal push of all the entity's commits: the commits of
 * `unreachedCommits` are among them (a push of all the commits clears the
 * entity's entries), and so are commits that were in flight when the
 * previous process ended (they are not in `unreachedCommits`). Then, when
 * no entity named by `unreachedCommits` still has commits, `repush` runs
 * to remove the stale entries without sending anything (entries of
 * entities whose push failed are kept for later; `repush` would send them
 * again at once).
 *
 * Safety (ADR-0012, ADR-0014): the commits carry their operation ids when
 * they have trusted ones (`operationIdDedup`), whether or not this process
 * has seen proof that the server deduplicates. A deduplicating server
 * skips the operations it already applied (a push in flight at a crash is
 * applied exactly once). A server that does not deduplicate applies them
 * again (H7): a push whose response was lost before the restart (or before
 * the snapshot after it was saved) is applied twice. Pushes this process
 * knows to have an unknown result are refused as by `push` (no resend
 * without proof, ADR-0009).
 */
export async function resumePendingPushes(
  client: ResumeTarget
): Promise<ResumedPush[]> {
  const targets: Array<{ entityName: string; id: string }> = [];
  const entities = client.getState().entities as Record<
    string,
    Record<string, { commits?: unknown[] }>
  >;
  for (const entityName of Object.keys(entities)) {
    for (const id of Object.keys(entities[entityName])) {
      const commits = entities[entityName][id]?.commits;
      if (Array.isArray(commits) && commits.length > 0) {
        targets.push({ entityName, id });
      }
    }
  }
  const results = await Promise.all(
    targets.map(async ({ entityName, id }): Promise<ResumedPush> => {
      try {
        const outcome = await client.pushWithOutcome({ entityName, id });
        return { entityName, id, outcome };
      } catch (error) {
        return { entityName, id, error };
      }
    })
  );
  const state = client.getState();
  if (state.unreachedCommits.length > 0) {
    const pending = state.entities as Record<
      string,
      Record<string, { commits?: unknown[] } | undefined> | undefined
    >;
    const sendsNothing = state.unreachedCommits.every(
      ({ entityName, id }) => !pending[entityName]?.[id]?.commits?.length
    );
    if (sendsNothing) {
      try {
        await client.repush();
      } catch {
        // Only stale entries were left: nothing was sent.
      }
    }
  }
  return results;
}
