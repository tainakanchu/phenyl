import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ConfirmedOperations,
  defaultCreateOperationId,
} from "../src/operation-ids";

describe("ConfirmedOperations", () => {
  const op = (n: number) => ({ $inc: { n } });
  const ids = (registry: ConfirmedOperations, key = "e/1") => [
    ...registry.of(key).keys(),
  ];

  it("remembers the operations per entity up to its capacity, forgetting the oldest first", () => {
    const r = new ConfirmedOperations(3);
    r.add("e/1", ["a", "b"], [op(1), op(2)]);
    r.add("e/1", ["c"], [op(3)]);
    expect(ids(r)).toEqual(["a", "b", "c"]);
    expect(r.of("e/1").get("b")).toEqual(op(2));
    r.add("e/1", ["d"], [op(4)]);
    expect(ids(r)).toEqual(["b", "c", "d"]);
    // Adding an id again makes it the newest.
    r.add("e/1", ["b"], [op(2)]);
    r.add("e/1", ["e"], [op(5)]);
    expect(ids(r)).toEqual(["d", "b", "e"]);
    r.add("e/1", [], []);
    expect(ids(r)).toEqual(["d", "b", "e"]);
    expect(r.of("unknown").size).toBe(0);
  });

  // Review item 3: a push of more commits than the capacity whose result
  // write did not land re-sent the evicted ones (DOUBLE-APPLY).
  it("never forgets the ids of the push being added", () => {
    const r = new ConfirmedOperations(3);
    r.add("e/1", ["x"], [op(0)]);
    r.add("e/1", ["a", "b", "c", "d", "e"], [1, 2, 3, 4, 5].map(op));
    expect(ids(r)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("never forgets ids still present among the entity's commits", () => {
    const r = new ConfirmedOperations(2);
    r.add("e/1", ["a", "b"], [op(1), op(2)]);
    r.add("e/1", ["c", "d"], [op(3), op(4)], ["a", "z"]);
    expect(ids(r)).toEqual(["a", "c", "d"]);
  });

  // Review items 3 and 4: a global capacity evicted the ids of one entity
  // when another one was added, and the ids of one entity confirmed the
  // commits copied to another.
  it("is per entity: adding to one entity never evicts another's; ids of one entity are not those of another", () => {
    const r = new ConfirmedOperations(3);
    r.add("e/1", ["a", "b", "c"], [1, 2, 3].map(op));
    r.add("e/2", ["d", "e", "f"], [4, 5, 6].map(op));
    expect(ids(r, "e/1")).toEqual(["a", "b", "c"]);
    expect(ids(r, "e/2")).toEqual(["d", "e", "f"]);
    expect(r.of("e/2").has("a")).toBe(false);
  });

  // N4: the registry was unbounded in the number of entities.
  it("is bounded in entities: the least recently recorded unprotected entity is forgotten first", () => {
    const protectedKeys = new Set<string>();
    const r = new ConfirmedOperations(10, 2, (key) => protectedKeys.has(key));
    expect(r.maxEntities).toBe(2);
    r.add("e/1", ["a"], [op(1)]);
    r.add("e/2", ["b"], [op(2)]);
    r.add("e/1", ["c"], [op(3)]); // e/1 is now the most recent
    r.add("e/3", ["d"], [op(4)]);
    expect(ids(r, "e/2")).toEqual([]);
    expect(ids(r, "e/1")).toEqual(["a", "c"]);
    expect(ids(r, "e/3")).toEqual(["d"]);

    // An entity with commits in the LocalState is never forgotten.
    protectedKeys.add("e/1");
    r.add("e/4", ["e"], [op(5)]);
    expect(ids(r, "e/1")).toEqual(["a", "c"]);
    expect(ids(r, "e/3")).toEqual([]);
    expect(ids(r, "e/4")).toEqual(["e"]);

    // Every other entity protected: the registry exceeds the cap, and the
    // entity being added is kept.
    protectedKeys.add("e/4");
    r.add("e/5", ["f"], [op(6)]);
    expect(ids(r, "e/1")).toEqual(["a", "c"]);
    expect(ids(r, "e/4")).toEqual(["e"]);
    expect(ids(r, "e/5")).toEqual(["f"]);
  });

  it("defaults to 1000 entities", () => {
    const r = new ConfirmedOperations();
    expect(r.maxEntities).toBe(1000);
    for (let i = 0; i <= 1000; i++) r.add(`e/${i}`, [`id${i}`], [op(i)]);
    expect(r.of("e/0").size).toBe(0);
    expect(r.of("e/1").size).toBe(1);
    expect(r.of("e/1000").size).toBe(1);
  });

  it("defaults to 1000 ids per entity", () => {
    const r = new ConfirmedOperations();
    expect(r.capacityPerEntity).toBe(1000);
    const first = Array.from({ length: 1000 }, (_, i) => `id${i}`);
    r.add(
      "e/1",
      first,
      first.map((_, i) => op(i))
    );
    r.add("e/1", ["id1000"], [op(1000)]);
    expect(r.of("e/1").size).toBe(1000);
    expect(r.of("e/1").has("id0")).toBe(false);
    expect(r.of("e/1").has("id1")).toBe(true);
    expect(r.of("e/1").has("id1000")).toBe(true);
  });
});

describe("defaultCreateOperationId", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses crypto.randomUUID when available", () => {
    const id = defaultCreateOperationId();
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(defaultCreateOperationId()).not.toBe(id);
  });

  it("falls back to a random string without crypto.randomUUID", () => {
    vi.stubGlobal("crypto", {});
    const id = defaultCreateOperationId();
    expect(id).toMatch(/^weak-[A-Za-z0-9]{16,}$/);
    expect(defaultCreateOperationId()).not.toBe(id);
  });

  // Review item 9: the fallback was `randomStringWithTimeStamp()`, whose
  // result is only Math.random characters (the stamp is computed but not
  // used): a weak Math.random (or a constant one, below) repeats ids.
  it("without crypto, ids stay unique even when Math.random repeats itself", () => {
    vi.stubGlobal("crypto", undefined);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const ids = Array.from({ length: 50 }, () => defaultCreateOperationId());
      expect(new Set(ids).size).toBe(50);
      for (const id of ids) expect(id).toMatch(/^weak-[A-Za-z0-9]{16,}$/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("uses crypto.getRandomValues when crypto.randomUUID is missing", () => {
    const real = globalThis.crypto;
    const getRandomValues = vi.fn((array: Uint8Array) =>
      real.getRandomValues(array)
    );
    vi.stubGlobal("crypto", { getRandomValues });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const a = defaultCreateOperationId();
      const b = defaultCreateOperationId();
      expect(getRandomValues).toHaveBeenCalled();
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[A-Za-z0-9]{22,}$/);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
