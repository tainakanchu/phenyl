/**
 * Client-internal operation ids (ADR-0007): generation, the LocalState
 * operations that keep `LocalEntityInfo.commitIds` aligned with `commits`,
 * and the registry of ids the server is known to have applied.
 *
 * The public `LocalStateUpdater` keeps its signatures and outputs; the engine
 * uses the builders here instead.
 */
import { createDocumentPath, GeneralUpdateOperation } from "sp2";
import {
  EntityNameOf,
  GeneralTypeMap,
  IdUpdateCommand,
  LocalStateOf,
} from "@phenyl/interfaces";
import { randomStringWithTimeStamp } from "@phenyl/utils";
import {
  commitIdsOf,
  ensureCommitIds,
  EntitySyncState,
} from "@phenyl/sync-core";
import { LocalStateUpdater } from "./local-state-updater";
import { LocalStateFinder } from "./local-state-finder";
import { toSyncState } from "./sync-core-adapter";

/**
 * The default operation id generator: `crypto.randomUUID()` when the
 * platform has it, otherwise `randomStringWithTimeStamp()` of `@phenyl/utils`.
 */
export function defaultCreateOperationId(): string {
  const cryptoObject = (
    globalThis as { crypto?: { randomUUID?: () => string } }
  ).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  return randomStringWithTimeStamp();
}

/** An operation that sets `commitIds` of the entity info. */
export function commitIdsOperation(
  entityName: string,
  id: string,
  commitIds: string[]
): GeneralUpdateOperation {
  return {
    $set: {
      [createDocumentPath("entities", entityName, id, "commitIds")]: commitIds,
    },
  };
}

/**
 * The entity info as a sync state with known operation ids
 * (`ensureCommitIds`; legacy ids for a state without aligned ids), and the
 * operations that persist those ids (empty when they were already there).
 */
export function readWithIds<E>(
  info: EntitySyncState<E>,
  entityName: string,
  id: string,
  makeId: () => string
): { state: EntitySyncState<E>; persistIds: GeneralUpdateOperation[] } {
  const raw = toSyncState(info as any) as EntitySyncState<E>;
  const state = ensureCommitIds(raw, makeId);
  return {
    state,
    persistIds:
      state === raw ? [] : [commitIdsOperation(entityName, id, state.commitIds!)],
  };
}

/**
 * `LocalStateUpdater.commit` that also records the operation id of the
 * commit: `$push`ed to `commitIds` when they are aligned with the commits
 * (or missing with no commits), otherwise the whole array is `$set`, with
 * legacy ids for the existing commits. Throws as `LocalStateUpdater.commit`
 * for an entity that is not followed.
 */
export function commitWithId<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(
  state: LocalStateOf<TM>,
  command: IdUpdateCommand<EN>,
  operationId: string,
  makeId: () => string
): GeneralUpdateOperation {
  const op = LocalStateUpdater.commit(state, command);
  const { entityName, id } = command;
  const info = LocalStateFinder.getEntityInfo(state, { entityName, id });
  const path = createDocumentPath("entities", entityName, id, "commitIds");
  if (commitIdsOf(info) !== undefined) {
    return { ...op, $push: { ...op.$push, [path]: operationId } };
  }
  const existing = ensureCommitIds(toSyncState(info), makeId).commitIds!;
  return { ...op, $set: { ...op.$set, [path]: [...existing, operationId] } };
}

/**
 * Records the commits of a failed push (`ids`) in `unreachedCommits`: an
 * entry with the ids not yet in an entry of the entity (`commitCount` is
 * their number, kept for compatibility). `{}` when every id is already
 * recorded. The id-based counterpart of `LocalStateUpdater.addUnreachedCommits`.
 */
export function addUnreachedCommitIds<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(
  state: LocalStateOf<TM>,
  entityName: EN,
  id: string,
  ids: string[]
): GeneralUpdateOperation {
  const recorded = new Set(
    state.unreachedCommits
      .filter((c) => c.entityName === entityName && c.id === id)
      .flatMap((c) => c.commitIds ?? [])
  );
  const commitIds = ids.filter((commitId) => !recorded.has(commitId));
  if (commitIds.length === 0) return {};
  return {
    $push: {
      [createDocumentPath("unreachedCommits")]: {
        entityName,
        id,
        commitCount: commitIds.length,
        commitIds,
      },
    },
  };
}

/**
 * Operation ids the server is known to have applied (a successful push
 * response, whether or not it could be applied to the LocalState), with the
 * operation each was sent with, per entity (`entityKey`: the same commits
 * copied to another entity, e.g. with `phenyl/replace`, were not applied to
 * that entity). Kept in memory: after a restart of the application it is
 * empty.
 *
 * Bounded per entity (`capacityPerEntity`, the oldest ids are forgotten
 * first), but an id is never forgotten while it is in the push being added
 * or still present among the entity's commits (`present`): an entity may
 * hold more ids than the capacity. Entries of other entities are never
 * evicted by an addition.
 *
 * It is about server facts, so it survives logout / reset: an id is unique
 * (generated per commit), so a commit of the same entity carrying it with
 * the same operation, wherever it comes from (e.g. a state restored with
 * `phenyl/replace` after a reset), is the very commit the server applied,
 * and must not be sent again. A commit carrying it with another operation
 * means the ids of that state are misaligned (`confirmedCommitIds` of
 * `@phenyl/sync-core`).
 */
export class ConfirmedOperations {
  private readonly byEntity = new Map<
    string,
    Map<string, GeneralUpdateOperation>
  >();

  constructor(readonly capacityPerEntity = 1000) {}

  /**
   * Records the pairs (`ids[i]`, `operations[i]`) of a push the server
   * applied to the entity `key`. `present`: ids of the entity's commits now,
   * never evicted.
   */
  add(
    key: string,
    ids: readonly string[],
    operations: readonly GeneralUpdateOperation[],
    present: readonly string[] = []
  ): void {
    if (ids.length === 0) return;
    let entries = this.byEntity.get(key);
    if (!entries) {
      entries = new Map();
      this.byEntity.set(key, entries);
    }
    ids.forEach((id, i) => {
      entries!.delete(id);
      entries!.set(id, operations[i]);
    });
    if (entries.size <= this.capacityPerEntity) return;
    const kept = new Set([...ids, ...present]);
    // A Map iterates in insertion order: the first ones are the oldest.
    for (const id of entries.keys()) {
      if (entries.size <= this.capacityPerEntity) break;
      if (!kept.has(id)) entries.delete(id);
    }
  }

  /** The confirmed operations of the entity `key` (operation id -> operation). */
  of(key: string): ReadonlyMap<string, GeneralUpdateOperation> {
    return this.byEntity.get(key) ?? EMPTY;
  }
}

const EMPTY: ReadonlyMap<string, GeneralUpdateOperation> = new Map();
