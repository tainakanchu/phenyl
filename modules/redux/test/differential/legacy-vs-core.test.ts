/**
 * Differential tests: the legacy LocalStateUpdater transitions the middleware
 * used before the switch to @phenyl/sync-core, against the sync-core
 * transitions it uses now.
 *
 * - push response: legacy `follow` (full entity) / `synchronize` (diff)
 *   vs `applyPushResult`.
 * - pull response: legacy `follow` (full entity) / `rebase` (diff)
 *   vs `applyPullResult`.
 * - patch (VersionDiff): `LocalStateUpdater.patch` vs `applyVersionDiff`.
 *   LocalStateUpdater.patch now delegates to applyVersionDiff, so the two must
 *   always agree; the old (buggy) patch is pinned by the characterization
 *   tests ([H2]) instead and has no disagreement category here.
 *
 * Every disagreement is classified by a pure function, from the inputs only,
 * into one of the intentional bug fixes below. A disagreement is accepted only
 * if the core result is exactly the one expected for its class; anything else
 * is "unexpected" and fails the test.
 */
import fc from "fast-check";
import deepEqual from "fast-deep-equal";
import { GeneralUpdateOperation, update } from "sp2";
import {
  EntitySyncState,
  PullResult,
  PushResult,
  SentPull,
  SentPush,
  applyPullResult,
  applyPushResult,
  applyVersionDiff,
  findConfirmedPrefixLength,
} from "@phenyl/sync-core";
import { LocalStateUpdater } from "../../src/local-state-updater";
import { createInitialState } from "../../src/reducer";

type Doc = { id: string; n: number; tags: string[] };
type Info = EntitySyncState<Doc>;

const EN = "counter";
const ID = "e1";

type Category =
  | "agree"
  | "intentional-bug-fix:full-entity-keeps-remaining-commits"
  | "intentional-bug-fix:stale-response-not-applied"
  | "unexpected";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeInfo = (
  origin: Doc,
  versionId: string | null,
  commits: GeneralUpdateOperation[]
): Info => ({
  origin,
  versionId,
  commits,
  head: commits.length === 0 ? null : (update(origin, ...commits) as Doc),
});

const rootOf = (info: Info): any => ({
  ...createInitialState(),
  entities: { [EN]: { [ID]: info } },
});

/** Applies a LocalStateUpdater operation and returns the resulting entity info. */
const runLegacy = (info: Info, makeOp: (root: any) => GeneralUpdateOperation): Info => {
  const root = rootOf(info);
  const next: any = update(root, makeOp(root));
  return next.entities[EN][ID];
};

/** Same comparison as sync-core: number of leading commits matching `pushed`. */
const countLeadingMatches = (
  commits: GeneralUpdateOperation[],
  pushed: GeneralUpdateOperation[]
): number => {
  let i = 0;
  while (i < commits.length && i < pushed.length && deepEqual(commits[i], pushed[i])) i++;
  return i;
};

const isFullPush = (r: PushResult<Doc>): r is Extract<PushResult<Doc>, { entity: Doc }> =>
  r.hasEntity === 1 || r.hasEntity === true;

const isDiffPull = (
  r: PullResult<Doc>
): r is Extract<PullResult<Doc>, { operations: GeneralUpdateOperation[] }> =>
  r.pulled === 1 || r.pulled === true;

// ---------------------------------------------------------------------------
// Legacy transitions (what the middleware did before sync-core)
// ---------------------------------------------------------------------------

function legacyPush(current: Info, sent: SentPush, result: PushResult<Doc>): Info {
  if (isFullPush(result)) {
    return runLegacy(current, (root) =>
      LocalStateUpdater.follow(root, EN, result.entity, result.versionId)
    );
  }
  return runLegacy(current, (root) =>
    LocalStateUpdater.synchronize(
      root,
      { entityName: EN, id: ID, operations: result.operations, versionId: result.versionId as string },
      sent.operations
    )
  );
}

function legacyPull(current: Info, result: PullResult<Doc>): Info {
  if (isDiffPull(result)) {
    return runLegacy(current, (root) =>
      LocalStateUpdater.rebase(root, {
        entityName: EN,
        id: ID,
        operations: result.operations,
        versionId: result.versionId as string,
      })
    );
  }
  return runLegacy(current, (root) =>
    LocalStateUpdater.follow(root, EN, result.entity, result.versionId)
  );
}

// ---------------------------------------------------------------------------
// Pure classifiers
// ---------------------------------------------------------------------------

export function classifyPush(
  current: Info,
  sent: SentPush,
  result: PushResult<Doc>,
  legacy: Info,
  core: { state: Info; outcome: { type: string } }
): Category {
  if (deepEqual(legacy, core.state)) return "agree";
  const isPrefix = findConfirmedPrefixLength(current.commits, sent.operations) >= 0;

  if (current.versionId !== sent.baseVersionId || !isPrefix) {
    // Expected: origin / versionId untouched, the confirmed leading commits
    // removed, needsPull reported.
    const remaining = current.commits.slice(countLeadingMatches(current.commits, sent.operations));
    const ok =
      core.outcome.type === "stale" &&
      core.state.origin === current.origin &&
      core.state.versionId === current.versionId &&
      deepEqual(core.state, makeInfo(current.origin, current.versionId as string | null, remaining));
    return ok ? "intentional-bug-fix:stale-response-not-applied" : "unexpected";
  }

  if (isFullPush(result) && current.commits.length > sent.operations.length) {
    // Expected: origin = server entity, remaining commits kept (legacy follow dropped them).
    const remaining = current.commits.slice(sent.operations.length);
    const ok =
      core.outcome.type === "applied" &&
      deepEqual(core.state, makeInfo(result.entity, result.versionId as string, remaining)) &&
      legacy.commits.length === 0;
    return ok ? "intentional-bug-fix:full-entity-keeps-remaining-commits" : "unexpected";
  }
  return "unexpected";
}

export function classifyPull(
  current: Info,
  sent: SentPull,
  result: PullResult<Doc>,
  legacy: Info,
  core: { state: Info; outcome: { type: string } }
): Category {
  if (deepEqual(legacy, core.state)) return "agree";

  if (current.versionId !== sent.baseVersionId) {
    const ok = core.outcome.type === "stale" && core.state === current;
    return ok ? "intentional-bug-fix:stale-response-not-applied" : "unexpected";
  }

  if (!isDiffPull(result) && current.commits.length > 0) {
    const ok =
      core.outcome.type === "applied" &&
      deepEqual(core.state, makeInfo(result.entity, result.versionId as string, current.commits)) &&
      legacy.commits.length === 0;
    return ok ? "intentional-bug-fix:full-entity-keeps-remaining-commits" : "unexpected";
  }
  return "unexpected";
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const opArb: fc.Arbitrary<GeneralUpdateOperation> = fc.constantFrom<GeneralUpdateOperation>(
  { $inc: { n: 1 } },
  { $inc: { n: 10 } },
  { $set: { n: 5 } },
  { $push: { tags: "x" } },
  { $push: { tags: "y" } }
);

const docArb: fc.Arbitrary<Doc> = fc
  .record({
    n: fc.integer({ min: 0, max: 50 }),
    tags: fc.array(fc.constantFrom("a", "b"), { maxLength: 2 }),
  })
  .map((d) => ({ id: ID, ...d }));

const versionArb = fc.constantFrom<string | null>("v0", "v1", null);

/** Rarely present (weight 1 of 3). */
const sometimes = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.oneof(
    { arbitrary: fc.constant(undefined), weight: 2 },
    { arbitrary: arb, weight: 1 }
  );

/** How the local state changed between sending a request and its response. */
const changesArb = fc.record({
  /** Local commits made after sending. */
  later: fc.array(opArb, { maxLength: 2 }),
  /** versionId moved meanwhile (e.g. a VersionDiff or another response). */
  moved: sometimes(fc.record({ op: opArb, versionId: fc.constantFrom("m1", "m2") })),
  /** Commits replaced meanwhile (e.g. follow / revert). */
  replaced: sometimes(fc.array(opArb, { maxLength: 3 })),
});

type Changes = {
  later: GeneralUpdateOperation[];
  moved?: { op: GeneralUpdateOperation; versionId: string };
  replaced?: GeneralUpdateOperation[];
};

const applyChanges = (atSend: Info, c: Changes): Info => {
  const commits = c.replaced ?? [...atSend.commits, ...c.later];
  const origin = c.moved ? (update(atSend.origin, c.moved.op) as Doc) : atSend.origin;
  const versionId = c.moved ? c.moved.versionId : (atSend.versionId as string | null);
  return makeInfo(origin, versionId, commits);
};

const pushResultArb: fc.Arbitrary<PushResult<Doc>> = fc.oneof(
  fc.record({
    hasEntity: fc.constant(0 as const),
    operations: fc.array(opArb, { maxLength: 2 }),
    versionId: fc.constantFrom("r1", "r2"),
  }),
  fc.record({
    hasEntity: fc.constant(1 as const),
    entity: docArb,
    versionId: fc.constantFrom("r1", "r2"),
  })
);

const pullResultArb: fc.Arbitrary<PullResult<Doc>> = fc.oneof(
  fc.record({
    pulled: fc.constant(1 as const),
    operations: fc.array(opArb, { maxLength: 2 }),
    versionId: fc.constantFrom("r1", "r2"),
  }),
  fc.record({
    entity: docArb,
    versionId: fc.constantFrom("r1", "r2"),
  })
);

const NUM_RUNS = 1000;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("differential: legacy LocalStateUpdater vs @phenyl/sync-core", () => {
  it("push response: legacy follow/synchronize vs applyPushResult", () => {
    const counts: Record<string, number> = {};
    fc.assert(
      fc.property(
        docArb,
        versionArb,
        fc.array(opArb, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        changesArb,
        pushResultArb,
        (origin, versionId, commits, seed, changes, result) => {
          const atSend = makeInfo(origin, versionId, commits);
          const sent: SentPush = {
            baseVersionId: atSend.versionId,
            operations: commits.slice(0, 1 + (seed % commits.length)),
          };
          const current = applyChanges(atSend, changes);
          const legacy = legacyPush(current, sent, result);
          const core = applyPushResult(current, sent, result);
          const category = classifyPush(current, sent, result, legacy, core);
          counts[category] = (counts[category] || 0) + 1;

          // The subset where both must agree.
          const mustAgree =
            current.versionId === sent.baseVersionId &&
            findConfirmedPrefixLength(current.commits, sent.operations) >= 0 &&
            !isFullPush(result);
          if (mustAgree) expect(core.state).toEqual(legacy);
          expect(category).not.toBe("unexpected");
        }
      ),
      { numRuns: NUM_RUNS }
    );
    expect(counts["unexpected"]).toBeUndefined();
    expect(counts["agree"]).toBeGreaterThan(0);
    expect(counts["intentional-bug-fix:stale-response-not-applied"]).toBeGreaterThan(0);
    expect(counts["intentional-bug-fix:full-entity-keeps-remaining-commits"]).toBeGreaterThan(0);
  });

  it("pull response: legacy follow/rebase vs applyPullResult", () => {
    const counts: Record<string, number> = {};
    fc.assert(
      fc.property(
        docArb,
        versionArb,
        fc.array(opArb, { maxLength: 3 }),
        changesArb,
        pullResultArb,
        (origin, versionId, commits, changes, result) => {
          const atSend = makeInfo(origin, versionId, commits);
          const sent: SentPull = { baseVersionId: atSend.versionId };
          const current = applyChanges(atSend, changes);
          const legacy = legacyPull(current, result);
          const core = applyPullResult(current, sent, result);
          const category = classifyPull(current, sent, result, legacy, core);
          counts[category] = (counts[category] || 0) + 1;

          const mustAgree =
            current.versionId === sent.baseVersionId &&
            (isDiffPull(result) || current.commits.length === 0);
          if (mustAgree) expect(core.state).toEqual(legacy);
          expect(category).not.toBe("unexpected");
        }
      ),
      { numRuns: NUM_RUNS }
    );
    expect(counts["unexpected"]).toBeUndefined();
    expect(counts["agree"]).toBeGreaterThan(0);
    expect(counts["intentional-bug-fix:stale-response-not-applied"]).toBeGreaterThan(0);
    expect(counts["intentional-bug-fix:full-entity-keeps-remaining-commits"]).toBeGreaterThan(0);
  });

  it("patch: LocalStateUpdater.patch vs applyVersionDiff always agree", () => {
    fc.assert(
      fc.property(
        docArb,
        versionArb,
        fc.array(opArb, { maxLength: 3 }),
        fc.constantFrom<string | null>("v0", "v1", null, "other"),
        fc.constantFrom("w1", "w2"),
        fc.option(opArb, { nil: undefined }),
        (origin, versionId, commits, prevVersionId, nextVersionId, operation) => {
          const current = makeInfo(origin, versionId, commits);
          const diff: any = {
            entityName: EN,
            id: ID,
            prevVersionId,
            versionId: nextVersionId,
            ...(operation ? { operation } : {}),
          };
          const legacy = runLegacy(current, (root) => LocalStateUpdater.patch(root, diff));
          const core = applyVersionDiff(current, diff);
          expect(legacy).toEqual(core.state);
          if (core.outcome.type === "ignored") expect(legacy).toBe(current);
        }
      ),
      { numRuns: NUM_RUNS }
    );
  });
});

describe("differential classifiers", () => {
  const A = { $inc: { n: 1 } };
  const B = { $inc: { n: 10 } };
  const origin: Doc = { id: ID, n: 0, tags: [] };

  it("flags a core result that is wrong for its class as unexpected", () => {
    const current = makeInfo(origin, "v0", [A, B]);
    const sent: SentPush = { baseVersionId: "v0", operations: [A] };
    const result: PushResult<Doc> = { hasEntity: 1, entity: { id: ID, n: 1, tags: [] }, versionId: "r1" };
    const legacy = legacyPush(current, sent, result);
    const core = applyPushResult(current, sent, result);
    expect(classifyPush(current, sent, result, legacy, core)).toBe(
      "intentional-bug-fix:full-entity-keeps-remaining-commits"
    );
    // A core that drops B too would not be an accepted fix.
    const wrong = { state: makeInfo(result.entity, "r1", []), outcome: { type: "applied" } };
    const legacyKeeping = makeInfo(result.entity, "r1", [B]);
    expect(classifyPush(current, sent, result, legacyKeeping, wrong)).toBe("unexpected");
  });

  it("a disagreement on a normal diff push is unexpected", () => {
    const current = makeInfo(origin, "v0", [A]);
    const sent: SentPush = { baseVersionId: "v0", operations: [A] };
    const result: PushResult<Doc> = { hasEntity: 0, operations: [], versionId: "r1" };
    const legacy = legacyPush(current, sent, result);
    const wrong = { state: makeInfo(origin, "r1", []), outcome: { type: "applied" } };
    expect(classifyPush(current, sent, result, legacy, wrong)).toBe("unexpected");
  });

  it("stale pull: core must leave the state untouched", () => {
    const current = makeInfo(origin, "v1", [A]);
    const sent: SentPull = { baseVersionId: "v0" };
    const result: PullResult<Doc> = { pulled: 1, operations: [B], versionId: "r1" };
    const legacy = legacyPull(current, result);
    const core = applyPullResult(current, sent, result);
    expect(classifyPull(current, sent, result, legacy, core)).toBe(
      "intentional-bug-fix:stale-response-not-applied"
    );
    const wrong = { state: { ...current }, outcome: { type: "stale" } };
    expect(classifyPull(current, sent, result, legacy, wrong)).toBe("unexpected");
  });
});
