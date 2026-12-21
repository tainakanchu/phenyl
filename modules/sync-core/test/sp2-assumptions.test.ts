/**
 * Documents the sp2 behaviors that @phenylene/sync-core relies on.
 * If one of these fails after an sp2 upgrade, the sync core must be revisited.
 */
import { describe, it, expect } from "vitest";
import { update } from "sp2";

type Doc = { a: { x: number }; b: { y: number[] }; c: number };

const make = (): Doc => ({ a: { x: 1 }, b: { y: [1] }, c: 3 });

describe("sp2 assumptions", () => {
  it("does not mutate its input", () => {
    const doc = make();
    const snapshot = JSON.stringify(doc);
    update(doc, { $inc: { c: 1 } }, { $push: { "b.y": 2 } });
    expect(JSON.stringify(doc)).toBe(snapshot);
  });

  it("keeps references of unchanged subtrees", () => {
    const doc = make();
    const updated = update(doc, { $inc: { c: 1 } });
    expect(updated).not.toBe(doc);
    expect(updated.a).toBe(doc.a);
    expect(updated.b).toBe(doc.b);
  });

  it("returns the input itself when called without operations", () => {
    const doc = make();
    expect(update(doc)).toBe(doc);
    expect(update(doc, {})).toBe(doc);
  });

  it("returns the input itself for a no-op $set (contradicts the JSDoc 'different address')", () => {
    // sp2's JSDoc says update() returns "a new object (different address from
    // the input)", but a $set to an equal value returns the same reference.
    // The core does not depend on either behavior; this is documented only.
    const doc = make();
    expect(update(doc, { $set: { "a.x": 1 } })).toBe(doc);
  });

  it("$inc adds to numbers and creates missing paths (MongoDB semantics)", () => {
    const doc = make();
    expect(update(doc, { $inc: { c: 2 } }).c).toBe(5);
    expect(update(doc, { $inc: { "a.z": 2 } })).toEqual({
      ...doc,
      a: { x: 1, z: 2 },
    });
  });

  it("$push appends to arrays, creating missing arrays", () => {
    const doc = make();
    expect(update(doc, { $push: { "b.y": 2 } }).b.y).toEqual([1, 2]);
    expect(update(doc, { $push: { "b.z": 2 } } as any).b).toEqual({
      y: [1],
      z: [2],
    });
  });

  it("applies multiple operations in order", () => {
    const doc = make();
    expect(
      update(
        doc,
        { $set: { c: 10 } },
        { $inc: { c: 1 } },
        { $push: { "b.y": 2 } }
      )
    ).toEqual({ a: { x: 1 }, b: { y: [1, 2] }, c: 11 });
  });

  it("$rename: the new name is a literal key under the same parent (changedPaths)", () => {
    expect(
      update({ a: { b: 1, x: { y: 0 } } } as any, { $rename: { "a.b": "x.y" } })
    ).toEqual({ a: { "x.y": 1, x: { y: 0 } } });
  });

  it("an escaped dot in a document path is part of the key (changedPaths)", () => {
    expect(update({ a: { b: 0 } } as any, { $set: { "a\\.b": 1 } })).toEqual({
      a: { b: 0 },
      "a.b": 1,
    });
  });
});
