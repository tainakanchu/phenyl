import { GeneralUpdateOperation, update } from "sp2";
import deepEqual from "fast-deep-equal";

/**
 * Local sync state of a single entity.
 *
 * Structurally identical to `LocalEntityInfo` in `@phenyl/interfaces`, so that
 * adapters (e.g. `@phenyl/redux`) can use it without conversion.
 *
 * Invariant I1: `head === null` iff `commits.length === 0`; otherwise
 * `head` deep-equals `update(origin, ...commits)`.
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
};

/** A push request derived from a state (see `planPush`). */
export type PushPlan = {
  baseVersionId: string | null | undefined;
  operations: GeneralUpdateOperation[];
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
const STALE: StaleOutcome = { type: "stale", needsPull: true };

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
  commits: GeneralUpdateOperation[]
): EntitySyncState<E> {
  const sameOrigin = origin === s.origin;
  const sameCommits = commits === s.commits;
  if (sameOrigin && sameCommits && versionId === s.versionId) return s;
  const head =
    sameOrigin && sameCommits ? s.head : computeHead(origin, commits);
  return { origin, versionId, commits, head };
}

function isSameOperation(
  a: GeneralUpdateOperation,
  b: GeneralUpdateOperation
): boolean {
  return a === b || deepEqual(a, b);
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

/** Creates a fresh state following `entity` at `versionId`, with no commits. */
export function follow<E>(
  entity: E,
  versionId: string | null | undefined
): EntitySyncState<E> {
  return { origin: entity, versionId, commits: [], head: null };
}

/** Appends a local operation and recomputes `head` incrementally. */
export function commit<E>(
  s: EntitySyncState<E>,
  op: GeneralUpdateOperation
): EntitySyncState<E> {
  return {
    origin: s.origin,
    versionId: s.versionId,
    commits: [...s.commits, op],
    head: applyOps(getHead(s), [op]),
  };
}

/** Replaces `origin` / `versionId`, keeps all commits and recomputes `head`. */
export function rebaseOnto<E>(
  s: EntitySyncState<E>,
  newOrigin: E,
  newVersionId: string | null | undefined
): EntitySyncState<E> {
  return withParts(s, newOrigin, newVersionId, s.commits);
}

/**
 * Returns `pushed.length` when `pushed` is a prefix of `commits`, else -1.
 *
 * Operations are compared by reference first and then with fast-deep-equal,
 * because the commits array may have been rehydrated or copied (e.g. persisted
 * store, structured clone) after the push was planned, so references alone are
 * not reliable.
 */
export function findConfirmedPrefixLength(
  commits: readonly GeneralUpdateOperation[],
  pushed: readonly GeneralUpdateOperation[]
): number {
  if (pushed.length > commits.length) return -1;
  for (let i = 0; i < pushed.length; i++) {
    if (!isSameOperation(commits[i], pushed[i])) return -1;
  }
  return pushed.length;
}

/**
 * Number of leading commits that match `pushed` in order (same comparison as
 * `findConfirmedPrefixLength`). Used when `pushed` is not a full prefix: only
 * the in-order matching front is considered confirmed, nothing after the first
 * mismatch is touched.
 */
function countLeadingMatches(
  commits: readonly GeneralUpdateOperation[],
  pushed: readonly GeneralUpdateOperation[]
): number {
  const max = Math.min(commits.length, pushed.length);
  let i = 0;
  while (i < max && isSameOperation(commits[i], pushed[i])) i++;
  return i;
}

/**
 * Returns what to push: commits `[0, until)` when `until >= 0`, otherwise all
 * commits (legacy semantics). Returns `null` when there is nothing to push.
 */
export function planPush<E>(
  s: EntitySyncState<E>,
  until?: number
): PushPlan | null {
  const operations =
    until != null && until >= 0 ? s.commits.slice(0, until) : s.commits;
  if (operations.length === 0) return null;
  return { baseVersionId: s.versionId, operations };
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
 * placed on the current origin safely. The confirmed commits are removed (only
 * those matching `sent.operations` in order from the front), origin and
 * versionId stay unchanged, and `needsPull` is reported. Keeping the commits
 * would apply them twice on the next push; applying the diff could apply ops
 * twice on origin. A pull from the unchanged versionId resolves the gap.
 *
 * Lineage requirement: `s` must descend from the state the push was planned
 * from (only commits appended and push / pull / version-diff results applied
 * since). The stale path matches `sent.operations` against the current
 * commits by deep equality, so if the application replaced the state meanwhile
 * (re-follow, reset) an equal but new commit would be taken as confirmed and
 * dropped. The caller must discard responses of an older lineage instead of
 * calling this function (`@phenyl/redux` keeps a generation per entity).
 */
export function applyPushResult<E>(
  s: EntitySyncState<E>,
  sent: SentPush,
  result: PushResult<E>
): Transition<E, PushOutcome> {
  const prefixLength = findConfirmedPrefixLength(s.commits, sent.operations);
  if (s.versionId === sent.baseVersionId && prefixLength >= 0) {
    const commits =
      prefixLength === 0 ? s.commits : s.commits.slice(prefixLength);
    const origin = hasFullEntity(result)
      ? result.entity
      : applyOps(s.origin, [...result.operations, ...sent.operations]);
    return {
      state: withParts(s, origin, result.versionId, commits),
      outcome: APPLIED,
    };
  }
  const confirmed =
    prefixLength >= 0
      ? prefixLength
      : countLeadingMatches(s.commits, sent.operations);
  const commits = confirmed === 0 ? s.commits : s.commits.slice(confirmed);
  return {
    state: withParts(s, s.origin, s.versionId, commits),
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
    state: withParts(s, origin, result.versionId, s.commits),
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
      s.commits
    ),
    outcome: APPLIED,
  };
}
