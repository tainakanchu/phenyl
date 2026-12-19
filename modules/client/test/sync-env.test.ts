import { describe, it, expect } from "vitest";
import { normalizeForComparison, SyncOutcome } from "./sync-env";

const ID = ["0mxslyus3KZtoxwIcAt42xYb", "0mxslyus3KZtoxwIcAt99zzz"];
const VERSION = ["0mxslyus3MpxeQW031iTmhoe", "0mxslyus3MpxeQW031iTxxxx"];
const TAG = ["ibXYvC28X6Vf7UTz", "QwErTyUiOpAsDfGh"];

function outcome(run: 0 | 1, message = "Request failed"): SyncOutcome {
  return {
    local: {
      entities: {
        counter: {
          [ID[run]]: {
            origin: { id: ID[run], n: 0 },
            versionId: VERSION[run],
            commits: [],
          },
        },
      },
      unreachedCommits: [],
      network: { requests: [TAG[run]], isOnline: true },
      error: { message: `${message} (${VERSION[run]})`, actionTag: TAG[run] },
    },
    server: {
      pool: {
        counter: {
          [ID[run]]: {
            id: ID[run],
            _PhenylMeta: { versions: [{ id: VERSION[run] }] },
          },
        },
      },
    },
    requests: [
      { method: "pull", args: [{ id: ID[run], versionId: VERSION[run] }] },
    ],
  };
}

describe("normalizeForComparison", () => {
  it("runs differing only by ids, versionIds and tags normalize to the same value", () => {
    expect(normalizeForComparison([outcome(1)])).toEqual(
      normalizeForComparison([outcome(0)])
    );
  });

  it("replaces generated values wherever they appear, and nothing else", () => {
    const normalized: any = normalizeForComparison([outcome(0)]);
    const [{ local }] = normalized;
    expect(Object.keys(local)).toEqual([
      "entities",
      "unreachedCommits",
      "network",
      "error",
    ]);
    expect(local.entities.counter).toEqual({
      "<v0>": { origin: { id: "<v0>", n: 0 }, versionId: "<v1>", commits: [] },
    });
    expect(local.network.requests).toEqual(["<v2>"]);
    expect(local.error).toEqual({
      message: "Request failed (<v1>)",
      actionTag: "<v2>",
    });
  });

  it("long strings that are not generated values are compared as they are", () => {
    expect(
      normalizeForComparison([outcome(1, "ABCDEFGHIJKLMNOPQRSTUVWX failed")])
    ).not.toEqual(
      normalizeForComparison([outcome(0, "ZYXWVUTSRQPONMLKJIHGFEDCBA failed")])
    );
  });

  it("operation ids (commitIds of entities and unreachedCommits, hyphenated) are replaced", () => {
    const OP = [
      ["0b6c2a4e-8a51-4f0c-9e8e-1d2c3b4a5f60", "legacy-ibXYvC28X6Vf7UTzAbCd"],
      ["7f1e9d2c-3b4a-4c5d-8e6f-a0b1c2d3e4f5", "legacy-QwErTyUiOpAsDfGhJkLm"],
    ];
    const withIds = (run: 0 | 1) => {
      const o: any = outcome(run);
      o.local.entities.counter[ID[run]].commitIds = OP[run];
      o.local.unreachedCommits = [
        {
          entityName: "counter",
          id: ID[run],
          commitCount: 1,
          commitIds: [OP[run][0]],
        },
      ];
      return o as SyncOutcome;
    };
    expect(normalizeForComparison([withIds(1)])).toEqual(
      normalizeForComparison([withIds(0)])
    );
    const [{ local }]: any = normalizeForComparison([withIds(0)]);
    expect(local.entities.counter["<v0>"].commitIds).toEqual(["<v2>", "<v3>"]);
    expect(local.unreachedCommits[0].commitIds).toEqual(["<v2>"]);
    // Ids in another order do not normalize equal.
    const swapped: any = withIds(1);
    swapped.local.entities.counter[ID[1]].commitIds = [...OP[1]].reverse();
    expect(normalizeForComparison([swapped])).not.toEqual(
      normalizeForComparison([withIds(0)])
    );
  });

  it("a generated value in a different position does not normalize equal", () => {
    const swapped = outcome(1);
    (swapped.local as any).network.requests = [VERSION[1]];
    expect(normalizeForComparison([swapped])).not.toEqual(
      normalizeForComparison([outcome(0)])
    );
  });
});
