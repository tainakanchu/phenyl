import { describe, it, expect } from "vitest";
import { GeneralUpdateOperation, update } from "sp2";
import {
  EntitySyncState,
  applyPullResult,
  applyPushResult,
  applyVersionDiff,
  commit,
  findConfirmedPrefixLength,
  follow,
  getHead,
  planPush,
  rebaseOnto,
} from "../src";

type Item = { id: string; name: string; count: number; tags: string[] };

const entity: Item = { id: "e1", name: "initial", count: 0, tags: [] };
const opA: GeneralUpdateOperation = { $inc: { count: 1 } };
const opB: GeneralUpdateOperation = { $set: { name: "B" } };
const masterOp: GeneralUpdateOperation = { $push: { tags: "master" } };

function expectI1<E>(s: EntitySyncState<E>) {
  if (s.commits.length === 0) {
    expect(s.head).toBeNull();
  } else {
    expect(s.head).toEqual(update(s.origin as any, ...s.commits));
  }
}

/** follow(e, v1); commit A; plan; commit B */
function headline() {
  const s0 = follow(entity, "v1");
  const s1 = commit(s0, opA);
  const plan = planPush(s1)!;
  const s2 = commit(s1, opB);
  return { s2, plan };
}

describe("getHead", () => {
  it("returns origin when head is null", () => {
    const s = follow(entity, "v1");
    expect(getHead(s)).toBe(entity);
  });
  it("returns head when present", () => {
    const s = commit(follow(entity, "v1"), opA);
    expect(getHead(s)).toBe(s.head);
    expect(getHead(s).count).toBe(1);
  });
});

describe("follow", () => {
  it("creates a fresh state", () => {
    expect(follow(entity, "v1")).toEqual({
      origin: entity,
      versionId: "v1",
      commits: [],
      head: null,
    });
    expect(follow(entity, null).versionId).toBeNull();
  });
});

describe("commit", () => {
  it("appends the op and recomputes head incrementally", () => {
    const s0 = follow(entity, "v1");
    const s1 = commit(s0, opA);
    const s2 = commit(s1, opB);
    expect(s2.commits).toEqual([opA, opB]);
    expect(s2.commits[0]).toBe(opA);
    expect(s2.head).toEqual({ ...entity, count: 1, name: "B" });
    expect(s2.origin).toBe(entity);
    expect(s2.versionId).toBe("v1");
    expectI1(s2);
    // inputs untouched
    expect(s0.commits).toEqual([]);
    expect(s1.commits).toEqual([opA]);
  });
});

describe("rebaseOnto", () => {
  it("keeps commits and recomputes head", () => {
    const s = commit(follow(entity, "v1"), opA);
    const newOrigin = { ...entity, count: 10 };
    const r = rebaseOnto(s, newOrigin, "v2");
    expect(r.origin).toBe(newOrigin);
    expect(r.versionId).toBe("v2");
    expect(r.commits).toBe(s.commits);
    expect(r.head).toEqual({ ...entity, count: 11 });
    expectI1(r);
  });
  it("keeps head null without commits", () => {
    const r = rebaseOnto(follow(entity, "v1"), { ...entity }, "v2");
    expect(r.head).toBeNull();
  });
  it("returns the same reference when nothing changes", () => {
    const s = commit(follow(entity, "v1"), opA);
    expect(rebaseOnto(s, s.origin, "v1")).toBe(s);
  });
  it("reuses head when only versionId changes", () => {
    const s = commit(follow(entity, "v1"), opA);
    const r = rebaseOnto(s, s.origin, "v2");
    expect(r).not.toBe(s);
    expect(r.head).toBe(s.head);
  });
});

describe("findConfirmedPrefixLength", () => {
  it("matches by reference", () => {
    expect(findConfirmedPrefixLength([opA, opB], [opA])).toBe(1);
    expect(findConfirmedPrefixLength([opA, opB], [opA, opB])).toBe(2);
  });
  it("matches by deep equality (rehydrated commits)", () => {
    const copied = JSON.parse(JSON.stringify([opA, opB]));
    expect(findConfirmedPrefixLength(copied, [opA])).toBe(1);
  });
  it("returns 0 for an empty push", () => {
    expect(findConfirmedPrefixLength([opA], [])).toBe(0);
    expect(findConfirmedPrefixLength([], [])).toBe(0);
  });
  it("returns -1 when not a prefix", () => {
    expect(findConfirmedPrefixLength([opA, opB], [opB])).toBe(-1);
    expect(findConfirmedPrefixLength([opA], [opA, opB])).toBe(-1);
    expect(findConfirmedPrefixLength([], [opA])).toBe(-1);
  });
});

describe("planPush", () => {
  it("returns null without commits", () => {
    expect(planPush(follow(entity, "v1"))).toBeNull();
    expect(planPush(commit(follow(entity, "v1"), opA), 0)).toBeNull();
  });
  it("returns all commits by default or for negative until", () => {
    const s = commit(commit(follow(entity, "v1"), opA), opB);
    expect(planPush(s)).toEqual({
      baseVersionId: "v1",
      operations: [opA, opB],
    });
    expect(planPush(s, -1)!.operations).toEqual([opA, opB]);
  });
  it("slices commits with until >= 0", () => {
    const s = commit(commit(follow(entity, "v1"), opA), opB);
    expect(planPush(s, 1)!.operations).toEqual([opA]);
    expect(planPush(s, 5)!.operations).toEqual([opA, opB]);
  });
});

describe("applyPushResult", () => {
  describe("headline scenario: diff result", () => {
    it("with no master ops", () => {
      const { s2, plan } = headline();
      const { state, outcome } = applyPushResult(s2, plan, {
        hasEntity: 0,
        operations: [],
        versionId: "v2",
      });
      expect(outcome).toEqual({ type: "applied" });
      expect(state.origin).toEqual({ ...entity, count: 1 });
      expect(state.commits).toEqual([opB]);
      expect(state.head).toEqual({ ...entity, count: 1, name: "B" });
      expect(state.versionId).toBe("v2");
      expectI1(state);
    });

    it("applies master ops before the pushed ops", () => {
      const { s2, plan } = headline();
      const orderSensitive: GeneralUpdateOperation = { $set: { count: 100 } };
      const { state, outcome } = applyPushResult(s2, plan, {
        hasEntity: false,
        operations: [masterOp, orderSensitive],
        versionId: "v3",
      });
      expect(outcome.type).toBe("applied");
      // master $set count=100 happens before A ($inc 1) -> 101
      expect(state.origin).toEqual({ ...entity, count: 101, tags: ["master"] });
      expect(state.commits).toEqual([opB]);
      expect(state.head).toEqual({
        ...entity,
        count: 101,
        tags: ["master"],
        name: "B",
      });
      expect(state.versionId).toBe("v3");
      expectI1(state);
    });

    it("sets head to null when every commit was confirmed", () => {
      const s = commit(follow(entity, "v1"), opA);
      const { state } = applyPushResult(s, planPush(s)!, {
        hasEntity: 0,
        operations: [],
        versionId: "v2",
      });
      expect(state.commits).toEqual([]);
      expect(state.head).toBeNull();
      expect(state.origin).toEqual({ ...entity, count: 1 });
    });

    it("accepts rehydrated (copied) commits", () => {
      const { s2, plan } = headline();
      const copied = { ...s2, commits: JSON.parse(JSON.stringify(s2.commits)) };
      const { state, outcome } = applyPushResult(copied, plan, {
        hasEntity: 0,
        operations: [],
        versionId: "v2",
      });
      expect(outcome.type).toBe("applied");
      expect(state.commits).toEqual([opB]);
    });
  });

  describe("headline scenario: full entity result", () => {
    it("replaces origin and keeps remaining commits", () => {
      const { s2, plan } = headline();
      const serverEntity = { ...entity, count: 1, tags: ["master"] };
      for (const hasEntity of [1, true] as const) {
        const { state, outcome } = applyPushResult(s2, plan, {
          hasEntity,
          entity: serverEntity,
          versionId: "v3",
        });
        expect(outcome).toEqual({ type: "applied" });
        expect(state.origin).toBe(serverEntity);
        expect(state.versionId).toBe("v3");
        expect(state.commits).toEqual([opB]);
        expect(state.head).toEqual({ ...serverEntity, name: "B" });
        expectI1(state);
      }
    });
  });

  describe("headline scenario: stale versionId", () => {
    it("removes confirmed commits, keeps origin/versionId, needs pull", () => {
      const { s2, plan } = headline();
      // a pull landed while the push was in flight (did not contain A yet)
      const pulled = applyPullResult(
        s2,
        { baseVersionId: "v1" },
        { pulled: 1, operations: [masterOp], versionId: "v1b" }
      ).state;
      const { state, outcome } = applyPushResult(pulled, plan, {
        hasEntity: 0,
        operations: [masterOp],
        versionId: "v2",
      });
      expect(outcome).toEqual({ type: "stale", needsPull: true });
      expect(state.origin).toBe(pulled.origin);
      expect(state.versionId).toBe("v1b");
      expect(state.commits).toEqual([opB]);
      expect(state.head).toEqual({ ...entity, tags: ["master"], name: "B" });
      expectI1(state);
      // the follow-up pull brings A exactly once
      const after = applyPullResult(
        state,
        { baseVersionId: "v1b" },
        { pulled: 1, operations: [opA], versionId: "v2" }
      ).state;
      expect(after.origin).toEqual({ ...entity, count: 1, tags: ["master"] });
      expect(after.head).toEqual({
        ...entity,
        count: 1,
        tags: ["master"],
        name: "B",
      });
    });

    it("also handles full-entity results on the stale path", () => {
      const { s2, plan } = headline();
      const moved = rebaseOnto(s2, s2.origin, "vX");
      const { state, outcome } = applyPushResult(moved, plan, {
        hasEntity: 1,
        entity: { ...entity, count: 1 },
        versionId: "v2",
      });
      expect(outcome.type).toBe("stale");
      expect(state.origin).toBe(moved.origin);
      expect(state.versionId).toBe("vX");
      expect(state.commits).toEqual([opB]);
    });

    it("removes only in-order matching commits from the front when not a prefix", () => {
      // commits were partially replaced: [A, X] while [A, B] was pushed
      const opX: GeneralUpdateOperation = { $set: { name: "X" } };
      const s = commit(commit(follow(entity, "v9"), opA), opX);
      const { state, outcome } = applyPushResult(
        s,
        { baseVersionId: "v1", operations: [opA, opB] },
        { hasEntity: 0, operations: [], versionId: "v2" }
      );
      expect(outcome.type).toBe("stale");
      expect(state.commits).toEqual([opX]);
      expect(state.origin).toBe(s.origin);
      expectI1(state);
    });

    it("returns the same reference when nothing can be removed", () => {
      const s = commit(follow(entity, "vX"), opB);
      const { state, outcome } = applyPushResult(
        s,
        { baseVersionId: "v1", operations: [opA] },
        { hasEntity: 0, operations: [], versionId: "v2" }
      );
      expect(outcome).toEqual({ type: "stale", needsPull: true });
      expect(state).toBe(s);
    });
  });

  describe("not a prefix with the same versionId", () => {
    it("does not touch origin (commits replaced while in flight)", () => {
      const { s2, plan } = headline();
      const reset = commit(follow(s2.origin, "v1"), opB); // A dropped by reset
      const { state, outcome } = applyPushResult(reset, plan, {
        hasEntity: 0,
        operations: [],
        versionId: "v2",
      });
      expect(outcome).toEqual({ type: "stale", needsPull: true });
      expect(state).toBe(reset);
    });

    it("when commits are empty", () => {
      const { plan } = headline();
      const reset = follow(entity, "v1");
      const r = applyPushResult(reset, plan, {
        hasEntity: 1,
        entity: { ...entity, count: 1 },
        versionId: "v2",
      });
      expect(r.outcome.type).toBe("stale");
      expect(r.state).toBe(reset);
    });
  });

  it("KNOWN RISK (without operation ids): deep-equal fallback treats an identical new commit as confirmed", () => {
    // findConfirmedPrefixLength compares by reference, then deep equality (to
    // support rehydrated commits). If commits are reset at the same versionId
    // while a push is in flight and an identical op is committed again, that
    // new op is considered confirmed and removed although it was never sent.
    // With operation ids it is not (see entity-sync.ids.test.ts); without
    // them the caller's lineage rule is still required.
    const a1: GeneralUpdateOperation = { $inc: { count: 1 } };
    const s = commit(follow(entity, "v1"), a1);
    const plan = planPush(s)!;
    const a3: GeneralUpdateOperation = { $inc: { count: 1 } };
    const reset = commit(follow(entity, "v1"), a3);
    const { state, outcome } = applyPushResult(reset, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("applied");
    expect(state.origin.count).toBe(1); // a1 confirmed
    expect(state.commits).toEqual([]); // a3 was dropped as if confirmed
  });

  it("does not mutate the input state", () => {
    const { s2, plan } = headline();
    const snapshot = JSON.stringify(s2);
    applyPushResult(s2, plan, {
      hasEntity: 0,
      operations: [masterOp],
      versionId: "v2",
    });
    expect(JSON.stringify(s2)).toBe(snapshot);
  });
});

describe("applyPullResult", () => {
  it("applies a diff and keeps commits", () => {
    const s = commit(follow(entity, "v1"), opA);
    const { state, outcome } = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { pulled: 1, operations: [masterOp], versionId: "v2" }
    );
    expect(outcome).toEqual({ type: "applied" });
    expect(state.origin).toEqual({ ...entity, tags: ["master"] });
    expect(state.versionId).toBe("v2");
    expect(state.commits).toBe(s.commits);
    expect(state.head).toEqual({ ...entity, tags: ["master"], count: 1 });
    expectI1(state);
  });

  it("accepts pulled: true", () => {
    const s = follow(entity, "v1");
    const { state } = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { pulled: true, operations: [masterOp], versionId: "v2" }
    );
    expect(state.origin.tags).toEqual(["master"]);
    expect(state.head).toBeNull();
  });

  it("replaces origin with a full entity and keeps commits", () => {
    const s = commit(follow(entity, "v1"), opA);
    const serverEntity = { ...entity, count: 5 };
    for (const result of [
      { entity: serverEntity, versionId: "v7" },
      { pulled: 0 as const, entity: serverEntity, versionId: "v7" },
      { pulled: undefined, entity: serverEntity, versionId: "v7" },
    ]) {
      const { state, outcome } = applyPullResult(
        s,
        { baseVersionId: "v1" },
        result
      );
      expect(outcome.type).toBe("applied");
      expect(state.origin).toBe(serverEntity);
      expect(state.versionId).toBe("v7");
      expect(state.commits).toBe(s.commits);
      expect(state.head).toEqual({ ...entity, count: 6 });
      expectI1(state);
    }
  });

  it("ignores a response for an older base version", () => {
    const s = commit(follow(entity, "v2"), opA);
    const { state, outcome } = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { pulled: 1, operations: [masterOp], versionId: "v3" }
    );
    expect(outcome).toEqual({ type: "stale", needsPull: true });
    expect(state).toBe(s);
    const full = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { entity: { ...entity, count: 99 }, versionId: "v0" }
    );
    expect(full.state).toBe(s);
  });

  it("returns the same reference for an empty diff at the same version", () => {
    const s = commit(follow(entity, "v1"), opA);
    const { state, outcome } = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { pulled: 1, operations: [], versionId: "v1" }
    );
    expect(outcome.type).toBe("applied");
    expect(state).toBe(s);
  });

  it("reuses origin and head when only versionId moves", () => {
    const s = commit(follow(entity, "v1"), opA);
    const { state } = applyPullResult(
      s,
      { baseVersionId: "v1" },
      { pulled: 1, operations: [], versionId: "v2" }
    );
    expect(state).not.toBe(s);
    expect(state.origin).toBe(s.origin);
    expect(state.head).toBe(s.head);
  });
});

describe("applyVersionDiff", () => {
  it("applies the operation when prevVersionId matches", () => {
    const s = commit(follow(entity, "v1"), opA);
    const { state, outcome } = applyVersionDiff(s, {
      prevVersionId: "v1",
      versionId: "v2",
      operation: masterOp,
    });
    expect(outcome).toEqual({ type: "applied" });
    expect(state.origin).toEqual({ ...entity, tags: ["master"] });
    expect(state.versionId).toBe("v2");
    expect(state.commits).toBe(s.commits);
    expect(state.head).toEqual({ ...entity, tags: ["master"], count: 1 });
    expectI1(state);
  });

  it("ignores a diff without an operation and does not bump versionId", () => {
    const s = follow(entity, "v1");
    for (const operation of [undefined, null]) {
      const { state, outcome } = applyVersionDiff(s, {
        prevVersionId: "v1",
        versionId: "v2",
        operation,
      });
      expect(state).toBe(s);
      expect(outcome).toEqual({ type: "ignored", needsPull: true });
    }
  });

  it("ignores a diff from another base version", () => {
    const s = follow(entity, "v3");
    const r = applyVersionDiff(s, {
      prevVersionId: "v1",
      versionId: "v2",
      operation: masterOp,
    });
    expect(r.state).toBe(s);
    expect(r.outcome).toEqual({ type: "ignored", needsPull: true });
  });

  it("does not need a pull when already at diff.versionId", () => {
    const s = follow(entity, "v2");
    const r = applyVersionDiff(s, {
      prevVersionId: "v1",
      versionId: "v2",
      operation: masterOp,
    });
    expect(r.state).toBe(s);
    expect(r.outcome).toEqual({ type: "ignored", needsPull: false });
  });

  it("diff for our own in-flight push then push result: applied exactly once", () => {
    const s = commit(follow(entity, "v1"), opA);
    const plan = planPush(s)!;
    const afterDiff = applyVersionDiff(s, {
      prevVersionId: "v1",
      versionId: "v2",
      operation: opA,
    }).state;
    const { state, outcome } = applyPushResult(afterDiff, plan, {
      hasEntity: 0,
      operations: [],
      versionId: "v2",
    });
    expect(outcome.type).toBe("stale");
    expect(state.origin).toEqual({ ...entity, count: 1 });
    expect(state.versionId).toBe("v2");
    expect(state.commits).toEqual([]);
    expect(state.head).toBeNull();
  });
});
