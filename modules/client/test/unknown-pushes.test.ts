import { describe, expect, it } from "vitest";
import { MAX_UNKNOWN_PUSHES, UnknownPushes } from "../src/unknown-pushes";

describe("UnknownPushes bound", () => {
  it("never evicts an entry that still blocks its entity; evicts the others first", () => {
    const live = new Set(["live"]);
    const unknowns = new UnknownPushes((key) => live.has(key));
    unknowns.add("live", "g1", ["op-1"]);
    for (let i = 0; i < MAX_UNKNOWN_PUSHES + 10; i++) {
      unknowns.add(`gone-${i}`, "g", []);
    }
    expect(unknowns.blocks("live", "g1", [])).toBe(true);
    expect(unknowns.blocks("live", "g2", ["op-1"])).toBe(true);
    expect(unknowns.size).toBe(MAX_UNKNOWN_PUSHES);
    // The most recent unprotected entries are kept.
    expect(unknowns.blocks(`gone-${MAX_UNKNOWN_PUSHES + 9}`, "g", [])).toBe(
      true
    );
    expect(unknowns.blocks("gone-0", "g", [])).toBe(false);
  });

  it("goes over the bound rather than evicting protected entries", () => {
    const unknowns = new UnknownPushes(() => true);
    for (let i = 0; i < MAX_UNKNOWN_PUSHES + 5; i++) {
      unknowns.add(`e-${i}`, "g", []);
    }
    expect(unknowns.size).toBe(MAX_UNKNOWN_PUSHES + 5);
    expect(unknowns.blocks("e-0", "g", [])).toBe(true);
  });

  it("keeps one tag per entity (the latest) and forgets it with the entity's evicted entries", () => {
    const unknowns = new UnknownPushes((key) => key === "live");
    unknowns.add("live", "g", []);
    unknowns.setTag("live", "t1");
    unknowns.setTag("live", "t2");
    unknowns.add("gone", "g", []);
    unknowns.setTag("gone", "t3");
    for (let i = 0; i < MAX_UNKNOWN_PUSHES + 1; i++) {
      unknowns.add(`other-${i}`, "g", []);
    }
    expect(unknowns.takeTag("gone")).toBeUndefined();
    expect(unknowns.takeTag("live")).toBe("t2");
    expect(unknowns.takeTag("live")).toBeUndefined();
  });
});
