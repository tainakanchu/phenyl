import { describe, expect, it } from "vitest";
import { createServerError } from "../src/create-error";
import { markWriteResult, writeResultOf } from "../src/write-result";

describe("markWriteResult / writeResultOf", () => {
  it("survives toJSON -> JSON -> createServerError (the wire)", () => {
    const thrown = markWriteResult(new TypeError("boom"), "notApplied");
    const payload = createServerError(thrown as Error);
    expect(payload.type).toBe("InternalServer");
    const decoded = createServerError(JSON.parse(JSON.stringify(payload)));
    expect(decoded.type).toBe("InternalServer");
    expect(writeResultOf(decoded)).toBe("notApplied");
  });

  it("merges into an existing detail and keeps an earlier mark", () => {
    const e: any = new Error("x");
    e.detail = { foo: 1 };
    markWriteResult(e, "unknown");
    expect(e.detail).toEqual({ foo: 1, writeResult: "unknown" });
    markWriteResult(e, "notApplied");
    expect(writeResultOf(e)).toBe("unknown");
  });

  it("does not change the type or the message", () => {
    const e = createServerError("nope", "Forbidden");
    markWriteResult(e, "notApplied");
    expect(e.type).toBe("Forbidden");
    expect(e.message).toBe("nope");
  });

  it("replaces a non-object throw by a marked Error", () => {
    const e = markWriteResult(null, "unknown");
    expect(e).toBeInstanceOf(Error);
    expect(writeResultOf(e)).toBe("unknown");
    expect(writeResultOf(markWriteResult("str", "notApplied"))).toBe("notApplied");
  });

  it("leaves an error with a non-plain detail unmarked", () => {
    const e: any = new Error("x");
    e.detail = ["a"];
    markWriteResult(e, "unknown");
    expect(e.detail).toEqual(["a"]);
    expect(writeResultOf(e)).toBeUndefined();
  });

  it("reads nothing from unmarked values", () => {
    expect(writeResultOf(undefined)).toBeUndefined();
    expect(writeResultOf(new Error("x"))).toBeUndefined();
    expect(writeResultOf({ detail: { writeResult: "other" } })).toBeUndefined();
  });
});
