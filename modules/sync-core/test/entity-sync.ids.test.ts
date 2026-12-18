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
    const refollowed = commit(follow(entity, "v1"), { $inc: { count: 1 } }, "a3");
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
    const stale = applyPushResult(
      { ...misaligned, versionId: "v2" },
      plan,
      { hasEntity: 0, operations: [], versionId: "v3" }
    );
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
