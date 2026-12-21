/**
 * Pure-function differential baseline for LocalStateUpdater.
 * Pins the exact update operations returned today so that refactors of the
 * sync layer can detect any behavioral change. Values here are CURRENT
 * behavior. patch() was fixed to delegate to applyVersionDiff of
 * @phenylene/sync-core (see [H2] in sync-reliability.test.ts).
 */
import { describe, it, expect } from "vitest";
import { update } from "sp2";
import { LocalStateUpdater } from "../../src/local-state-updater";
import { createInitialState } from "../../src/reducer";

const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };
const C = { $inc: { n: 100 } };

const makeState = (overrides: any = {}): any => ({
  ...createInitialState(),
  entities: {
    counter: {
      e1: {
        origin: { id: "e1", n: 0 },
        versionId: "v0",
        commits: [A],
        head: { id: "e1", n: 1 },
      },
      e2: {
        origin: { id: "e2", n: 5 },
        versionId: "w0",
        commits: [],
        head: null,
      },
    },
  },
  unreachedCommits: [{ entityName: "counter", id: "e1", commitCount: 1 }],
  network: { requests: ["t1", "t2", "t1"], isOnline: true },
  ...overrides,
});

describe("LocalStateUpdater characterization", () => {
  describe("commit", () => {
    it("pushes the op and sets the new head computed from current head", () => {
      const state = makeState();
      const op = LocalStateUpdater.commit(state, {
        entityName: "counter",
        id: "e1",
        operation: B,
      });
      expect(op).toEqual({
        $push: { "entities.counter.e1.commits": B },
        $set: { "entities.counter.e1.head": { id: "e1", n: 11 } },
        // Added with operation ids (ADR-0007, see docs/migration.md): no
        // commitIds here (aligned ids are kept, see below).
        $unset: { "entities.counter.e1.commitIds": "" },
      });
    });
    it("uses origin as head when head is null", () => {
      const op = LocalStateUpdater.commit(makeState(), {
        entityName: "counter",
        id: "e2",
        operation: C,
      });
      expect(op).toEqual({
        $push: { "entities.counter.e2.commits": C },
        $set: { "entities.counter.e2.head": { id: "e2", n: 105 } },
        // Added with operation ids (ADR-0007, see docs/migration.md): no
        // commitIds here (aligned ids are kept, see below).
        $unset: { "entities.counter.e2.commitIds": "" },
      });
    });
    it("throws for an unknown entity", () => {
      expect(() =>
        LocalStateUpdater.commit(makeState(), {
          entityName: "counter",
          id: "zz",
          operation: A,
        })
      ).toThrow(
        'LocalStateUpdater.commit(). No entity found. entityName: "counter", id: "zz".'
      );
    });
  });

  describe("revert", () => {
    it("removes the last deep-equal commit and recomputes head from origin", () => {
      const state = makeState();
      state.entities.counter.e1.commits = [A, B, A];
      const op = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [A],
      });
      expect(op).toEqual({
        $set: {
          "entities.counter.e1.commits": [A, B],
          "entities.counter.e1.head": { id: "e1", n: 11 },
        },
        // Added with operation ids (ADR-0007, see docs/migration.md): no
        // commitIds here (aligned ids are kept, see below).
        $unset: { "entities.counter.e1.commitIds": "" },
      });
    });
  });

  describe("commit / revert with operation ids (ADR-0007)", () => {
    const withIds = (commits: any[], commitIds: string[] | undefined): any => {
      const state = makeState();
      state.entities.counter.e1.commits = commits;
      state.entities.counter.e1.head = update(
        state.entities.counter.e1.origin,
        ...commits
      );
      if (commitIds !== undefined)
        state.entities.counter.e1.commitIds = commitIds;
      return state;
    };
    const legacyId = expect.stringMatching(/^legacy-./);

    it("commit with aligned ids pushes a fresh legacy id (instead of the $unset)", () => {
      const state = withIds([A], ["a"]);
      const op = LocalStateUpdater.commit(state, {
        entityName: "counter",
        id: "e1",
        operation: B,
      });
      expect(op).toEqual({
        $push: {
          "entities.counter.e1.commits": B,
          "entities.counter.e1.commitIds": legacyId,
        },
        $set: { "entities.counter.e1.head": { id: "e1", n: 11 } },
      });
      const next: any = update(state, op);
      expect(next.entities.counter.e1.commits).toEqual([A, B]);
      expect(next.entities.counter.e1.commitIds).toEqual(["a", legacyId]);
      const again = LocalStateUpdater.commit(state, {
        entityName: "counter",
        id: "e1",
        operation: B,
      });
      expect(again.$push!["entities.counter.e1.commitIds"]).not.toBe(
        op.$push!["entities.counter.e1.commitIds"]
      );
    });
    it("commit with empty aligned ids pushes a legacy id", () => {
      const state = makeState();
      state.entities.counter.e2.commitIds = [];
      const op = LocalStateUpdater.commit(state, {
        entityName: "counter",
        id: "e2",
        operation: C,
      });
      expect((update(state, op) as any).entities.counter.e2.commitIds).toEqual([
        legacyId,
      ]);
      expect(op.$unset).toBeUndefined();
    });
    it("commit with misaligned ids (other length) unsets them", () => {
      const state = withIds([A, B], ["a"]);
      const op = LocalStateUpdater.commit(state, {
        entityName: "counter",
        id: "e1",
        operation: C,
      });
      expect(op).toEqual({
        $push: { "entities.counter.e1.commits": C },
        $set: { "entities.counter.e1.head": { id: "e1", n: 111 } },
        $unset: { "entities.counter.e1.commitIds": "" },
      });
    });
    it("revert with aligned ids removes the ids at the removed positions", () => {
      const state = withIds([A, B, C], ["a", "b", "c"]);
      const op = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [B],
      });
      expect(op).toEqual({
        $set: {
          "entities.counter.e1.commits": [A, C],
          "entities.counter.e1.head": { id: "e1", n: 101 },
          "entities.counter.e1.commitIds": ["a", "c"],
        },
      });
    });
    it("revert of a duplicated operation removes the id of the commit removeOne removes (the last equal one)", () => {
      const state = withIds([A, B, A], ["a1", "b", "a2"]);
      const op = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [A],
      });
      expect(op.$set).toEqual({
        "entities.counter.e1.commits": [A, B],
        "entities.counter.e1.head": { id: "e1", n: 11 },
        "entities.counter.e1.commitIds": ["a1", "b"],
      });
      const twice = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [A, A],
      });
      expect(twice.$set!["entities.counter.e1.commits"]).toEqual([B]);
      expect(twice.$set!["entities.counter.e1.commitIds"]).toEqual(["b"]);
    });
    it("revert of several operations and of an absent one keeps commits and ids aligned", () => {
      const state = withIds([A, B, C, B], ["a", "b1", "c", "b2"]);
      const op = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [{ $inc: { n: 1000 } }, B, A],
      });
      expect(op.$set!["entities.counter.e1.commits"]).toEqual([B, C]);
      expect(op.$set!["entities.counter.e1.commitIds"]).toEqual(["b1", "c"]);
      expect(op.$unset).toBeUndefined();
    });
    it("revert with misaligned ids unsets them", () => {
      const state = withIds([A, B], ["a", "b", "x"]);
      const op = LocalStateUpdater.revert(state, {
        entityName: "counter",
        id: "e1",
        operations: [A],
      });
      expect(op).toEqual({
        $set: {
          "entities.counter.e1.commits": [B],
          "entities.counter.e1.head": { id: "e1", n: 10 },
        },
        $unset: { "entities.counter.e1.commitIds": "" },
      });
    });
  });

  describe("follow", () => {
    it("overwrites the whole entity info, dropping commits", () => {
      const op = LocalStateUpdater.follow(
        makeState(),
        "counter",
        { id: "e1", n: 7 } as any,
        "v9"
      );
      expect(op).toEqual({
        $set: {
          "entities.counter.e1": {
            origin: { id: "e1", n: 7 },
            versionId: "v9",
            commits: [],
            head: null,
          },
        },
      });
    });
    it("accepts null versionId", () => {
      const op = LocalStateUpdater.follow(
        makeState(),
        "counter",
        { id: "e3", n: 0 } as any,
        null
      );
      expect(op.$set!["entities.counter.e3"].versionId).toBeNull();
    });
  });

  describe("followAll", () => {
    it("merges follow() $set for every entity; missing version -> undefined", () => {
      const op = LocalStateUpdater.followAll(
        makeState(),
        "counter",
        [
          { id: "e1", n: 1 },
          { id: "e9", n: 9 },
        ] as any,
        { e1: "x1" }
      );
      expect(op).toEqual({
        $set: {
          "entities.counter.e1": {
            origin: { id: "e1", n: 1 },
            versionId: "x1",
            commits: [],
            head: null,
          },
          "entities.counter.e9": {
            origin: { id: "e9", n: 9 },
            versionId: undefined,
            commits: [],
            head: null,
          },
        },
      });
    });
    it("empty list -> empty $set", () => {
      expect(
        LocalStateUpdater.followAll(makeState(), "counter", [], {})
      ).toEqual({ $set: {} });
    });
  });

  describe("rebase", () => {
    it("applies master ops to origin and re-applies local commits on top", () => {
      const op = LocalStateUpdater.rebase(makeState(), {
        entityName: "counter",
        id: "e1",
        versionId: "v1",
        operations: [C],
      });
      expect(op).toEqual({
        $set: {
          "entities.counter.e1.origin": { id: "e1", n: 100 },
          "entities.counter.e1.versionId": "v1",
          "entities.counter.e1.head": { id: "e1", n: 101 },
        },
      });
    });
    it("head is null when there are no local commits", () => {
      const op = LocalStateUpdater.rebase(makeState(), {
        entityName: "counter",
        id: "e2",
        versionId: "w1",
        operations: [B, B],
      });
      expect(op).toEqual({
        $set: {
          "entities.counter.e2.origin": { id: "e2", n: 25 },
          "entities.counter.e2.versionId": "w1",
          "entities.counter.e2.head": null,
        },
      });
    });
    it("does not compare versions: an older versionId is accepted (see [H11])", () => {
      const op = LocalStateUpdater.rebase(makeState(), {
        entityName: "counter",
        id: "e2",
        versionId: "older",
        operations: [],
      });
      expect(op.$set!["entities.counter.e2.versionId"]).toBe("older");
    });
  });

  describe("synchronize", () => {
    it("origin = origin + master ops + pushed commits; remaining commits sliced by count", () => {
      const state = makeState();
      state.entities.counter.e1.commits = [A, B];
      const op = LocalStateUpdater.synchronize(
        state,
        { entityName: "counter", id: "e1", versionId: "v2", operations: [C] },
        [A]
      );
      expect(op).toEqual({
        $set: {
          "entities.counter.e1": {
            origin: { id: "e1", n: 101 },
            versionId: "v2",
            commits: [B],
            head: { id: "e1", n: 111 },
          },
        },
      });
    });
    it("all commits pushed -> commits [] and head null", () => {
      const op = LocalStateUpdater.synchronize(
        makeState(),
        { entityName: "counter", id: "e1", versionId: "v1", operations: [] },
        [A]
      );
      expect(op).toEqual({
        $set: {
          "entities.counter.e1": {
            origin: { id: "e1", n: 1 },
            versionId: "v1",
            commits: [],
            head: null,
          },
        },
      });
    });
    it("slices by localCommits.length without checking identity (pushAndCommit case, see [H9])", () => {
      // local commits [B], pushed [X] where X was never committed -> B is dropped.
      const state = makeState();
      state.entities.counter.e1.commits = [B];
      const op = LocalStateUpdater.synchronize(
        state,
        { entityName: "counter", id: "e1", versionId: "v1", operations: [] },
        [C]
      );
      expect(op.$set!["entities.counter.e1"]).toEqual({
        origin: { id: "e1", n: 100 },
        versionId: "v1",
        commits: [],
        head: null,
      });
    });
    it("resulting state via sp2 update", () => {
      const state = makeState();
      const next: any = update(
        state,
        LocalStateUpdater.synchronize(
          state,
          { entityName: "counter", id: "e1", versionId: "v1", operations: [C] },
          [A]
        )
      );
      expect(next.entities.counter.e1).toEqual({
        origin: { id: "e1", n: 101 },
        versionId: "v1",
        commits: [],
        head: null,
      });
      expect(next.entities.counter.e2).toBe(state.entities.counter.e2);
    });
  });

  describe("patch", () => {
    it("fixed (was BUG, see [H2]): matching prevVersionId applies the operation to origin and rebases commits", () => {
      const state = makeState();
      const op = LocalStateUpdater.patch(state, {
        entityName: "counter",
        id: "e1",
        prevVersionId: "v0",
        versionId: "v1",
        operation: C,
      } as any);
      expect(op).toEqual({
        $set: {
          "entities.counter.e1.origin": { id: "e1", n: 100 },
          "entities.counter.e1.versionId": "v1",
          "entities.counter.e1.head": { id: "e1", n: 101 },
        },
      });
    });
    it("matching prevVersionId without operation -> {} (legacy bumped versionId, see [H2])", () => {
      expect(
        LocalStateUpdater.patch(makeState(), {
          entityName: "counter",
          id: "e1",
          prevVersionId: "v0",
          versionId: "v1",
        })
      ).toEqual({});
    });
    it("head stays null when there are no local commits", () => {
      const op = LocalStateUpdater.patch(makeState(), {
        entityName: "counter",
        id: "e2",
        prevVersionId: "w0",
        versionId: "w1",
        operation: B,
      } as any);
      expect(op).toEqual({
        $set: {
          "entities.counter.e2.origin": { id: "e2", n: 15 },
          "entities.counter.e2.versionId": "w1",
          "entities.counter.e2.head": null,
        },
      });
    });
    it("throws for an unknown entity (unchanged)", () => {
      expect(() =>
        LocalStateUpdater.patch(makeState(), {
          entityName: "counter",
          id: "zz",
          prevVersionId: "a",
          versionId: "b",
        })
      ).toThrow(/No id found in entityName: "counter"/);
    });
    it("non-matching prevVersionId -> {}", () => {
      expect(
        LocalStateUpdater.patch(makeState(), {
          entityName: "counter",
          id: "e1",
          prevVersionId: "nope",
          versionId: "v1",
        })
      ).toEqual({});
    });
  });

  describe("addUnreachedCommits", () => {
    it("returns {} when commitCount <= already enqueued count", () => {
      expect(
        LocalStateUpdater.addUnreachedCommits(makeState(), {
          entityName: "counter",
          id: "e1",
          commitCount: 1,
        })
      ).toEqual({});
    });
    it("pushes only the difference to the enqueued count", () => {
      expect(
        LocalStateUpdater.addUnreachedCommits(makeState(), {
          entityName: "counter",
          id: "e1",
          commitCount: 3,
        })
      ).toEqual({
        $push: {
          unreachedCommits: { entityName: "counter", id: "e1", commitCount: 2 },
        },
      });
    });
    it("counts per entity", () => {
      expect(
        LocalStateUpdater.addUnreachedCommits(makeState(), {
          entityName: "counter",
          id: "e2",
          commitCount: 2,
        })
      ).toEqual({
        $push: {
          unreachedCommits: { entityName: "counter", id: "e2", commitCount: 2 },
        },
      });
    });
  });

  describe("removeUnreachedCommits / clearUnreachedCommitsByEntityInfo", () => {
    it("removeUnreachedCommits uses $pull $in (removes all deep-equal entries)", () => {
      const c = { entityName: "counter", id: "e1", commitCount: 1 };
      const op = LocalStateUpdater.removeUnreachedCommits(makeState(), c);
      expect(op).toEqual({ $pull: { unreachedCommits: { $in: [c] } } });
      const state = makeState({
        unreachedCommits: [c, { ...c }, { ...c, commitCount: 2 }],
      });
      const next: any = update(state, op);
      expect(next.unreachedCommits).toEqual([{ ...c, commitCount: 2 }]);
    });
    it("clearUnreachedCommitsByEntityInfo pulls by entityName+id", () => {
      const op = LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
        makeState(),
        "counter",
        "e1"
      );
      expect(op).toEqual({
        $pull: { unreachedCommits: { entityName: "counter", id: "e1" } },
      });
      const state = makeState({
        unreachedCommits: [
          { entityName: "counter", id: "e1", commitCount: 1 },
          { entityName: "counter", id: "e2", commitCount: 3 },
          { entityName: "counter", id: "e1", commitCount: 2 },
        ],
      });
      expect((update(state, op) as any).unreachedCommits).toEqual([
        { entityName: "counter", id: "e2", commitCount: 3 },
      ]);
    });
  });

  describe("networkRequest / removeNetworkRequest", () => {
    it("networkRequest pushes the tag", () => {
      expect(LocalStateUpdater.networkRequest(makeState(), "t9")).toEqual({
        $push: { "network.requests": "t9" },
      });
    });
    it("removeNetworkRequest removes only the LAST occurrence and $sets the whole array", () => {
      expect(LocalStateUpdater.removeNetworkRequest(makeState(), "t1")).toEqual(
        {
          $set: { "network.requests": ["t1", "t2"] },
        }
      );
    });
    it("unknown tag -> same array reference", () => {
      const state = makeState();
      const op = LocalStateUpdater.removeNetworkRequest(state, "zz");
      expect(op.$set!["network.requests"]).toBe(state.network.requests);
    });
  });

  describe("misc", () => {
    it("initialize / unfollow / online / offline / resolveError / unsetSession", () => {
      const s = makeState();
      expect(LocalStateUpdater.initialize(s, "foo")).toEqual({
        $set: { "entities.foo": {} },
      });
      expect(LocalStateUpdater.unfollow(s, "counter", "e1")).toEqual({
        $unset: { "entities.counter.e1": "" },
      });
      expect(LocalStateUpdater.online()).toEqual({
        $set: { "network.isOnline": true },
      });
      expect(LocalStateUpdater.offline()).toEqual({
        $set: { "network.isOnline": false },
      });
      expect(LocalStateUpdater.resolveError()).toEqual({
        $unset: { error: "" },
      });
      expect(LocalStateUpdater.unsetSession()).toEqual({
        $unset: { session: "" },
      });
    });
    it("error keeps type/at/message and adds actionTag", () => {
      const e: any = new Error("m");
      e.type = "NetworkFailed";
      e.at = "local";
      expect(LocalStateUpdater.error(e, "tag1")).toEqual({
        $set: {
          error: {
            type: "NetworkFailed",
            at: "local",
            message: "m",
            actionTag: "tag1",
          },
        },
      });
    });
    it("setSession follows the user only when user and versionId are given", () => {
      const session: any = { id: "s1", entityName: "counter", userId: "e1" };
      expect(LocalStateUpdater.setSession(makeState(), session, null)).toEqual({
        $set: { session },
      });
      expect(
        LocalStateUpdater.setSession(
          makeState(),
          session,
          { id: "e1", n: 3 } as any,
          "v5"
        )
      ).toEqual({
        $set: {
          session,
          "entities.counter.e1": {
            origin: { id: "e1", n: 3 },
            versionId: "v5",
            commits: [],
            head: null,
          },
        },
      });
    });
  });
});
