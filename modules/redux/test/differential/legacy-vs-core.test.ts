/**
 * Differential tests: the legacy LocalStateUpdater transitions the middleware
 * used before the switch to @phenylene/sync-core, against the sync-core
 * transitions it uses now.
 *
 * The legacy side is a FROZEN copy of v4.2.0 (commit 3cbcd16) in
 * ./legacy/, not src/: src/ delegates to sync-core (e.g. `patch`) and may
 * change further, which would make the oracle drift or become circular.
 *
 * - push response: legacy `follow` (full entity) / `synchronize` (diff)
 *   vs `applyPushResult`.
 * - pull response: legacy `follow` (full entity) / `rebase` (diff)
 *   vs `applyPullResult`.
 * - patch (VersionDiff): legacy `patch` vs `applyVersionDiff`.
 *
 * Every disagreement is classified by a pure function, from the inputs only,
 * into one of the intentional bug fixes below. A disagreement is accepted only
 * if the core result is exactly the one expected for its class (and, for
 * patch, the legacy result has exactly the known buggy shape); anything else
 * is "unexpected" and fails the test.
 *
 * Caveat: the expected result of the "stale-response-not-applied" class for
 * push is computed with the same rule as the core (leading commits matching
 * the sent operations by deep equality are removed). That class is therefore
 * not an independent oracle: it checks consistency with the documented rule,
 * not the rule itself (see sync-core's unit tests and docs/synchronization.md).
 */
import { describe, it, expect } from "vitest";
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
} from "@phenylene/sync-core";
import { LocalStateUpdater } from "./legacy/legacy-local-state-updater";

type Doc = { id: string; n: number; tags: string[] };
type Info = EntitySyncState<Doc>;

const EN = "counter";
const ID = "e1";

type Category =
  | "agree"
  | "intentional-bug-fix:full-entity-keeps-remaining-commits"
  | "intentional-bug-fix:stale-response-not-applied"
  | "intentional-bug-fix:patch-applies-operation"
  | "intentional-bug-fix:patch-without-operation-ignored"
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
  entities: { [EN]: { [ID]: info } },
  unreachedCommits: [],
  network: { requests: [], isOnline: true },
});

/** Applies a LocalStateUpdater operation and returns the resulting entity info. */
const runLegacy = (
  info: Info,
  makeOp: (root: any) => GeneralUpdateOperation
): Info => {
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
  while (
    i < commits.length &&
    i < pushed.length &&
    deepEqual(commits[i], pushed[i])
  )
    i++;
  return i;
};

const isFullPush = (
  r: PushResult<Doc>
): r is Extract<PushResult<Doc>, { entity: Doc }> =>
  r.hasEntity === 1 || r.hasEntity === true;

const isDiffPull = (
  r: PullResult<Doc>
): r is Extract<PullResult<Doc>, { operations: GeneralUpdateOperation[] }> =>
  r.pulled === 1 || r.pulled === true;

// ---------------------------------------------------------------------------
// Legacy transitions (what the middleware did before sync-core)
// ---------------------------------------------------------------------------

function legacyPush(
  current: Info,
  sent: SentPush,
  result: PushResult<Doc>
): Info {
  if (isFullPush(result)) {
    return runLegacy(current, (root) =>
      LocalStateUpdater.follow(root, EN, result.entity, result.versionId)
    );
  }
  return runLegacy(current, (root) =>
    LocalStateUpdater.synchronize(
      root,
      {
        entityName: EN,
        id: ID,
        operations: result.operations,
        versionId: result.versionId as string,
      },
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
  const isPrefix =
    findConfirmedPrefixLength(current.commits, sent.operations) >= 0;

  if (current.versionId !== sent.baseVersionId || !isPrefix) {
    // Expected: origin / versionId untouched, the confirmed leading commits
    // removed, needsPull reported.
    const remaining = current.commits.slice(
      countLeadingMatches(current.commits, sent.operations)
    );
    const ok =
      core.outcome.type === "stale" &&
      core.state.origin === current.origin &&
      core.state.versionId === current.versionId &&
      deepEqual(
        core.state,
        makeInfo(current.origin, current.versionId as string | null, remaining)
      );
    return ok ? "intentional-bug-fix:stale-response-not-applied" : "unexpected";
  }

  if (isFullPush(result) && current.commits.length > sent.operations.length) {
    // Expected: origin = server entity, remaining commits kept (legacy follow dropped them).
    const remaining = current.commits.slice(sent.operations.length);
    const ok =
      core.outcome.type === "applied" &&
      deepEqual(
        core.state,
        makeInfo(result.entity, result.versionId as string, remaining)
      ) &&
      legacy.commits.length === 0;
    return ok
      ? "intentional-bug-fix:full-entity-keeps-remaining-commits"
      : "unexpected";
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
      deepEqual(
        core.state,
        makeInfo(result.entity, result.versionId as string, current.commits)
      ) &&
      legacy.commits.length === 0;
    return ok
      ? "intentional-bug-fix:full-entity-keeps-remaining-commits"
      : "unexpected";
  }
  return "unexpected";
}

type DiffInput = {
  prevVersionId: string | null;
  versionId: string;
  operation?: GeneralUpdateOperation;
};

export function classifyPatch(
  current: Info,
  diff: DiffInput,
  legacy: Info,
  core: { state: Info; outcome: { type: string } }
): Category {
  if (deepEqual(legacy, core.state)) return "agree";
  if (current.versionId !== diff.prevVersionId) return "unexpected";

  // Legacy (bug): versionId bumped, origin NOT updated, head recomputed
  // (non-null even without commits).
  const legacyBuggyShape =
    deepEqual(legacy.origin, current.origin) &&
    legacy.versionId === diff.versionId &&
    deepEqual(legacy.commits, current.commits) &&
    deepEqual(legacy.head, update(current.origin, ...current.commits));
  if (!legacyBuggyShape) return "unexpected";

  if (diff.operation) {
    const ok =
      core.outcome.type === "applied" &&
      deepEqual(
        core.state,
        makeInfo(
          update(current.origin, diff.operation) as Doc,
          diff.versionId,
          current.commits
        )
      );
    return ok ? "intentional-bug-fix:patch-applies-operation" : "unexpected";
  }
  const ok = core.outcome.type === "ignored" && core.state === current;
  return ok
    ? "intentional-bug-fix:patch-without-operation-ignored"
    : "unexpected";
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const opArb: fc.Arbitrary<GeneralUpdateOperation> =
  fc.constantFrom<GeneralUpdateOperation>(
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
  moved: sometimes(
    fc.record({ op: opArb, versionId: fc.constantFrom("m1", "m2") })
  ),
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
  const origin = c.moved
    ? (update(atSend.origin, c.moved.op) as Doc)
    : atSend.origin;
  const versionId = c.moved
    ? c.moved.versionId
    : (atSend.versionId as string | null);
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

describe("differential: legacy LocalStateUpdater vs @phenylene/sync-core", () => {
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
    expect(
      counts["intentional-bug-fix:stale-response-not-applied"]
    ).toBeGreaterThan(0);
    expect(
      counts["intentional-bug-fix:full-entity-keeps-remaining-commits"]
    ).toBeGreaterThan(0);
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
    expect(
      counts["intentional-bug-fix:stale-response-not-applied"]
    ).toBeGreaterThan(0);
    expect(
      counts["intentional-bug-fix:full-entity-keeps-remaining-commits"]
    ).toBeGreaterThan(0);
  });

  it("patch: legacy patch vs applyVersionDiff", () => {
    const counts: Record<string, number> = {};
    fc.assert(
      fc.property(
        docArb,
        versionArb,
        fc.array(opArb, { maxLength: 3 }),
        fc.constantFrom<string | null>("v0", "v1", null, "other"),
        fc.constantFrom("w1", "w2"),
        fc.option(opArb, { nil: undefined }),
        (
          origin,
          versionId,
          commits,
          prevVersionId,
          nextVersionId,
          operation
        ) => {
          const current = makeInfo(origin, versionId, commits);
          const diff: DiffInput = {
            prevVersionId,
            versionId: nextVersionId,
            ...(operation ? { operation } : {}),
          };
          const legacy = runLegacy(current, (root) =>
            LocalStateUpdater.patch(root, {
              entityName: EN,
              id: ID,
              ...diff,
            } as any)
          );
          const core = applyVersionDiff(current, diff);
          const category = classifyPatch(current, diff, legacy, core);
          counts[category] = (counts[category] || 0) + 1;

          // Both ignore a diff that does not start at the local versionId.
          if (current.versionId !== prevVersionId) {
            expect(core.outcome.type).toBe("ignored");
            expect(core.state).toBe(current);
            expect(legacy).toEqual(current);
          }
          expect(category).not.toBe("unexpected");
        }
      ),
      { numRuns: NUM_RUNS }
    );
    expect(counts["unexpected"]).toBeUndefined();
    expect(counts["agree"]).toBeGreaterThan(0);
    expect(
      counts["intentional-bug-fix:patch-applies-operation"]
    ).toBeGreaterThan(0);
    expect(
      counts["intentional-bug-fix:patch-without-operation-ignored"]
    ).toBeGreaterThan(0);
  });
});

describe("differential classifiers", () => {
  const A = { $inc: { n: 1 } };
  const B = { $inc: { n: 10 } };
  const origin: Doc = { id: ID, n: 0, tags: [] };

  it("flags a core result that is wrong for its class as unexpected", () => {
    const current = makeInfo(origin, "v0", [A, B]);
    const sent: SentPush = { baseVersionId: "v0", operations: [A] };
    const result: PushResult<Doc> = {
      hasEntity: 1,
      entity: { id: ID, n: 1, tags: [] },
      versionId: "r1",
    };
    const legacy = legacyPush(current, sent, result);
    const core = applyPushResult(current, sent, result);
    expect(classifyPush(current, sent, result, legacy, core)).toBe(
      "intentional-bug-fix:full-entity-keeps-remaining-commits"
    );
    // A core that drops B too would not be an accepted fix.
    const wrong = {
      state: makeInfo(result.entity, "r1", []),
      outcome: { type: "applied" },
    };
    const legacyKeeping = makeInfo(result.entity, "r1", [B]);
    expect(classifyPush(current, sent, result, legacyKeeping, wrong)).toBe(
      "unexpected"
    );
  });

  it("a disagreement on a normal diff push is unexpected", () => {
    const current = makeInfo(origin, "v0", [A]);
    const sent: SentPush = { baseVersionId: "v0", operations: [A] };
    const result: PushResult<Doc> = {
      hasEntity: 0,
      operations: [],
      versionId: "r1",
    };
    const legacy = legacyPush(current, sent, result);
    const wrong = {
      state: makeInfo(origin, "r1", []),
      outcome: { type: "applied" },
    };
    expect(classifyPush(current, sent, result, legacy, wrong)).toBe(
      "unexpected"
    );
  });

  it("patch: only the known legacy bug shape is accepted", () => {
    const current = makeInfo(origin, "v0", []);
    const diff: DiffInput = {
      prevVersionId: "v0",
      versionId: "w1",
      operation: A,
    };
    const legacy = runLegacy(current, (root) =>
      LocalStateUpdater.patch(root, { entityName: EN, id: ID, ...diff } as any)
    );
    expect(legacy.versionId).toBe("w1");
    expect(legacy.origin).toEqual(origin);
    expect(legacy.head).toEqual(origin); // non-null head with no commits
    const core = applyVersionDiff(current, diff);
    expect(classifyPatch(current, diff, legacy, core)).toBe(
      "intentional-bug-fix:patch-applies-operation"
    );
    // A core that bumps versionId without applying the op is not a fix.
    const wrong = {
      state: makeInfo(origin, "w1", []),
      outcome: { type: "applied" },
    };
    expect(classifyPatch(current, diff, legacy, wrong)).toBe("unexpected");
  });

  it("stale pull: core must leave the state untouched", () => {
    const current = makeInfo(origin, "v1", [A]);
    const sent: SentPull = { baseVersionId: "v0" };
    const result: PullResult<Doc> = {
      pulled: 1,
      operations: [B],
      versionId: "r1",
    };
    const legacy = legacyPull(current, result);
    const core = applyPullResult(current, sent, result);
    expect(classifyPull(current, sent, result, legacy, core)).toBe(
      "intentional-bug-fix:stale-response-not-applied"
    );
    const wrong = { state: { ...current }, outcome: { type: "stale" } };
    expect(classifyPull(current, sent, result, legacy, wrong)).toBe(
      "unexpected"
    );
  });
});
