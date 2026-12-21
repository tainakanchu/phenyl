import { GeneralUpdateOperation, update } from "sp2";
import deepEqual from "fast-deep-equal";

/**
 * Local sync state of a single entity.
 *
 * Structurally identical to `LocalEntityInfo` in `@phenylene/interfaces`, so that
 * adapters (e.g. `@phenylene/redux`) can use it without conversion.
 *
 * Invariant I1: `head === null` iff `commits.length === 0`; otherwise
 * `head` deep-equals `update(origin, ...commits)`.
 *
 * Operation ids (ADR-0007): `commitIds`, when present and of the same length
 * as `commits`, holds a client-generated id per commit. The ids are generated
 * by the caller (this module is pure) and passed in (`commit`, `SentPush.ids`).
 * Every transition keeps them aligned with `commits`; a state without ids
 * stays without ids ("no ids in, no `commitIds` out"). Ids starting with
 * `LEGACY_OPERATION_ID_PREFIX` were assigned after the fact (`ensureCommitIds`)
 * and are not trusted for identity: comparisons involving them fall back to
 * reference / deep equality, as without ids.
 *
 * Ids of the right length may still be misaligned when the commits are
 * changed without keeping the ids (the public `LocalStateUpdater.commit` /
 * `revert` of `@phenylene/sync-client` keep them aligned, or drop missing /
 * misaligned ones; an application writing the LocalState itself may not). An id equal to a known
 * one (sent or confirmed) on an operation that differs from the known
 * operation (also as a JSON copy) proves it: the ids of that state are then
 * not used at all (`idsContradict`), nothing is confirmed by id, and
 * transitions return the state without `commitIds`.
 */
export type EntitySyncState<E> = {
  /** Last state confirmed by the server at `versionId`. */
  origin: E;
  /** Server version of `origin`. */
  versionId: string | null | undefined;
  /** Local operations not yet confirmed by the server, in order. */
  commits: GeneralUpdateOperation[];
  /** `update(origin, ...commits)`, or `null` when `commits` is empty. */
  head: E | null;
  /** Operation ids of `commits` (same length and order), when known. */
  commitIds?: string[];
};

/** A push request derived from a state (see `planPush`). */
export type PushPlan = {
  baseVersionId: string | null | undefined;
  operations: GeneralUpdateOperation[];
  /**
   * Operation ids of `operations` (same length), when the state had them.
   * The engine of `@phenylene/sync-client` may send them as
   * `PushCommand.operationIds` (ADR-0012).
   */
  ids?: string[];
};

/** What was sent with a push request. */
export type SentPush = PushPlan;

/** What was sent with a pull request. */
export type SentPull = {
  baseVersionId: string | null | undefined;
};

/**
 * Server response to a push. The wire format uses `1` / `0` for `hasEntity`;
 * booleans are accepted as well.
 */
export type PushResult<E> =
  | {
      hasEntity: 0 | false;
      operations: GeneralUpdateOperation[];
      versionId: string | null | undefined;
    }
  | {
      hasEntity: 1 | true;
      entity: E;
      versionId: string | null | undefined;
    };

/**
 * Server response to a pull: either the operations since the base version
 * (`pulled: 1`) or the full entity (`pulled` absent / falsy).
 */
export type PullResult<E> =
  | {
      pulled: 1 | true;
      operations: GeneralUpdateOperation[];
      versionId: string | null | undefined;
    }
  | {
      pulled?: 0 | false | undefined;
      entity: E;
      versionId: string | null | undefined;
    };

/** A version diff broadcast by the server (e.g. over a websocket). */
export type VersionDiffInput = {
  prevVersionId: string | null | undefined;
  versionId: string | null | undefined;
  operation?: GeneralUpdateOperation | null;
};

export type AppliedOutcome = { type: "applied" };
export type StaleOutcome = { type: "stale"; needsPull: true };
export type IgnoredOutcome = { type: "ignored"; needsPull: boolean };

export type PushOutcome = AppliedOutcome | StaleOutcome;
export type PullOutcome = AppliedOutcome | StaleOutcome;
export type VersionDiffOutcome = AppliedOutcome | IgnoredOutcome;

export type Transition<E, O> = {
  state: EntitySyncState<E>;
  outcome: O;
};

const APPLIED: AppliedOutcome = { type: "applied" };

/**
 * Prefix of operation ids assigned after the fact to commits that had none
 * (`ensureCommitIds`). Such ids are unique, but the same commit normalized
 * twice gets two different ids, so they are never used to decide that two
 * commits are different: comparisons fall back to deep equality.
 */
export const LEGACY_OPERATION_ID_PREFIX = "legacy-";

/** Whether `id` may be used to tell two commits apart (see ADR-0007). */
export function isTrustedOperationId(id: string | null | undefined): boolean {
  return typeof id === "string" && !id.startsWith(LEGACY_OPERATION_ID_PREFIX);
}

/**
 * The operation ids of `s.commits`, or `undefined` when they are unknown
 * (missing, or not of the same length as `commits`). A state with no commits
 * and no `commitIds` has the ids `[]`.
 */
export function commitIdsOf<E>(s: EntitySyncState<E>): string[] | undefined {
  if (s.commitIds == null) return s.commits.length === 0 ? [] : undefined;
  return s.commitIds.length === s.commits.length ? s.commitIds : undefined;
}

/**
 * Returns `s` when its operation ids are known (`commitIdsOf`), otherwise a
 * copy with a fresh legacy id (`LEGACY_OPERATION_ID_PREFIX + makeId()`) per
 * commit. Used for states written by older versions (no `commitIds`) or
 * changed without keeping the ids (e.g. the public `LocalStateUpdater.commit`
 * / `revert` on a state whose ids were already missing or misaligned, which
 * unset them). A change that keeps the length but not the
 * alignment is not detected here; transitions detect it when an id
 * contradicts a known (id, operation) pair (see `EntitySyncState`).
 */
export function ensureCommitIds<E>(
  s: EntitySyncState<E>,
  makeId: () => string
): EntitySyncState<E> {
  if (commitIdsOf(s) !== undefined) return s;
  return {
    ...s,
    commitIds: s.commits.map(() => LEGACY_OPERATION_ID_PREFIX + makeId()),
  };
}

/** `ids` when they have `length` elements, else `undefined`. */
function alignedIds(
  ids: string[] | undefined,
  length: number
): string[] | undefined {
  return ids != null && ids.length === length ? ids : undefined;
}
const STALE: StaleOutcome = { type: "stale", needsPull: true };

/**
 * Whether the ids of a state contradict known (id, operation) pairs: some
 * commit carries a known id but its operation is not the known operation
 * (neither the same reference, deep-equal, nor equal as JSON copies, see
 * `isCanonicallySameOperation`). Then the ids of the state are misaligned with its commits and none of them identifies a commit.
 * Legacy ids count too: an equal legacy id is taken as the same commit
 * (`isSameCommit`), so it must not contradict either.
 */
function idsContradict(
  commits: readonly GeneralUpdateOperation[],
  ids: readonly string[] | undefined,
  known: (id: string) => GeneralUpdateOperation | undefined
): boolean {
  if (ids === undefined) return false;
  return ids.some((id, i) => {
    const op = known(id);
    return op !== undefined && !isCanonicallySameOperation(commits[i], op);
  });
}

/**
 * `isSameOperation`, or equal once both are copied through JSON. Used only to
 * decide whether an id contradicts a known (id, operation) pair: a JSON copy
 * of the LocalState (persisted store, `JSON.parse(JSON.stringify(state))`)
 * keeps the ids but not every operation exactly (`undefined` values are
 * dropped, Dates become strings), and the copy of a commit must not
 * contradict its own id (the commit would be sent again: double apply).
 *
 * When an operation cannot be serialized (BigInt, cycles), the JSON leg is
 * false: the deep-equal verdict stands and the ids count as contradicted.
 * Such an operation cannot be the JSON copy of another, and a contradiction
 * only falls back to the comparison without ids (reference / deep equality,
 * the behaviour before operation ids), whereas a false match would let an id
 * alone confirm (remove) a commit that was never sent: loss.
 */
function isCanonicallySameOperation(
  a: GeneralUpdateOperation,
  b: GeneralUpdateOperation
): boolean {
  if (isSameOperation(a, b)) return true;
  try {
    return deepEqual(
      JSON.parse(JSON.stringify(a)),
      JSON.parse(JSON.stringify(b))
    );
  } catch {
    return false;
  }
}

/**
 * The ids of a state usable to compare its commits with `sent` (the
 * operations and ids of a push): `ids`, or `undefined` when they contradict
 * the sent pairs (see `idsContradict`).
 */
function idsUsableAgainst(
  commits: readonly GeneralUpdateOperation[],
  ids: string[] | undefined,
  sentOps: readonly GeneralUpdateOperation[],
  sentIds: string[] | undefined
): string[] | undefined {
  if (ids === undefined || sentIds === undefined) return ids;
  const sentById = new Map<string, GeneralUpdateOperation>();
  sentIds.forEach((id, i) => {
    if (!sentById.has(id)) sentById.set(id, sentOps[i]);
  });
  return idsContradict(commits, ids, (id) => sentById.get(id))
    ? undefined
    : ids;
}

/** Applies operations with sp2. Returns `entity` itself for no operations. */
function applyOps<E>(
  entity: E,
  operations: readonly GeneralUpdateOperation[]
): E {
  if (operations.length === 0) return entity;
  // sp2's typings only accept non-breaking operations for typed results;
  // GeneralUpdateOperation may contain $restore etc., so we cast.
  return update(
    entity as unknown as Object,
    ...(operations as GeneralUpdateOperation[])
  ) as E;
}

function computeHead<E>(
  origin: E,
  commits: readonly GeneralUpdateOperation[]
): E | null {
  return commits.length === 0 ? null : applyOps(origin, commits);
}

/**
 * Builds a new state from the given parts, sharing as much as possible with `s`.
 * Returns `s` itself when nothing changed. `head` is recomputed only when
 * `origin` or `commits` changed.
 */
function withParts<E>(
  s: EntitySyncState<E>,
  origin: E,
  versionId: string | null | undefined,
  commits: GeneralUpdateOperation[],
  // Explicit (no default): `undefined` means "no ids" in the result.
  commitIds: string[] | undefined
): EntitySyncState<E> {
  const sameOrigin = origin === s.origin;
  const sameCommits = commits === s.commits;
  if (
    sameOrigin &&
    sameCommits &&
    versionId === s.versionId &&
    commitIds === s.commitIds
  ) {
    return s;
  }
  const head =
    sameOrigin && sameCommits ? s.head : computeHead(origin, commits);
  return commitIds === undefined
    ? { origin, versionId, commits, head }
    : { origin, versionId, commits, head, commitIds };
}

function isSameOperation(
  a: GeneralUpdateOperation,
  b: GeneralUpdateOperation
): boolean {
  return a === b || deepEqual(a, b);
}

/**
 * Whether a local commit is the sent one. With an id on both sides: equal
 * ids mean the same commit; different ids mean different commits when both
 * are trusted (an equal operation committed again, e.g. after a re-follow,
 * is a new intent). Otherwise (no ids, or a legacy id involved): reference
 * or deep equality.
 */
function isSameCommit(
  op: GeneralUpdateOperation,
  id: string | undefined,
  sentOp: GeneralUpdateOperation,
  sentId: string | undefined
): boolean {
  if (id !== undefined && sentId !== undefined) {
    if (id === sentId) return true;
    if (isTrustedOperationId(id) && isTrustedOperationId(sentId)) return false;
  }
  return isSameOperation(op, sentOp);
}

function hasFullEntity<E>(
  result: PushResult<E>
): result is Extract<PushResult<E>, { entity: E }> {
  return result.hasEntity === 1 || result.hasEntity === true;
}

function isPulledDiff<E>(
  result: PullResult<E>
): result is Extract<PullResult<E>, { operations: GeneralUpdateOperation[] }> {
  return result.pulled === 1 || result.pulled === true;
}

/** Returns the current local view of the entity: `head ?? origin`. */
export function getHead<E>(s: EntitySyncState<E>): E {
  return s.head ?? s.origin;
}

/**
 * Creates a fresh state following `entity` at `versionId`, with no commits
 * (and no `commitIds`: no commits have the ids `[]`, see `commitIdsOf`).
 */
export function follow<E>(
  entity: E,
  versionId: string | null | undefined
): EntitySyncState<E> {
  return { origin: entity, versionId, commits: [], head: null };
}

/**
 * Appends a local operation and recomputes `head` incrementally.
 *
 * `id`: the operation id of `op`. Appended to the ids of `s`, which must be
 * known (`commitIdsOf`; call `ensureCommitIds` first), otherwise this throws.
 * Without `id` the result has no `commitIds` (the ids of `s` could no longer
 * be aligned).
 */
export function commit<E>(
  s: EntitySyncState<E>,
  op: GeneralUpdateOperation,
  id?: string
): EntitySyncState<E> {
  const commits = [...s.commits, op];
  const head = applyOps(getHead(s), [op]);
  const { origin, versionId } = s;
  if (id === undefined) return { origin, versionId, commits, head };
  const ids = commitIdsOf(s);
  if (ids === undefined) {
    throw new Error(
      "commit(): the operation ids of the state are not aligned with its commits; call ensureCommitIds() first."
    );
  }
  return { origin, versionId, commits, head, commitIds: [...ids, id] };
}

/** Replaces `origin` / `versionId`, keeps all commits and recomputes `head`. */
export function rebaseOnto<E>(
  s: EntitySyncState<E>,
  newOrigin: E,
  newVersionId: string | null | undefined
): EntitySyncState<E> {
  return withParts(s, newOrigin, newVersionId, s.commits, s.commitIds);
}

/**
 * Returns `pushed.length` when `pushed` is a prefix of `commits`, else -1.
 *
 * With the operation ids of both sides (`commitIds`, `pushedIds`, each of the
 * same length as its operations; otherwise ignored), commits are compared by
 * id (see `isSameCommit`: trusted ids decide; legacy ids fall back). Ids of
 * `commits` that contradict the pushed pairs (an equal id on a different
 * operation, see `idsContradict`) are ignored.
 * Without ids, operations are compared by reference first and then with
 * fast-deep-equal, because the commits array may have been rehydrated or
 * copied (e.g. persisted store, structured clone) after the push was planned,
 * so references alone are not reliable.
 */
export function findConfirmedPrefixLength(
  commits: readonly GeneralUpdateOperation[],
  pushed: readonly GeneralUpdateOperation[],
  commitIds?: string[],
  pushedIds?: string[]
): number {
  if (pushed.length > commits.length) return -1;
  return countLeadingMatches(commits, pushed, commitIds, pushedIds) ===
    pushed.length
    ? pushed.length
    : -1;
}

/**
 * Number of leading commits that match `pushed` in order (same comparison as
 * `findConfirmedPrefixLength`). Used when `pushed` is not a full prefix: only
 * the in-order matching front is considered confirmed by comparison (see
 * `applyPushResult` for the commits removed by id).
 */
function countLeadingMatches(
  commits: readonly GeneralUpdateOperation[],
  pushed: readonly GeneralUpdateOperation[],
  commitIds?: string[],
  pushedIds?: string[]
): number {
  const sentIds = alignedIds(pushedIds, pushed.length);
  const ids = idsUsableAgainst(
    commits,
    alignedIds(commitIds, commits.length),
    pushed,
    sentIds
  );
  const max = Math.min(commits.length, pushed.length);
  let i = 0;
  while (
    i < max &&
    isSameCommit(commits[i], ids?.[i], pushed[i], sentIds?.[i])
  ) {
    i++;
  }
  return i;
}

/**
 * The ids of the commits of `s` that `confirmed` (operation id -> the
 * operation the server applied) identifies: those whose id is in it, when
 * the ids of `s` are known (`commitIdsOf`) and do not contradict it (a
 * commit with a confirmed id whose operation differs from the confirmed one
 * makes every id of `s` untrusted: the result is then empty). Legacy ids are
 * never matched.
 */
export function confirmedCommitIds<E>(
  s: EntitySyncState<E>,
  confirmed: ReadonlyMap<string, GeneralUpdateOperation>
): Set<string> {
  const stateIds = commitIdsOf(s);
  if (
    stateIds === undefined ||
    idsContradict(s.commits, stateIds, (id) => confirmed.get(id))
  ) {
    return new Set();
  }
  return new Set(
    stateIds.filter((id) => isTrustedOperationId(id) && confirmed.has(id))
  );
}

/**
 * Removes the commits whose operation id is in `ids` (order of the others
 * kept) and recomputes `head`. Returns `s` when the ids of `s` are unknown
 * (`commitIdsOf`) or none matches. Used for commits known to be applied on
 * the server already (e.g. a push response that could not be applied to the
 * local state).
 *
 * With a map (operation id -> the operation the server applied), only the
 * commits `confirmedCommitIds` identifies are removed: nothing when an id of
 * `s` is on an operation other than its confirmed one.
 */
export function removeCommitsByIds<E>(
  s: EntitySyncState<E>,
  ids: ReadonlySet<string> | ReadonlyMap<string, GeneralUpdateOperation>
): EntitySyncState<E> {
  const stateIds = commitIdsOf(s);
  if (stateIds === undefined) return s;
  const remove: ReadonlySet<string> =
    ids instanceof Map
      ? confirmedCommitIds(s, ids)
      : (ids as ReadonlySet<string>);
  if (!stateIds.some((id) => remove.has(id))) return s;
  const keep = stateIds.map((id) => !remove.has(id));
  return withParts(
    s,
    s.origin,
    s.versionId,
    s.commits.filter((_, i) => keep[i]),
    stateIds.filter((_, i) => keep[i])
  );
}

/**
 * Returns what to push: commits `[0, until)` when `until >= 0`, otherwise all
 * commits (legacy semantics). Returns `null` when there is nothing to push.
 */
export function planPush<E>(
  s: EntitySyncState<E>,
  until?: number
): PushPlan | null {
  const partial = until != null && until >= 0;
  const operations = partial ? s.commits.slice(0, until) : s.commits;
  if (operations.length === 0) return null;
  const stateIds = commitIdsOf(s);
  if (stateIds === undefined) return { baseVersionId: s.versionId, operations };
  const ids = partial ? stateIds.slice(0, until) : stateIds;
  return { baseVersionId: s.versionId, operations, ids };
}

/**
 * Applies a push response.
 *
 * Normal path (`s.versionId === sent.baseVersionId` and `sent.operations` is a
 * prefix of `s.commits`): origin becomes the server entity after the push
 * (diff: `origin + result.operations + sent.operations`; full: `result.entity`),
 * the confirmed commits are removed and the remaining ones are kept.
 *
 * Stale path (versionId moved since the push was sent, or the commits were
 * replaced): the server has applied `sent.operations`, but the diff cannot be
 * placed on the current origin safely. The confirmed commits are removed
 * (those matching `sent.operations` in order from the front, and, with
 * operation ids, any other commit whose trusted id is in `sent.ids`), origin
 * and versionId stay unchanged, and `needsPull` is reported. Keeping the
 * commits would apply them twice on the next push; applying the diff could
 * apply ops twice on origin. A pull from the unchanged versionId resolves the
 * gap.
 *
 * Commits are matched by operation id when both `s` and `sent` have them
 * (see `findConfirmedPrefixLength`), otherwise by reference / deep equality.
 * When an id of `s` equals a sent id but its operation differs from the sent
 * one (also as JSON copies), the ids of `s` are misaligned (e.g. the
 * application rewrote the commits but kept `commitIds`): they are ignored (deep equality
 * decides, nothing is removed by id) and the result has no `commitIds`.
 *
 * Lineage requirement: `s` must descend from the state the push was planned
 * from (only commits appended and push / pull / version-diff results applied
 * since). Without trusted ids the stale path matches `sent.operations` against
 * the current commits by deep equality, so if the application replaced the
 * state meanwhile (re-follow, reset) an equal but new commit would be taken as
 * confirmed and dropped. The caller must discard responses of an older
 * lineage instead of calling this function (`@phenylene/sync-client`'s engine keeps a
 * generation per entity). With trusted ids on both sides such a commit is
 * never taken as confirmed.
 */
export function applyPushResult<E>(
  s: EntitySyncState<E>,
  sent: SentPush,
  result: PushResult<E>
): Transition<E, PushOutcome> {
  const sentIds = alignedIds(sent.ids, sent.operations.length);
  // Ids that contradict the sent ones (an equal id on a different
  // operation) are misaligned: they are neither used nor kept.
  const stateIds = idsUsableAgainst(
    s.commits,
    commitIdsOf(s),
    sent.operations,
    sentIds
  );
  const contradicted = stateIds === undefined && commitIdsOf(s) !== undefined;
  // Ids that are not aligned with the commits can no longer be kept aligned.
  const keptIds = (ids: string[] | undefined) =>
    s.commitIds === undefined ? undefined : ids;
  const leading = countLeadingMatches(
    s.commits,
    sent.operations,
    stateIds,
    sentIds
  );
  if (
    s.versionId === sent.baseVersionId &&
    leading === sent.operations.length
  ) {
    const commits = leading === 0 ? s.commits : s.commits.slice(leading);
    const commitIds = contradicted
      ? undefined
      : leading === 0
        ? s.commitIds
        : keptIds(stateIds?.slice(leading));
    const origin = hasFullEntity(result)
      ? result.entity
      : applyOps(s.origin, [...result.operations, ...sent.operations]);
    return {
      state: withParts(s, origin, result.versionId, commits, commitIds),
      outcome: APPLIED,
    };
  }
  // Stale: the leading matches, plus (with ids) every commit whose trusted
  // id was sent.
  const sentTrusted = new Set(
    (sentIds ?? []).filter((id) => isTrustedOperationId(id))
  );
  const confirmed = s.commits.map(
    (_, i) =>
      i < leading ||
      (stateIds !== undefined &&
        isTrustedOperationId(stateIds[i]) &&
        sentTrusted.has(stateIds[i]))
  );
  if (!confirmed.some((c) => c)) {
    return {
      state: contradicted
        ? withParts(s, s.origin, s.versionId, s.commits, undefined)
        : s,
      outcome: STALE,
    };
  }
  const commits = s.commits.filter((_, i) => !confirmed[i]);
  const commitIds = keptIds(stateIds?.filter((_, i) => !confirmed[i]));
  return {
    state: withParts(s, s.origin, s.versionId, commits, commitIds),
    outcome: STALE,
  };
}

/**
 * Applies a pull response. Local commits are always kept.
 * A response whose base version is not the current versionId is ignored
 * (outcome "stale"), so an older response never rolls state back or applies
 * operations twice.
 */
export function applyPullResult<E>(
  s: EntitySyncState<E>,
  sent: SentPull,
  result: PullResult<E>
): Transition<E, PullOutcome> {
  if (s.versionId !== sent.baseVersionId) return { state: s, outcome: STALE };
  const origin = isPulledDiff(result)
    ? applyOps(s.origin, result.operations)
    : result.entity;
  return {
    state: withParts(s, origin, result.versionId, s.commits, s.commitIds),
    outcome: APPLIED,
  };
}

/**
 * Applies a server version diff when it starts at the current versionId.
 * Otherwise (or without an operation) the state is unchanged and `needsPull`
 * tells whether the local version differs from `diff.versionId`.
 */
export function applyVersionDiff<E>(
  s: EntitySyncState<E>,
  diff: VersionDiffInput
): Transition<E, VersionDiffOutcome> {
  if (diff.operation == null || s.versionId !== diff.prevVersionId) {
    return {
      state: s,
      outcome: { type: "ignored", needsPull: s.versionId !== diff.versionId },
    };
  }
  return {
    state: withParts(
      s,
      applyOps(s.origin, [diff.operation]),
      diff.versionId,
      s.commits,
      s.commitIds
    ),
    outcome: APPLIED,
  };
}
