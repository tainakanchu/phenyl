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
          [ID[run]]: { id: ID[run], _PhenylMeta: { versions: [{ id: VERSION[run] }] } },
        },
      },
    },
    requests: [{ method: "pull", args: [{ id: ID[run], versionId: VERSION[run] }] }],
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

  it("a generated value in a different position does not normalize equal", () => {
    const swapped = outcome(1);
    (swapped.local as any).network.requests = [VERSION[1]];
    expect(normalizeForComparison([swapped])).not.toEqual(
      normalizeForComparison([outcome(0)])
    );
  });
});
