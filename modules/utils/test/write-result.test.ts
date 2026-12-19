import { describe, expect, it } from "vitest";
import { createServerError } from "../src/create-error";
import {
  errorOfResponsePayload,
  markWriteResult,
  markedServerErrorJSON,
  writeResultOf,
} from "../src/write-result";

describe("markWriteResult / writeResultOf", () => {
  it("survives toJSON -> JSON -> createServerError (the wire)", () => {
    const thrown = markWriteResult(new TypeError("boom"), "notApplied");
    const payload = createServerError(thrown as Error);
    expect(payload.type).toBe("InternalServer");
    const decoded = createServerError(JSON.parse(JSON.stringify(payload)));
    expect(decoded.type).toBe("InternalServer");
    expect(writeResultOf(decoded)).toBe("notApplied");
  });

  it("merges into an existing detail and keeps an earlier unknown mark", () => {
    const e: any = new Error("x");
    e.detail = { foo: 1 };
    markWriteResult(e, "unknown");
    expect(e.detail).toEqual({ foo: 1, writeResult: "unknown" });
    markWriteResult(e, "notApplied");
    expect(writeResultOf(e)).toBe("unknown");
  });

  it("an unknown mark overrides an earlier notApplied one (a shared instance)", () => {
    const shared: any = new Error("shared");
    markWriteResult(shared, "notApplied");
    markWriteResult(shared, "unknown");
    expect(writeResultOf(shared)).toBe("unknown");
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
    expect(writeResultOf(markWriteResult("str", "notApplied"))).toBe(
      "notApplied"
    );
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

describe("markedServerErrorJSON", () => {
  const wire = (payload: unknown) => JSON.parse(JSON.stringify(payload));

  it("a plain object with the mark; the thrown error is not changed", () => {
    const e: any = createServerError("nope", "Forbidden");
    e.detail = { foo: 1, writeResult: "notApplied" };
    const payload: any = markedServerErrorJSON(e, "unknown");
    expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
    expect(payload).toMatchObject({
      ok: 0,
      at: "server",
      type: "Forbidden",
      message: "nope",
      detail: { foo: 1, writeResult: "unknown" },
    });
    expect(e.detail).toEqual({ foo: 1, writeResult: "notApplied" });
  });

  it("an error with its own toJSON keeps the mark over JSON (and its fields)", () => {
    class CustomError extends Error {
      toJSON() {
        return { message: this.message, code: 42 };
      }
    }
    const decoded = createServerError(
      wire(markedServerErrorJSON(new CustomError("custom"), "unknown"))
    );
    expect(decoded.type).toBe("InternalServer");
    expect(writeResultOf(decoded)).toBe("unknown");
    expect(
      wire(markedServerErrorJSON(new CustomError("custom"), "unknown")).code
    ).toBe(42);
  });

  it("a non-plain detail keeps the mark over JSON", () => {
    class Detail {
      constructor(readonly reason: string) {}
    }
    for (const detail of [new Detail("r"), ["a"], "text", 3]) {
      const e: any = new Error("x");
      e.detail = detail;
      const decoded = createServerError(
        wire(markedServerErrorJSON(e, "unknown"))
      );
      expect(decoded.type).toBe("BadRequest");
      expect(writeResultOf(decoded)).toBe("unknown");
    }
    const e: any = new Error("x");
    e.detail = new Detail("r");
    expect(wire(markedServerErrorJSON(e, "unknown")).detail).toEqual({
      reason: "r",
      writeResult: "unknown",
    });
  });

  it("a non-object throw, and a detail that cannot be serialized", () => {
    expect(markedServerErrorJSON(null, "notApplied")).toMatchObject({
      type: "BadRequest",
      detail: { writeResult: "notApplied" },
    });
    const e: any = new Error("x");
    e.detail = {};
    e.detail.self = e.detail;
    expect(wire(markedServerErrorJSON(e, "unknown")).detail).toEqual({
      writeResult: "unknown",
    });
  });
});

describe("errorOfResponsePayload", () => {
  class AppError extends Error {
    code = "E_APP";
  }

  it("a payload of markedServerErrorJSON in this process: a marked copy of the same class", () => {
    const thrown: any = new AppError("app");
    thrown.detail = { reason: "r", writeResult: "notApplied" };
    const payload: any = markedServerErrorJSON(thrown, "unknown");
    expect(Object.keys(payload)).not.toContain("error");
    const copy: any = errorOfResponsePayload(payload);
    expect(copy).toBeInstanceOf(AppError);
    expect(copy).not.toBe(thrown);
    expect(copy).toMatchObject({
      code: "E_APP",
      message: "app",
      type: "InternalServer",
      at: "server",
    });
    expect(copy.detail).toEqual({ reason: "r", writeResult: "unknown" });
    expect(thrown.detail).toEqual({ reason: "r", writeResult: "notApplied" });
    expect(JSON.parse(JSON.stringify(copy))).toEqual(
      JSON.parse(JSON.stringify(payload))
    );
  });

  it("a read-only own property and a non-plain detail", () => {
    class Detail {}
    const thrown: any = new AppError("read-only");
    thrown.detail = new Detail();
    Object.defineProperty(thrown, "code", {
      value: "E_RO",
      writable: false,
      configurable: false,
    });
    const copy: any = errorOfResponsePayload(
      markedServerErrorJSON(thrown, "unknown")
    );
    expect(copy).toBeInstanceOf(AppError);
    expect(copy.code).toBe("E_RO");
    expect(writeResultOf(copy)).toBe("unknown");
    expect(thrown.detail).toBeInstanceOf(Detail);
  });

  it("a payload over JSON, or a non-Error throw: createServerError of the payload", () => {
    const overJSON = JSON.parse(
      JSON.stringify(markedServerErrorJSON(new AppError("a"), "unknown"))
    );
    const decoded: any = errorOfResponsePayload(overJSON);
    expect(Object.getPrototypeOf(decoded)).toBe(Error.prototype);
    expect(decoded.code).toBeUndefined();
    expect(writeResultOf(decoded)).toBe("unknown");
    const fromString: any = errorOfResponsePayload(
      markedServerErrorJSON("text", "notApplied")
    );
    expect(fromString.message).toBe("text");
    expect(writeResultOf(fromString)).toBe("notApplied");
  });

  it("keeps the original's stack trace on the copy", () => {
    class AppError extends Error {}
    const thrown = new AppError("boom");
    const copy: any = errorOfResponsePayload(
      markedServerErrorJSON(thrown, "unknown")
    );
    expect(copy).toBeInstanceOf(AppError);
    expect(typeof copy.stack).toBe("string");
    expect(copy.stack).toBe(thrown.stack);
  });

  it("falls back to a plain server error for host errors whose copy is unusable (DOMException)", () => {
    const thrown = new DOMException("timed out", "TimeoutError");
    const copy: any = errorOfResponsePayload(
      markedServerErrorJSON(thrown as any, "unknown")
    );
    expect(() => copy.message).not.toThrow();
    expect(copy.message).toBe("timed out");
    expect(() => String(copy)).not.toThrow();
    expect(copy.name).toBe("TimeoutError");
    expect(copy.detail.writeResult).toBe("unknown");
  });
});
