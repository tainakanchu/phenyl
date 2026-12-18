import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ConfirmedOperationIds,
  defaultCreateOperationId,
} from "../src/operation-ids";

describe("ConfirmedOperationIds", () => {
  it("remembers ids up to its capacity, forgetting the oldest first", () => {
    const ids = new ConfirmedOperationIds(3);
    ids.add(["a", "b"]);
    ids.add(["c"]);
    expect(["a", "b", "c"].map((id) => ids.has(id))).toEqual([true, true, true]);
    ids.add(["d"]);
    expect(ids.has("a")).toBe(false);
    expect(["b", "c", "d"].map((id) => ids.has(id))).toEqual([true, true, true]);
    // Adding an id again makes it the newest.
    ids.add(["b"]);
    ids.add(["e"]);
    expect(ids.has("c")).toBe(false);
    expect(["b", "d", "e"].map((id) => ids.has(id))).toEqual([true, true, true]);
    expect(ids.filter(["x", "d", "b"])).toEqual(new Set(["d", "b"]));
    ids.add(undefined);
    expect(ids.has("e")).toBe(true);
  });

  it("defaults to 1000 ids", () => {
    const ids = new ConfirmedOperationIds();
    ids.add(Array.from({ length: 1001 }, (_, i) => `id${i}`));
    expect(ids.has("id0")).toBe(false);
    expect(ids.has("id1")).toBe(true);
    expect(ids.has("id1000")).toBe(true);
  });
});

describe("defaultCreateOperationId", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses crypto.randomUUID when available", () => {
    const id = defaultCreateOperationId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(defaultCreateOperationId()).not.toBe(id);
  });

  it("falls back to a random string without crypto.randomUUID", () => {
    vi.stubGlobal("crypto", {});
    const id = defaultCreateOperationId();
    expect(id).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(defaultCreateOperationId()).not.toBe(id);
  });
});
