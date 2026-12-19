/**
 * Paths changed by sp2 update operations, their overlap, and the
 * classification of a rebase (`samePath` / `rebased`), including the
 * removal of the client's own operations echoed back by the server.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import deepEqual from "fast-deep-equal";
import { GeneralUpdateOperation, allUpdateOperators, update } from "sp2";
import {
  changedPaths,
  classifyRebase,
  overlappingPaths,
  pathsOverlap,
  removeOwnOperations,
} from "../src";

describe("changedPaths", () => {
  it("a bare operand is a $set", () => {
    expect(changedPaths({ title: "x", "a.b": 1 } as any)).toEqual([
      "title",
      "a.b",
    ]);
  });

  it("covers every sp2 update operator", () => {
    const operands: Record<string, unknown> = {
      $set: { a: 1 },
      $inc: { a: 1 },
      $min: { a: 1 },
      $max: { a: 1 },
      $mul: { a: 2 },
      $addToSet: { a: 1 },
      $pop: { a: 1 },
      $pull: { a: { $eq: 1 } },
      $pullAll: { a: [1] },
      $push: { a: 1 },
      $currentDate: { a: true },
      $bit: { a: { and: 1 } },
      $unset: { a: "" },
      $restore: { a: "" },
      $rename: { a: "b" },
      $append: { a: { x: 1 } },
    };
    // The test lists every operator sp2 knows: a new one must be added here
    // (and to `changedPaths`).
    expect(Object.keys(operands).sort()).toEqual(
      [...allUpdateOperators].sort()
    );
    for (const op of allUpdateOperators) {
      const paths = changedPaths({ [op]: operands[op] } as any);
      expect(paths, op).toContain("a");
    }
  });

  it("$rename changes the source and the renamed field (a sibling)", () => {
    expect(changedPaths({ $rename: { "name.first": "fname" } })).toEqual([
      "name.first",
      "name.fname",
    ]);
  });

  it("normalizes document paths: a[0].b and a.0.b are the same path", () => {
    expect(changedPaths({ $set: { "a[0].b": 1 } })).toEqual(["a.0.b"]);
  });

  it("merges the paths of several operators, without duplicates", () => {
    expect(
      changedPaths({ $set: { a: 1, b: 2 }, $inc: { a: 1 }, $unset: { c: "" } })
    ).toEqual(["a", "b", "c"]);
  });

  it("ignores malformed operands", () => {
    expect(changedPaths({ $set: null } as any)).toEqual([]);
    expect(changedPaths(null as any)).toEqual([]);
  });

  it("$rename: the new name is a literal key under the same parent (sp2), dots included", () => {
    // sp2 sets `parent[newName]`: `{ "a.b": "x.y" }` moves `a.b` to the key
    // "x.y" of `a`, not to `a.x.y` (pinned in sp2-assumptions).
    expect(changedPaths({ $rename: { "a.b": "x.y" } })).toEqual([
      "a.b",
      "a.x\\.y",
    ]);
    expect(
      overlappingPaths(
        [{ $rename: { "a.b": "x.y" } }],
        [{ $set: { "a.x": 1 } }]
      )
    ).toEqual([]);
    expect(
      overlappingPaths(
        [{ $rename: { "a.b": "x.y" } }],
        [{ $set: { "a.x\\.y": 1 } }]
      )
    ).toEqual(["a.x\\.y"]);
  });

  it("an escaped dot stays inside its segment", () => {
    expect(changedPaths({ $set: { "a\\.b": 1 } })).toEqual(["a\\.b"]);
    expect(
      overlappingPaths([{ $set: { "a\\.b": 1 } }], [{ $set: { a: 1 } }])
    ).toEqual([]);
    expect(
      overlappingPaths([{ $set: { "a\\.b": 1 } }], [{ $set: { "a.b": 1 } }])
    ).toEqual([]);
    expect(pathsOverlap("a\\.b", "a")).toBe(false);
    expect(pathsOverlap("a\\.b.c", "a\\.b")).toBe(true);
  });

  it("a non-numeric index contributes nothing (not a NaN segment)", () => {
    expect(changedPaths({ $set: { "a[x]": 1, b: 1 } })).toEqual(["b"]);
  });

  it("$rename: a new name with brackets is a literal key (no index, no false overlap)", () => {
    expect(changedPaths({ $rename: { "a.b": "c[0]" } })).toEqual([
      "a.b",
      "a.c\\[0\\]",
    ]);
    expect(
      overlappingPaths(
        [{ $rename: { "a.b": "c[0]" } }],
        [{ $set: { "a.c": 1 } }]
      )
    ).toEqual([]);
    // sp2 has no document path for the key "c[0]"; another rename to it
    // overlaps.
    expect(
      overlappingPaths(
        [{ $rename: { "a.b": "c[0]" } }],
        [{ $rename: { "a.d": "c[0]" } }]
      )
    ).toEqual(["a.c\\[0\\]"]);
    expect(pathsOverlap("a.c\\[0\\]", "a.c")).toBe(false);
  });

  it("a malformed bracket contributes nothing (not an empty segment)", () => {
    expect(
      changedPaths({
        $set: { "a[": 1, "b[0": 1, "c]": 1, "d[0]e": 1, "f[]": 1, g: 1 },
      })
    ).toEqual(["g"]);
  });

  it("an operand whose getter throws contributes nothing; the others still count", () => {
    const throwing = {
      $set: { a: 1 },
      get $inc(): never {
        throw new Error("boom");
      },
      $unset: { b: "" },
    };
    expect(changedPaths(throwing as any)).toEqual(["a", "b"]);
    const renamed = {
      $rename: {
        get x(): never {
          throw new Error("boom");
        },
      },
      $set: { c: 1 },
    };
    expect(changedPaths(renamed as any)).toEqual(["c"]);
    const keys = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("boom");
        },
      }
    );
    expect(changedPaths(keys as any)).toEqual([]);
    expect(changedPaths({ $set: keys, $inc: { d: 1 } } as any)).toEqual(["d"]);
  });

  it("keys that are not update operators, and array operands, contribute nothing", () => {
    expect(changedPaths({ $and: [{ a: 1 }, { b: 2 }] } as any)).toEqual([]);
    expect(changedPaths({ $where: { a: 1 }, $set: { b: 1 } } as any)).toEqual([
      "b",
    ]);
    expect(changedPaths({ $set: [1, 2] } as any)).toEqual([]);
  });
});

describe("pathsOverlap", () => {
  it("equal paths and prefixes by segment overlap", () => {
    expect(pathsOverlap("a.b", "a.b")).toBe(true);
    expect(pathsOverlap("a.b", "a.b.c")).toBe(true);
    expect(pathsOverlap("a.b.c", "a")).toBe(true);
    expect(pathsOverlap("a[1]", "a.1.x")).toBe(true);
  });

  it("a common string prefix that is not a segment prefix does not", () => {
    expect(pathsOverlap("a.b", "a.bc")).toBe(false);
    expect(pathsOverlap("ab", "a")).toBe(false);
    expect(pathsOverlap("a.b", "a.c")).toBe(false);
  });
});

describe("overlappingPaths", () => {
  it("reports the local and remote paths that overlap, sorted", () => {
    const local = [{ $set: { "profile.name": "L" } }, { $inc: { n: 1 } }];
    const remote = [{ $set: { profile: { name: "R" } } }, { $set: { m: 1 } }];
    expect(overlappingPaths(local, remote)).toEqual([
      "profile",
      "profile.name",
    ]);
  });

  it("is empty for disjoint paths", () => {
    expect(
      overlappingPaths([{ $set: { a: 1 } }], [{ $set: { b: 1 } }])
    ).toEqual([]);
  });
});

describe("removeOwnOperations", () => {
  it("removes the own operations in order (a subsequence), keeping the others", () => {
    const own = [{ $set: { a: 1 } }, { $inc: { n: 1 } }];
    const incoming = [
      { $set: { b: 1 } },
      { $set: { a: 1 } },
      { $inc: { n: 1 } },
      { $set: { a: 2 } },
    ];
    expect(removeOwnOperations(incoming, own)).toEqual([
      { $set: { b: 1 } },
      { $set: { a: 2 } },
    ]);
  });

  it("an own operation missing from incoming does not stop the matching of the later ones", () => {
    const a = { $set: { a: 1 } };
    const b = { $set: { b: 1 } };
    expect(removeOwnOperations([b], [a, b])).toEqual([]);
    expect(removeOwnOperations([{ $set: { c: 1 } }, b], [a, b])).toEqual([
      { $set: { c: 1 } },
    ]);
  });

  it("matches JSON copies and normalized forms (bare operand = $set)", () => {
    const own = [{ title: "x", at: new Date(0) } as any];
    const incoming = [
      JSON.parse(JSON.stringify({ $set: { title: "x", at: new Date(0) } })),
    ];
    expect(removeOwnOperations(incoming, own)).toEqual([]);
  });

  it("removes one operation equal to the merge of the own operations (a VersionDiff)", () => {
    const own = [{ $set: { a: 1 } }, { $set: { b: 2 } }];
    expect(removeOwnOperations([{ $set: { a: 1, b: 2 } }], own)).toEqual([]);
  });
});

describe("classifyRebase", () => {
  it("samePath with the overlapping paths", () => {
    expect(
      classifyRebase({
        local: [{ $set: { title: "L" } }],
        incoming: [{ $set: { title: "R" } }],
      })
    ).toEqual({ kind: "samePath", paths: ["title"] });
  });

  it("rebased when the paths are disjoint", () => {
    expect(
      classifyRebase({
        local: [{ $set: { title: "L" } }],
        incoming: [{ $set: { body: "R" } }],
      })
    ).toEqual({ kind: "rebased" });
  });

  it("nothing when no local operation or no foreign incoming operation", () => {
    expect(
      classifyRebase({ local: [], incoming: [{ $set: { a: 1 } }] })
    ).toBeUndefined();
    expect(
      classifyRebase({ local: [{ $set: { a: 1 } }], incoming: [] })
    ).toBeUndefined();
    // The own operation echoed back is not a concurrent change.
    expect(
      classifyRebase({
        local: [{ $set: { a: 2 } }],
        incoming: [{ $set: { a: 1 } }],
        own: [{ $set: { a: 1 } }],
      })
    ).toBeUndefined();
  });
});

describe("property: disjoint paths commute", () => {
  const field = fc.constantFrom("a", "b", "c", "d");
  const sub = fc.constantFrom("x", "y");
  const path = fc.oneof(
    field,
    fc.tuple(field, sub).map(([f, s]) => `${f}.${s}`)
  );
  const op: fc.Arbitrary<GeneralUpdateOperation> = fc.oneof(
    fc.tuple(path, fc.integer({ min: -5, max: 5 })).map(([p, v]) => ({
      $set: { [p]: v },
    })),
    fc.tuple(path, fc.integer({ min: -5, max: 5 })).map(([p, v]) => ({
      $set: { [p]: { x: v } },
    })),
    path.map((p) => ({ $unset: { [p]: "" } })),
    fc.tuple(field, sub).map(([f, s]) => ({ $rename: { [f]: s } }))
  );
  const doc = () => ({ a: { x: 1, y: 2 }, b: { x: 3 }, c: 4, d: { y: 5 } });

  it("when overlappingPaths is empty, either order gives the same document", () => {
    // Not vacuous: non-trivial disjoint pairs that sp2 applies, and pairs
    // whose order matters (which must be reported as overlapping).
    let commuting = 0;
    let orderMatters = 0;
    fc.assert(
      fc.property(
        fc.array(op, { maxLength: 3 }),
        fc.array(op, { maxLength: 3 }),
        (local, remote) => {
          if (overlappingPaths(local, remote).length > 0) {
            try {
              const ab = update(doc() as any, ...remote, ...local);
              const ba = update(doc() as any, ...local, ...remote);
              if (!deepEqual(ab, ba)) orderMatters++;
            } catch {
              // An operation that sp2 refuses on this document.
            }
            return;
          }
          let ab: unknown;
          let ba: unknown;
          try {
            ab = update(doc() as any, ...remote, ...local);
            ba = update(doc() as any, ...local, ...remote);
          } catch {
            return; // An operation that sp2 refuses on this document.
          }
          expect(deepEqual(ab, ba)).toBe(true);
          if (local.length > 0 && remote.length > 0) commuting++;
        }
      ),
      { numRuns: 500 }
    );
    expect(commuting).toBeGreaterThan(20);
    expect(orderMatters).toBeGreaterThan(20);
  });

  it("overlappingPaths is symmetric", () => {
    fc.assert(
      fc.property(
        fc.array(op, { maxLength: 3 }),
        fc.array(op, { maxLength: 3 }),
        (a, b) => {
          expect(overlappingPaths(a, b)).toEqual(overlappingPaths(b, a));
        }
      )
    );
  });
});
