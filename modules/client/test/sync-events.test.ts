/**
 * `classifySyncFailure` (ADR-0015) and the in-memory conflict registry
 * (`SyncEventHub`). Engine scenarios over the in-memory server are in
 * `@phenyl/redux`'s `test/spec/conflicts.test.ts` (both front-ends).
 */
import { describe, expect, it, vi } from "vitest";
import {
  createLocalError,
  createServerError,
  markedServerErrorJSON,
} from "@phenyl/utils";
import { classifySyncFailure, summarizeSyncError } from "../src";
import { SyncEventHub } from "../src/sync-events";
import {
  followUpPullError,
  pushRefusedError,
  pushResultWriteUnknownError,
  pushTimedOutError,
  requestTimeoutError,
} from "../src/settle";
import { networkFailed } from "./sync-env";

const marked = (e: Error, mark: "notApplied" | "unknown") =>
  createServerError(markedServerErrorJSON(e, mark) as any);

describe("classifySyncFailure", () => {
  it("result unknown first (the engine's errors and raw unknown server failures)", () => {
    expect(classifySyncFailure(pushTimedOutError(1))).toEqual({
      kind: "unknown",
      reason: "pushResult",
    });
    expect(classifySyncFailure(pushRefusedError("delete"))).toEqual({
      kind: "unknown",
      reason: "deleteResult",
    });
    expect(classifySyncFailure(followUpPullError(networkFailed()))).toEqual({
      kind: "unknown",
      reason: "followUpPull",
    });
    expect(
      classifySyncFailure(pushResultWriteUnknownError(new Error("x")))
    ).toEqual({ kind: "unknown", reason: "pushResultWrite" });
    expect(classifySyncFailure(requestTimeoutError("pull", 1), "pull")).toEqual(
      { kind: "unknown", reason: "pullTimeout" }
    );
    expect(
      classifySyncFailure(createServerError("boom", "InternalServer"))
    ).toEqual({ kind: "unknown", reason: "pushResult" });
    expect(
      classifySyncFailure(
        marked(createServerError("x", "BadRequest"), "unknown"),
        "delete"
      )
    ).toEqual({ kind: "unknown", reason: "deleteResult" });
  });

  it("validation before the type: a validation error of any type is invalid", () => {
    expect(
      classifySyncFailure(
        createServerError("Validation Failed. no", "Forbidden")
      )
    ).toEqual({ kind: "invalid" });
    expect(
      classifySyncFailure(
        createServerError("Validation Failed. no", "NotFound")
      )
    ).toEqual({ kind: "invalid" });
  });

  it("NotFound, Unauthorized, Forbidden, BadRequest", () => {
    expect(classifySyncFailure(createServerError("gone", "NotFound"))).toEqual({
      kind: "deleted",
    });
    expect(
      classifySyncFailure(
        createServerError("Authorization Required.", "Unauthorized")
      )
    ).toEqual({ kind: "unauthorized", reason: "unauthenticated" });
    expect(classifySyncFailure(createServerError("no", "Forbidden"))).toEqual({
      kind: "unauthorized",
      reason: "forbidden",
    });
    expect(classifySyncFailure(createServerError("bad", "BadRequest"))).toEqual(
      { kind: "invalid" }
    );
  });

  it("not conflicts: network failures, client-side errors, an InternalServer proven not applied, a failed pull's InternalServer", () => {
    expect(classifySyncFailure(networkFailed())).toBeUndefined();
    expect(
      classifySyncFailure(createLocalError("x", "InvalidData"))
    ).toBeUndefined();
    expect(
      classifySyncFailure({ type: "NotFound", message: "client-made" })
    ).toBeUndefined();
    expect(
      classifySyncFailure(
        marked(createServerError("x", "InternalServer"), "notApplied")
      )
    ).toBeUndefined();
    expect(
      classifySyncFailure(createServerError("x", "InternalServer"), "pull")
    ).toBeUndefined();
    expect(classifySyncFailure(undefined)).toBeUndefined();
  });

  it("summarizeSyncError keeps type, at, message and the mark only", () => {
    const e = marked(
      createServerError("secret detail", "BadRequest"),
      "notApplied"
    ) as any;
    e.detail.payload = { password: "x" };
    expect(summarizeSyncError(e)).toEqual({
      type: "BadRequest",
      at: "server",
      message: "secret detail",
      writeResult: "notApplied",
    });
  });
});

describe("SyncEventHub", () => {
  const conflict = (kind: any, id = "1") => ({
    kind,
    entityName: "memo",
    id,
    source: "push" as const,
    resolutions: [],
  });

  it("delivers queued events and conflicts only on flush", () => {
    const hub = new SyncEventHub();
    const events: unknown[] = [];
    let notified = 0;
    hub.onSyncEvent((e) => events.push(e));
    hub.subscribeConflicts(() => notified++);
    hub.queue(conflict("invalid"));
    expect(events).toEqual([]);
    expect(hub.getConflicts()).toEqual([]);
    hub.flush();
    expect(events).toHaveLength(1);
    expect(notified).toBe(1);
    expect(hub.getConflicts("memo", "1")).toHaveLength(1);
  });

  it("keeps the latest conflict per entity and kind; rebased is never kept", () => {
    const hub = new SyncEventHub();
    hub.queue(conflict("invalid"));
    hub.queue({ ...conflict("invalid"), tag: "t2" });
    hub.queue(conflict("deleted"));
    hub.queue({ ...conflict("rebased"), kind: "rebased" } as any);
    hub.flush();
    expect(hub.getConflicts("memo", "1").map((c) => [c.kind, c.tag])).toEqual([
      ["invalid", "t2"],
      ["deleted", undefined],
    ]);
  });

  it("stable snapshots per query, renewed on change", () => {
    const hub = new SyncEventHub();
    const empty = hub.getConflicts("memo", "1");
    hub.queue(conflict("invalid", "1"));
    hub.queue(conflict("invalid", "2"));
    hub.flush();
    const all = hub.getConflicts();
    expect(hub.getConflicts()).toBe(all);
    expect(hub.getConflicts("memo")).toHaveLength(2);
    expect(hub.getConflicts("memo", "1")).not.toBe(empty);
    hub.dismiss("memo", "2");
    expect(hub.getConflicts()).not.toBe(all);
    expect(hub.getConflicts()).toHaveLength(1);
  });

  it("clears by predicate and clears all; no notification when nothing changed", () => {
    const hub = new SyncEventHub();
    let notified = 0;
    hub.subscribeConflicts(() => notified++);
    hub.queue(conflict("invalid"));
    hub.queue(conflict("samePath"));
    hub.flush();
    hub.queueClear("memo", "1", (c) => c.kind !== "samePath");
    hub.flush();
    expect(hub.getConflicts().map((c) => c.kind)).toEqual(["samePath"]);
    hub.queueClear("memo", "other");
    hub.flush();
    expect(notified).toBe(2);
    hub.queueClearAll();
    hub.flush();
    expect(hub.getConflicts()).toEqual([]);
    expect(notified).toBe(3);
  });

  it("a throwing listener is reported, the others still called", () => {
    const report = vi.fn();
    const hub = new SyncEventHub(report);
    const seen: unknown[] = [];
    hub.onSyncEvent(() => {
      throw new Error("listener");
    });
    hub.onSyncEvent((e) => seen.push(e));
    hub.queue(conflict("invalid"));
    hub.flush();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ message: "listener" })
    );
    expect(seen).toHaveLength(1);
  });
});
