/**
 * Operation ids (ADR-0007): commits carry client-generated ids
 * (`commitIds`), and confirmed commits are matched by id when both the state
 * and the sent push have them.
 */
import { describe, it, expect } from "vitest";
import { GeneralUpdateOperation } from "sp2";
import {
  LEGACY_OPERATION_ID_PREFIX,
  applyPullResult,
  applyPushResult,
  applyVersionDiff,
  commit,
  commitIdsOf,
  confirmedCommitIds,
  ensureCommitIds,
  findConfirmedPrefixLength,
  follow,
  isTrustedOperationId,
  planPush,
  rebaseOnto,
  removeCommitsByIds,
} from "../src";

/** A deep copy that shares no references (as a persisted / restored state). */
const jsonClone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type Item = { id: string; count: number; tags: string[] };

const entity: Item = { id: "e1", count: 0, tags: [] };
const opA: GeneralUpdateOperation = { $inc: { count: 1 } };
const opB: GeneralUpdateOperation = { $push: { tags: "b" } };
const legacy = (n: number | string) => `${LEGACY_OPERATION_ID_PREFIX}${n}`;

describe("operation ids: bookkeeping", () => {
  it("commit appends the id; a state without commits has the ids []", () => {
    const s0 = follow(entity, "v1");
    expect(s0).not.toHaveProperty("commitIds");
    expect(commitIdsOf(s0)).toEqual([]);
    const s1 = commit(s0, opA, "a");
    const s2 = commit(s1, opB, "b");
    expect(s2.commitIds).toEqual(["a", "b"]);
    expect(s2.commits).toEqual([opA, opB]);
  });

  it("commit without an id drops the ids (they could not stay aligned)", () => {
    const s = commit(commit(follow(entity, "v1"), opA, "a"), opB);
    expect(s).not.toHaveProperty("commitIds");
    expect(commitIdsOf(s)).toBeUndefined();
  });

  it("commit with an id on a state whose ids are unknown throws", () => {
    const s = commit(follow(entity, "v1"), opA);
    expect(() => commit(s, opB, "b")).toThrow(/ensureCommitIds/);
  });

  it("ensureCommitIds keeps aligned ids and assigns legacy ids otherwise", () => {
    const aligned = commit(follow(entity, "v1"), opA, "a");
    expect(ensureCommitIds(aligned, () => "x")).toBe(aligned);
    const noIds = commit(commit(follow(entity, "v1"), opA), opB);
    let n = 0;
    const ensured = ensureCommitIds(noIds, () => String(n++));
    expect(ensured.commitIds).toEqual([legacy(0), legacy(1)]);
    expect(ensured.commits).toBe(noIds.commits);
    const misaligned = { ...aligned, commitIds: ["a", "extra"] };
    expect(ensureCommitIds(misaligned, () => "z").commitIds).toEqual([
      legacy("z"),
    ]);
    const empty = follow(entity, "v1");
    expect(ensureCommitIds(empty, () => "x")).toBe(empty);
  });

  it("isTrustedOperationId", () => {
    expect(isTrustedOperationId("a")).toBe(true);
    expect(isTrustedOperationId(legacy(1))).toBe(false);
    expect(isTrustedOperationId(undefined)).toBe(false);
  });

  it("planPush carries the ids of the planned commits", () => {
    const s = commit(commit(follow(entity, "v1"), opA, "a"), opB, "b");
    expect(planPush(s)).toEqual({
      baseVersionId: "v1",
      operations: [opA, opB],
      ids: ["a", "b"],
    });
    expect(planPush(s, 1)!.ids).toEqual(["a"]);
    expect(planPush(commit(follow(entity, "v1"), opA))).not.toHaveProperty(
      "ids"
    );
  });

  it("pull, version diff and rebase keep the ids", () => {
    const s = commit(follow(entity, "v1"), opA, "a");
    expect(rebaseOnto(s, { ...entity, count: 5 }, "v2").commitIds).toEqual([
      "a",
    ]);
    expect(
      applyPullResult(
        s,
        { baseVersionId: "v1" },
        { pulled: 1, operations: [opB], versionId: "v2" }
      ).state.commitIds
    ).toEqual(["a"]);
    expect(
      applyVersionDiff(s, {
        prevVersionId: "v1",
        versionId: "v2",
        operation: opB,
      }).state.commitIds
    ).toEqual(["a"]);
  });

  it("removeCommitsByIds removes by id, keeps order and recomputes head", () => {
    const s = commit(
      commit(commit(follow(entity, "v1"), opA, "a"), opB, "b"),
      opA,
      "c"
    );
    const r = removeCommitsByIds(s, new Set(["a", "c"]));
    expect(r.commits).toEqual([opB]);
    expect(r.commitIds).toEqual(["b"]);
    expect(r.head).toEqual({ ...entity, tags: ["b"] });
    expect(removeCommitsByIds(s, new Set(["zz"]))).toBe(s);
    const all = removeCommitsByIds(s, new Set(["a", "b", "c"]));
    expect(all.commits).toEqual([]);
    expect(all.commitIds).toEqual([]);
    expect(all.head).toBeNull();
  });
});

describe("operation ids: applyPushResult", () => {
  it("normal path: the confirmed ids are removed with their commits", () => {
    const s1 = commit(follow(entity, "v1"), opA, "a");
    const plan = planPush(s1)!;
    const s2 = commit(s1, opB, "b");
    const { state, outcome } = applyPushResult(s2, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("applied");
    expect(state.commits).toEqual([opB]);
    expect(state.commitIds).toEqual(["b"]);
    expect(state.origin.count).toBe(1);
  });

  it("an equal operation committed again after a re-follow is not confirmed (was: KNOWN RISK of the deep-equal fallback)", () => {
    const s = commit(follow(entity, "v1"), { $inc: { count: 1 } }, "a1");
    const plan = planPush(s)!;
    const refollowed = commit(
      follow(entity, "v1"),
      { $inc: { count: 1 } },
      "a3"
    );
    const { state, outcome } = applyPushResult(refollowed, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("stale");
    expect(state).toBe(refollowed);
    expect(state.commits).toEqual([{ $inc: { count: 1 } }]);
    expect(state.commitIds).toEqual(["a3"]);
  });

  it("rehydrated commits (copies) with the same ids are confirmed", () => {
    const s = commit(follow(entity, "v1"), opA, "a");
    const plan = planPush(s)!;
    const copy = jsonClone(s);
    const { state, outcome } = applyPushResult(copy, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("applied");
    expect(state.commits).toEqual([]);
    expect(state.commitIds).toEqual([]);
  });

  it("stale path removes every commit whose trusted id was sent, keeping the order of the rest", () => {
    // [a, x, b]: a and b were sent; x was committed in between by a state
    // that is not a continuation (e.g. restored). Only by id can b be found.
    const s = commit(
      commit(commit(follow(entity, "v2"), opA, "a"), opB, "x"),
      opA,
      "b"
    );
    const { state, outcome } = applyPushResult(
      s,
      { baseVersionId: "v1", operations: [opA, opA], ids: ["a", "b"] },
      { hasEntity: 0, operations: [], versionId: "v3" }
    );
    expect(outcome.type).toBe("stale");
    expect(state.commits).toEqual([opB]);
    expect(state.commitIds).toEqual(["x"]);
    expect(state.versionId).toBe("v2");
  });

  it("legacy ids fall back to deep equality", () => {
    const s = ensureCommitIds(commit(follow(entity, "v1"), opA), () => "1");
    // Sent with another legacy id (normalized twice): still confirmed.
    const { state, outcome } = applyPushResult(
      s,
      { baseVersionId: "v1", operations: [opA], ids: [legacy(9)] },
      { hasEntity: 0, operations: [], versionId: "v2" }
    );
    expect(outcome.type).toBe("applied");
    expect(state.commits).toEqual([]);
    expect(state.commitIds).toEqual([]);
  });

  it("without ids on the sent side, deep equality decides (as before)", () => {
    const s = commit(follow(entity, "v1"), opA, "a");
    const { state, outcome } = applyPushResult(
      s,
      { baseVersionId: "v1", operations: [{ $inc: { count: 1 } }] },
      { hasEntity: 0, operations: [], versionId: "v2" }
    );
    expect(outcome.type).toBe("applied");
    expect(state.commitIds).toEqual([]);
  });

  it("a state without ids stays without ids", () => {
    const s = commit(commit(follow(entity, "v1"), opA), opB);
    const { state } = applyPushResult(
      s,
      { baseVersionId: "v1", operations: [opA] },
      { hasEntity: 0, operations: [], versionId: "v2" }
    );
    expect(state.commits).toEqual([opB]);
    expect(state).not.toHaveProperty("commitIds");
  });

  it("misaligned ids (a commit appended without its id) are dropped, never shifted onto other commits", () => {
    const aligned = commit(follow(entity, "v1"), opA, "a");
    const plan = planPush(aligned)!;
    // e.g. the public LocalStateUpdater.commit while the push is in flight.
    const misaligned = { ...commit(aligned, opB), commitIds: ["a"] };
    const normal = applyPushResult(misaligned, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(normal.outcome.type).toBe("applied");
    expect(normal.state.commits).toEqual([opB]);
    expect(normal.state).not.toHaveProperty("commitIds");
    const stale = applyPushResult({ ...misaligned, versionId: "v2" }, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v3",
    });
    expect(stale.outcome.type).toBe("stale");
    expect(stale.state.commits).toEqual([opB]);
    expect(stale.state).not.toHaveProperty("commitIds");
  });

  it("findConfirmedPrefixLength by id", () => {
    expect(findConfirmedPrefixLength([opA], [opA], ["a"], ["a"])).toBe(1);
    expect(findConfirmedPrefixLength([opA], [opA], ["a"], ["other"])).toBe(-1);
    // Ids of another length are ignored.
    expect(findConfirmedPrefixLength([opA], [opA], ["a", "b"], ["z"])).toBe(1);
  });
});

/**
 * Misaligned ids of the same length (review item 1): the application used
 * the public `LocalStateUpdater.revert(A)` and then `LocalStateUpdater.commit(D)`
 * on commits [A(op1), B(op2)], so the commits are [B, D] with the ids
 * [op1, op2]. An equal id on an operation that differs from the sent one
 * proves the ids are not those of the commits: they are not trusted, and
 * nothing is confirmed by id.
 */
describe("operation ids: an equal id on a different operation (misaligned ids)", () => {
  const opD: GeneralUpdateOperation = { $push: { tags: "d" } };
  const revertedThenCommitted = () => {
    const s = commit(commit(follow(entity, "v1"), opA, "op1"), opB, "op2");
    const plan = planPush(s, 1)!;
    // revert(A) + commit(D) without ids: same length, shifted ids.
    const commits = [opB, opD];
    const misaligned = {
      ...s,
      commits,
      head: { ...entity, tags: ["b", "d"] },
      commitIds: ["op1", "op2"],
    };
    return { plan, misaligned };
  };

  it("normal versionId: B (with A's id) is not confirmed; nothing is removed and the ids are dropped", () => {
    const { plan, misaligned } = revertedThenCommitted();
    const { state, outcome } = applyPushResult(misaligned, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("stale");
    expect(state.commits).toEqual([opB, opD]);
    expect(state.versionId).toBe("v1");
    expect(state).not.toHaveProperty("commitIds");
  });

  it("stale path: no commit is removed by id", () => {
    const { misaligned } = revertedThenCommitted();
    const { state, outcome } = applyPushResult(
      { ...misaligned, versionId: "v2" },
      { baseVersionId: "v1", operations: [opA, opB], ids: ["op1", "op2"] },
      { hasEntity: 0, operations: [], versionId: "v3" }
    );
    expect(outcome.type).toBe("stale");
    // B deep-equals the second sent operation, but not in leading order.
    expect(state.commits).toEqual([opB, opD]);
    expect(state).not.toHaveProperty("commitIds");
  });

  it("findConfirmedPrefixLength: an equal id on a different operation is not a match", () => {
    expect(findConfirmedPrefixLength([opB], [opA], ["op1"], ["op1"])).toBe(-1);
    // Deep equality still decides once the ids are not trusted.
    expect(
      findConfirmedPrefixLength([opA, opB], [opA], ["op2", "op1"], ["op1"])
    ).toBe(1);
  });

  it("removeCommitsByIds with the confirmed operations: only a commit equal to the confirmed operation is removed; a mismatch removes nothing", () => {
    const s = commit(commit(follow(entity, "v1"), opA, "op1"), opB, "op2");
    const ok = removeCommitsByIds(s, new Map([["op1", jsonClone(opA)]]));
    expect(ok.commits).toEqual([opB]);
    expect(ok.commitIds).toEqual(["op2"]);
    const { misaligned } = revertedThenCommitted();
    expect(removeCommitsByIds(misaligned, new Map([["op1", opA]]))).toBe(
      misaligned
    );
    // One mismatch makes every id of the state untrusted.
    expect(
      removeCommitsByIds(
        misaligned,
        new Map([
          ["op1", opA],
          ["op2", opD],
        ])
      )
    ).toBe(misaligned);
    expect(confirmedCommitIds(misaligned, new Map([["op2", opD]]))).toEqual(
      new Set(["op2"])
    );
    expect(
      confirmedCommitIds(
        misaligned,
        new Map([
          ["op1", opA],
          ["op2", opD],
        ])
      )
    ).toEqual(new Set());
  });
});

describe("operation ids: a JSON copy of a commit does not contradict its own id", () => {
  const withUndefined: GeneralUpdateOperation = {
    $inc: { count: 1 },
    $set: { memo: undefined },
  } as GeneralUpdateOperation;
  const withDate: GeneralUpdateOperation = {
    $inc: { count: 1 },
    $set: { at: new Date(0) },
  } as GeneralUpdateOperation;

  for (const [label, op] of [
    ["an undefined value", withUndefined],
    ["a Date", withDate],
  ] as const) {
    it(`applyPushResult: a JSON copy of a sent commit with ${label} is confirmed by its id (normal path)`, () => {
      const s = commit(follow(entity, "v1"), op, "op1");
      const plan = planPush(s)!;
      const copy = jsonClone(s);
      expect(copy.commits).not.toStrictEqual(s.commits);
      const { state, outcome } = applyPushResult(copy, plan, {
        hasEntity: 0,
        operations: [],
        versionId: "v2",
      });
      expect(outcome.type).toBe("applied");
      expect(state.commits).toEqual([]);
      expect(state.commitIds).toEqual([]);
      expect(state.versionId).toBe("v2");
    });

    it(`confirmedCommitIds / removeCommitsByIds: a JSON copy of a confirmed commit with ${label} is identified`, () => {
      const s = jsonClone(
        commit(commit(follow(entity, "v1"), op, "op1"), opB, "op2")
      );
      const confirmed = new Map([["op1", op]]);
      expect(confirmedCommitIds(s, confirmed)).toEqual(new Set(["op1"]));
      const removed = removeCommitsByIds(s, confirmed);
      expect(removed.commits).toEqual([opB]);
      expect(removed.commitIds).toEqual(["op2"]);
    });
  }

  it("an operation that cannot be serialized (BigInt) keeps the deep-equal verdict: the ids are contradicted", () => {
    const big = {
      $set: { big: BigInt(1) },
    } as unknown as GeneralUpdateOperation;
    const s = commit(follow(entity, "v1"), opA, "op1");
    expect(confirmedCommitIds(s, new Map([["op1", big]]))).toEqual(new Set());
    expect(confirmedCommitIds(s, new Map([["op1", opA]]))).toEqual(
      new Set(["op1"])
    );
  });

  it("a different operation is still a contradiction", () => {
    const s = jsonClone(commit(follow(entity, "v1"), withUndefined, "op1"));
    expect(
      confirmedCommitIds(s, new Map([["op1", { $inc: { count: 2 } }]]))
    ).toEqual(new Set());
  });
});
