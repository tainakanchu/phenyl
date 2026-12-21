/**
 * Conflict classification and notification (ADR-0015), over the real
 * in-memory server, through both front-ends that expose it:
 * `createClient` of `@phenylene/sync-client` and the Redux-backed client
 * (`createReduxPhenylClient`, whose conflicts come from the middleware's
 * engine).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
} from "redux";
import { createServerError } from "@phenylene/utils";
import { createClient } from "@phenylene/sync-client";
import type { SyncConflict, SyncEvent } from "@phenylene/sync-client";
import { createRedux, createReduxPhenylClient } from "../../src";
import {
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
  SyncEnvOptions,
} from "../../../client/test/sync-env";

const TIMEOUT = 1000;

type FrontEnd = "client" | "reduxClient";
const FRONT_ENDS: FrontEnd[] = ["client", "reduxClient"];

async function createEnv(
  frontEnd: FrontEnd,
  options: SyncEnvOptions & {
    requestTimeoutMs?: number;
    operationIdDedup?: "auto" | "on" | "off";
  } = {}
) {
  const base = await createSyncServer(options);
  const transport = base.controllable.client;
  let client: any;
  if (frontEnd === "client") {
    client = createClient<any>({
      transport,
      requestTimeoutMs: options.requestTimeoutMs,
      operationIdDedup: options.operationIdDedup,
    });
  } else {
    const phenylRedux = createRedux<any>({
      client: transport,
      requestTimeoutMs: options.requestTimeoutMs,
      operationIdDedup: options.operationIdDedup,
    });
    const store = createStore(
      combineReducers({
        phenyl: (state: any, action: AnyAction) =>
          phenylRedux.reducer(state, action as any),
      }),
      applyMiddleware(phenylRedux.middleware)
    );
    client = createReduxPhenylClient(store);
  }
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const events: SyncEvent[] = [];
  client.onSyncEvent((e: SyncEvent) => events.push(e));
  const ref = { entityName: ENTITY, id: base.id };
  const conflicts = (): readonly SyncConflict[] =>
    client.getConflicts(ENTITY, base.id);
  /** Another client's push, applied on the server directly. */
  const otherPush = async (operation: object) => {
    await base.server.push({
      ...ref,
      versionId: await base.serverVersionId(),
      operations: [operation],
    });
  };
  return { ...base, client, counter, events, ref, conflicts, otherPush };
}

/** Starts `op`, delivers every request it sends, and awaits it. */
async function settled<T>(env: { pending: any[] } & any, op: Promise<T>) {
  // Observed now: a rejection before the end is returned, not unhandled.
  const result = op.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error })
  );
  for (let i = 0; i < 10; i++) {
    await flush();
    const call = env.controllable.pending[0];
    if (!call) break;
    env.take().deliver();
  }
  const r = await result;
  if (!r.ok) throw r.error;
  return r.value;
}

for (const frontEnd of FRONT_ENDS) {
  describe(`conflicts (${frontEnd})`, () => {
    describe("samePath / rebased", () => {
      it("push over a concurrent change of the same field: samePath with the paths (server order kept, no LWW imposed)", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.push());
        const samePath = env.events.filter((e) => e.kind === "samePath");
        expect(samePath).toEqual([
          {
            kind: "samePath",
            entityName: ENTITY,
            id: env.id,
            source: "push",
            tag: expect.any(String),
            paths: ["n"],
            resolutions: ["dismiss"],
          },
        ]);
        expect(env.conflicts()).toEqual(samePath);
        // The server applied the push after the other change (its order).
        expect((await env.serverEntity()).n).toBe(5);
        expect(env.counter.info()!.commits).toEqual([]);
      });

      it("nested paths overlap by prefix", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { "meta.title": "L" } });
        await env.otherPush({ $set: { meta: { title: "R", by: "x" } } });
        await settled(env, env.counter.push());
        expect(env.conflicts().map((c) => c.paths)).toEqual([
          ["meta", "meta.title"],
        ]);
      });

      it("push over a concurrent change of another field: rebased, no conflict", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $push: { tags: "a" } });
        await env.otherPush({ $inc: { n: 1 } });
        await settled(env, env.counter.push());
        expect(env.events.map((e) => e.kind)).toEqual(["rebased"]);
        expect(env.events[0]).toMatchObject({
          source: "push",
          resolutions: [],
        });
        expect(env.conflicts()).toEqual([]);
        expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
      });

      it("a foreign operation identical to the pushed one is a samePath, not an echo (normal push path)", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $inc: { n: 1 } });
        await env.otherPush({ $inc: { n: 1 } });
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "push",
            paths: ["n"],
            resolutions: ["dismiss"],
          }),
        ]);
        expect((await env.serverEntity()).n).toBe(2);
      });

      it("no event when nobody else wrote", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await settled(env, env.counter.push());
        expect(env.events).toEqual([]);
      });

      it("pull under pending commits touching the same field: samePath (source pull) until keepLocal pushes them", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "pull",
            paths: ["n"],
            resolutions: ["keepLocal", "discardLocal", "dismiss"],
          }),
        ]);
        expect(env.counter.info()!.commits).toEqual([{ $set: { n: 5 } }]);
        const outcome: any = await settled(env, env.client.keepLocal(env.ref));
        expect(outcome.status).toBe("confirmed");
        expect(env.conflicts()).toEqual([]);
        expect((await env.serverEntity()).n).toBe(5);
      });

      it("keepLocal keeps the samePath when its push fails", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toHaveLength(1);
        const kept = env.client.keepLocal(env.ref);
        await flush();
        env.take("push").fail(networkFailed());
        const outcome: any = await kept;
        expect(outcome.status).toBe("failed");
        expect(env.conflicts()).toEqual([
          expect.objectContaining({ kind: "samePath", source: "pull" }),
        ]);
      });

      it("discardLocal drops the pending commits and takes the server's state", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toHaveLength(1);
        await settled(env, env.client.discardLocal(env.ref));
        expect(env.counter.info()!.commits).toEqual([]);
        expect(env.counter.info()!.origin.n).toBe(7);
        expect(env.conflicts()).toEqual([]);
        expect(env.client.getState().error).toBeUndefined();
      });

      it("a VersionDiff of another writer under pending commits: samePath (source patch)", async () => {
        const diffs: any[] = [];
        const env = await createEnv(frontEnd, { publishedDiffs: diffs });
        await env.counter.commit({ $set: { n: 5 } });
        await env.server.updateMulti({
          entityName: ENTITY,
          where: { id: env.id },
          operation: { $set: { n: 9 } },
        });
        expect(diffs).toHaveLength(1);
        await env.client.patch(diffs[0]);
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "patch",
            paths: ["n"],
          }),
        ]);
      });

      it("own operations echoed back are not concurrent changes: the VersionDiff of the push in flight", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 1 } });
        const pushed = env.counter.push();
        await flush();
        const call = env.take("push");
        const result = await call.executeOnServer();
        // A second edit of the same field while the push is in flight.
        await env.counter.commit({ $set: { n: 2 } });
        // The VersionDiff of the own push arrives before its response.
        await env.client.patch({
          ...env.ref,
          prevVersionId: env.inserted.versionId,
          versionId: result.versionId,
          operation: { $set: { n: 1 } },
        });
        call.release();
        await settled(env, pushed);
        expect(env.events.filter((e) => e.kind === "samePath")).toEqual([]);
        expect(env.conflicts()).toEqual([]);
      });

      it("own operations echoed back: the follow-up pull of a stale push", async () => {
        const diffs: any[] = [];
        const env = await createEnv(frontEnd, { publishedDiffs: diffs });
        await env.counter.commit({ $set: { n: 1 } });
        const pushed = env.counter.push();
        await flush();
        const call = env.take("push");
        // Another writer changes another field; its VersionDiff moves the
        // local versionId while the push is in flight.
        await env.server.updateMulti({
          entityName: ENTITY,
          where: { id: env.id },
          operation: { $push: { tags: "x" } },
        });
        await env.client.patch(diffs[0]);
        // A second edit of the same field.
        await env.counter.commit({ $set: { n: 2 } });
        await call.deliver();
        await settled(env, pushed);
        // The pull brought the own push back ({ $set: { n: 1 } }), which
        // touches the same field as the pending commit: not a conflict.
        expect(env.events.filter((e) => e.kind === "samePath")).toEqual([]);
        expect(env.counter.info()!.commits).toEqual([{ $set: { n: 2 } }]);
      });

      it("commits made while the push was in flight are compared too (normal path): samePath that suggests keepLocal / discardLocal", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $push: { tags: "a" } });
        const pushed = env.counter.push();
        await flush();
        const call = env.take("push");
        await env.counter.commit({ $set: { n: 2 } });
        await env.otherPush({ $set: { n: 9 } });
        await call.deliver();
        await settled(env, pushed);
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "push",
            paths: ["n"],
            resolutions: ["keepLocal", "discardLocal", "dismiss"],
          }),
        ]);
        expect(env.counter.info()!.commits).toEqual([{ $set: { n: 2 } }]);
      });

      it("a VersionDiff of another writer under the commits of the push in flight is a samePath", async () => {
        const diffs: any[] = [];
        const env = await createEnv(frontEnd, { publishedDiffs: diffs });
        await env.counter.commit({ $set: { n: 1 } });
        const pushed = env.counter.push();
        await flush();
        const call = env.take("push");
        await env.server.updateMulti({
          entityName: ENTITY,
          where: { id: env.id },
          operation: { $set: { n: 9 } },
        });
        await env.client.patch(diffs[0]);
        await call.deliver();
        await settled(env, pushed);
        expect(env.events.filter((e) => e.kind === "samePath")).toEqual([
          expect.objectContaining({ source: "patch", paths: ["n"] }),
        ]);
        expect((await env.serverEntity()).n).toBe(1);
      });

      it("a confirmed push drops the samePath of the pull it resolved", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toHaveLength(1);
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([]);
      });

      it("a foreign change in the follow-up pull of a stale push is a samePath", async () => {
        const diffs: any[] = [];
        const env = await createEnv(frontEnd, { publishedDiffs: diffs });
        await env.counter.commit({ $set: { n: 1 } });
        const pushed = env.counter.push();
        await flush();
        const call = env.take("push");
        await env.server.updateMulti({
          entityName: ENTITY,
          where: { id: env.id },
          operation: { $push: { tags: "x" } },
        });
        // A foreign change of the same field, applied before the push.
        await env.otherPush({ $set: { n: 9 } });
        await env.client.patch(diffs[0]);
        await call.deliver();
        await settled(env, pushed);
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "push",
            paths: ["n"],
          }),
        ]);
      });
    });

    describe("failures", () => {
      it("deleted: the entity was deleted on the server while local commits were pending (push and pull)", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $inc: { n: 1 } });
        await env.server.delete(env.ref);
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([
          {
            kind: "deleted",
            entityName: ENTITY,
            id: env.id,
            source: "push",
            tag: expect.any(String),
            error: {
              type: "NotFound",
              at: "server",
              message: expect.any(String),
              writeResult: "notApplied",
            },
            resolutions: ["unfollow", "dismiss"],
          },
        ]);
        env.client.dismissConflict(env.ref);
        expect(env.conflicts()).toEqual([]);
        await expect(settled(env, env.counter.pull())).rejects.toMatchObject({
          type: "NotFound",
        });
        expect(env.conflicts()).toEqual([
          expect.objectContaining({ kind: "deleted", source: "pull" }),
        ]);
        await env.client.unfollow(env.ref);
        expect(env.conflicts()).toEqual([]);
      });

      it("unauthorized (unauthenticated): authorize returned false; cleared by a confirmed push", async () => {
        let allow = false;
        const env = await createEnv(frontEnd, {
          definition: {
            authorize: (req: any) => req.method !== "push" || allow,
          },
        });
        await env.counter.commit({ $inc: { n: 1 } });
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "unauthorized",
            reason: "unauthenticated",
            source: "push",
            resolutions: [
              "reauthenticate",
              "retryPush",
              "discardLocal",
              "dismiss",
            ],
          }),
        ]);
        expect(env.counter.info()!.commits).toHaveLength(1);
        allow = true;
        const outcome: any = await settled(env, env.client.retryPush(env.ref));
        expect(outcome.status).toBe("confirmed");
        expect(env.conflicts()).toEqual([]);
      });

      it("unauthorized (forbidden): a definition threw Forbidden", async () => {
        const env = await createEnv(frontEnd, {
          definition: {
            authorize: (req: any) => {
              if (req.method === "push") {
                throw createServerError("Not the owner", "Forbidden");
              }
              return true;
            },
          },
        });
        await env.counter.commit({ $inc: { n: 1 } });
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "unauthorized",
            reason: "forbidden",
            error: expect.objectContaining({
              type: "Forbidden",
              message: "Not the owner",
            }),
          }),
        ]);
      });

      it("invalid: the validation refused the push (sanitized error: no stack, no detail)", async () => {
        const env = await createEnv(frontEnd, {
          definition: {
            validate: (req: any) => {
              if (req.method === "push") throw new Error("n is too large");
            },
          },
        });
        await env.counter.commit({ $set: { n: 1000 } });
        await settled(env, env.counter.push());
        const [conflict] = env.conflicts();
        expect(conflict).toMatchObject({
          kind: "invalid",
          source: "push",
          error: {
            type: "BadRequest",
            message: "Validation Failed. n is too large",
          },
          resolutions: ["discardLocal", "dismiss"],
        });
        expect(Object.keys(conflict.error!).sort()).toEqual([
          "at",
          "message",
          "type",
          "writeResult",
        ]);
        await settled(env, env.client.discardLocal(env.ref));
        expect(env.counter.info()!.commits).toEqual([]);
        expect(env.conflicts()).toEqual([]);
      });

      it("a failed delete of an entity that is not followed keeps no conflict (nothing would clear it)", async () => {
        const env = await createEnv(frontEnd, {
          definition: { authorize: (req: any) => req.method !== "delete" },
        });
        const outcome: any = await settled(
          env,
          env.client.deleteWithOutcome({ entityName: ENTITY, id: "nope" })
        );
        expect(outcome.status).toBe("failed");
        expect(env.client.getConflicts(ENTITY, "nope")).toEqual([]);
        expect(env.client.getConflicts()).toEqual([]);
      });

      it("pull failures suggest pull-side resolutions, and a successful pull clears them", async () => {
        let allow = false;
        const env = await createEnv(frontEnd, {
          definition: {
            authorize: (req: any) => req.method !== "pull" || allow,
          },
        });
        await expect(settled(env, env.counter.pull())).rejects.toMatchObject({
          type: "Unauthorized",
        });
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "unauthorized",
            reason: "unauthenticated",
            source: "pull",
            resolutions: ["reauthenticate", "pull", "dismiss"],
          }),
        ]);
        allow = true;
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toEqual([]);
      });

      it("a refused pull does not replace a refused push's conflict, and a later successful pull keeps the push side while its commits are pending", async () => {
        let allowPull = false;
        const env = await createEnv(frontEnd, {
          definition: {
            authorize: (req: any) =>
              req.method === "pull" ? allowPull : req.method !== "push",
          },
        });
        await env.counter.commit({ $inc: { n: 1 } });
        await settled(env, env.counter.push());
        const pushSide = expect.objectContaining({
          kind: "unauthorized",
          reason: "unauthenticated",
          source: "push",
          resolutions: [
            "reauthenticate",
            "retryPush",
            "discardLocal",
            "dismiss",
          ],
        });
        expect(env.conflicts()).toEqual([pushSide]);
        await expect(settled(env, env.counter.pull())).rejects.toMatchObject({
          type: "Unauthorized",
        });
        expect(env.conflicts()).toEqual([
          pushSide,
          expect.objectContaining({
            kind: "unauthorized",
            source: "pull",
            resolutions: ["reauthenticate", "pull", "dismiss"],
          }),
        ]);
        allowPull = true;
        await settled(env, env.counter.pull());
        expect(env.counter.info()!.commits).toHaveLength(1);
        expect(env.conflicts()).toEqual([pushSide]);
      });

      it("a refused pull does not replace a push refused by the validation", async () => {
        let allowPull = false;
        const env = await createEnv(frontEnd, {
          definition: {
            validate: (req: any) => {
              if (req.method === "push") throw new Error("n is too large");
              if (req.method === "pull" && !allowPull) {
                throw new Error("not now");
              }
            },
          },
        });
        await env.counter.commit({ $set: { n: 1000 } });
        await settled(env, env.counter.push());
        await expect(settled(env, env.counter.pull())).rejects.toMatchObject({
          type: "BadRequest",
        });
        expect(env.conflicts().map((c) => c.source)).toEqual(["push", "pull"]);
        allowPull = true;
        await settled(env, env.counter.pull());
        expect(env.counter.info()!.commits).toHaveLength(1);
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "invalid",
            source: "push",
            resolutions: ["discardLocal", "dismiss"],
          }),
        ]);
      });

      it("a network failure is not a conflict", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $inc: { n: 1 } });
        const p = env.counter.push();
        await flush();
        env.take("push").fail(networkFailed());
        await p;
        expect(env.events).toEqual([]);
        expect(env.conflicts()).toEqual([]);
      });
    });

    describe("unknown", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it("a timed-out push: unknown (pushResult) until resolveUnknown", async () => {
        const env = await createEnv(frontEnd, { requestTimeoutMs: TIMEOUT });
        await env.counter.commit({ $inc: { n: 1 } });
        const p = env.counter.push();
        await flush();
        vi.advanceTimersByTime(TIMEOUT);
        await p;
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "unknown",
            reason: "pushResult",
            source: "push",
            resolutions: ["resolveUnknown", "dismiss"],
          }),
        ]);
        await env.client.resolveUnknown(env.ref, "retry");
        expect(env.conflicts()).toEqual([]);
      });

      it("the resend after resolveUnknown(retry) on a server without dedup: its own applied operation echoed back is not a samePath", async () => {
        const env = await createEnv(frontEnd, {
          requestTimeoutMs: TIMEOUT,
          operationIdDedup: "off",
        });
        await env.counter.commit({ $set: { n: 5 } });
        const p = env.counter.push();
        await flush();
        vi.advanceTimersByTime(TIMEOUT);
        await p;
        // The timed-out push was applied; its response is lost.
        await env.take("push").executeOnServer();
        await env.client.resolveUnknown(env.ref, "retry");
        await settled(env, env.counter.push());
        expect(env.events.filter((e) => e.kind === "samePath")).toEqual([]);
        expect(env.conflicts()).toEqual([]);
        expect((await env.serverEntity()).n).toBe(5);
      });

      it("after resolveUnknown(retry), a pull that catches up ends the resend window: an identical foreign operation is reported again", async () => {
        const env = await createEnv(frontEnd, {
          requestTimeoutMs: TIMEOUT,
          operationIdDedup: "off",
        });
        await env.counter.commit({ $set: { n: 5 } });
        const p = env.counter.push();
        await flush();
        vi.advanceTimersByTime(TIMEOUT);
        await p;
        await env.take("push").executeOnServer();
        await env.client.resolveUnknown(env.ref, "retry");
        await settled(env, env.counter.pull());
        env.client.dismissConflict(env.ref);
        env.events.length = 0;
        await env.otherPush({ $set: { n: 5 } });
        await settled(env, env.counter.push());
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "samePath",
            source: "push",
            paths: ["n"],
          }),
        ]);
      });

      it("retryPush does not give up an unknown push (no double apply on a server without dedup) unless acceptDoubleApply", async () => {
        const env = await createEnv(frontEnd, {
          requestTimeoutMs: TIMEOUT,
          operationIdDedup: "off",
        });
        await env.counter.commit({ $inc: { n: 1 } });
        const p = env.counter.push();
        await flush();
        vi.advanceTimersByTime(TIMEOUT);
        await p;
        // The timed-out push was applied; its response is lost.
        await env.take("push").executeOnServer();
        const refused: any = await settled(env, env.client.retryPush(env.ref));
        expect(refused.status).toBe("unknown");
        expect(env.controllable.pending).toEqual([]);
        expect((await env.serverEntity()).n).toBe(1);
        expect(env.conflicts()).toEqual([
          expect.objectContaining({ kind: "unknown", reason: "pushResult" }),
        ]);
        const retried: any = await settled(
          env,
          env.client.retryPush(env.ref, { acceptDoubleApply: true })
        );
        expect(retried.status).toBe("confirmed");
        // Applied twice: what the caller accepted.
        expect((await env.serverEntity()).n).toBe(2);
        expect(env.conflicts()).toEqual([]);
      });

      it("a timed-out pull: unknown (pullTimeout), cleared by a pull that succeeds", async () => {
        const env = await createEnv(frontEnd, { requestTimeoutMs: TIMEOUT });
        const p = env.counter.pull();
        await flush();
        vi.advanceTimersByTime(TIMEOUT);
        await expect(p).rejects.toThrow();
        expect(env.conflicts()).toEqual([
          expect.objectContaining({
            kind: "unknown",
            reason: "pullTimeout",
            source: "pull",
          }),
        ]);
        env.take("pull");
        await settled(env, env.counter.pull());
        expect(env.conflicts()).toEqual([]);
      });
    });

    describe("lifecycle and query", () => {
      it("getConflicts keeps its reference until the conflicts change; subscribeConflicts notifies", async () => {
        const env = await createEnv(frontEnd);
        const empty = env.client.getConflicts();
        expect(env.client.getConflicts()).toBe(empty);
        let notified = 0;
        const unsubscribe = env.client.subscribeConflicts(() => notified++);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.push());
        expect(notified).toBe(1);
        const all = env.client.getConflicts();
        expect(all).toHaveLength(1);
        expect(env.client.getConflicts()).toBe(all);
        expect(env.client.getConflicts(ENTITY)).toEqual(all);
        expect(env.client.getConflicts("other")).toEqual([]);
        expect(Object.isFrozen(all)).toBe(true);
        // Re-following the entity renews its lineage: its conflicts go.
        await env.counter.follow(
          await env.serverEntity(),
          await env.serverVersionId()
        );
        expect(notified).toBe(2);
        expect(env.client.getConflicts()).toEqual([]);
        unsubscribe();
      });

      it("reset drops every conflict", async () => {
        const env = await createEnv(frontEnd);
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.push());
        expect(env.client.getConflicts()).toHaveLength(1);
        env.client.reset();
        expect(env.client.getConflicts()).toEqual([]);
      });

      it("a throwing listener does not break the operation", async () => {
        const env = await createEnv(frontEnd);
        const spy = vi.spyOn(console, "error").mockImplementation(() => {});
        env.client.onSyncEvent(() => {
          throw new Error("listener");
        });
        await env.counter.commit({ $set: { n: 5 } });
        await env.otherPush({ $set: { n: 7 } });
        await settled(env, env.counter.push());
        expect(env.counter.info()!.commits).toEqual([]);
        expect(env.conflicts()).toHaveLength(1);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
      });
    });
  });
}

describe("createRedux({ onSyncListenerError })", () => {
  it("receives the exceptions of the Redux-backed client's sync listeners", async () => {
    const base = await createSyncServer();
    const reported: unknown[] = [];
    const phenylRedux = createRedux<any>({
      client: base.server,
      onSyncListenerError: (e) => reported.push(e),
    });
    const store = createStore(
      combineReducers({
        phenyl: (state: any, action: AnyAction) =>
          phenylRedux.reducer(state, action as any),
      }),
      applyMiddleware(phenylRedux.middleware)
    );
    const client = createReduxPhenylClient<any>(store);
    await client.useEntities([ENTITY]);
    const counter = client.entity(ENTITY, base.id);
    await counter.follow(base.inserted.entity, base.inserted.versionId);
    const thrown = new Error("listener");
    client.onSyncEvent(() => {
      throw thrown;
    });
    await counter.commit({ $set: { n: 5 } });
    await base.server.push({
      entityName: ENTITY,
      id: base.id,
      versionId: await base.serverVersionId(),
      operations: [{ $set: { n: 7 } }],
    });
    await counter.push();
    expect(reported).toEqual([thrown]);
  });
});
