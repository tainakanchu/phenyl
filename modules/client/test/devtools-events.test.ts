/**
 * The developer-tool events of the engine (ADR-0016) at the client level:
 * what is emitted for a queued push, how listener exceptions are handled,
 * and that nothing is built without a listener. Sequences over every
 * scenario (push / pull / conflict / timeout / dedup / persistence) and the
 * proof that a recorder changes nothing are in `@phenyl/devtools`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createClient,
  createInMemoryPersistenceAdapter,
  createPersistence,
  DevtoolsEvent,
} from "../src";
import { DevtoolsHub } from "../src/devtools-events";
import { createSyncServer, ENTITY, flush } from "./sync-env";

async function setUp(onSyncListenerError?: (error: unknown) => void) {
  const env = await createSyncServer({ respondWithOperationIds: true });
  const client = createClient<any>({
    transport: env.controllable.client,
    createTag: (() => {
      let n = 0;
      return () => `tag-${++n}`;
    })(),
    onSyncListenerError,
  });
  client.useEntities([ENTITY] as any);
  client.follow({
    entityName: ENTITY,
    entity: env.inserted.entity,
    versionId: env.inserted.versionId,
  } as any);
  return { ...env, client };
}

describe("engine developer-tool events", () => {
  it("a push: operation start / run / end, request sent / settled, registry", async () => {
    const env = await setUp();
    const events: DevtoolsEvent[] = [];
    env.client.onDevtoolsEvent((event) => events.push(event));
    env.client.commit({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 1 } },
    } as any);
    const pushed = env.client.push({ entityName: ENTITY, id: env.id } as any);
    await flush();
    await env.take("push").deliver();
    await pushed;
    await flush();
    const commitIds = env.client.getState().entities[ENTITY][env.id].commitIds;
    expect(commitIds).toEqual([]);
    expect(events.map((e) => [e.type, (e as any).phase ?? ""])).toEqual([
      ["operation", "start"],
      ["operation", "run"],
      ["request", "sent"],
      ["request", "settled"],
      ["outcome", ""],
      ["registry", ""],
      ["operation", "end"],
    ]);
    const [start, , sent, settled, outcome, registry, end] = events as any[];
    expect(outcome).toEqual({ type: "outcome", tag: "tag-1", status: "confirmed" });
    expect(start).toMatchObject({
      operation: "push",
      entityName: ENTITY,
      id: env.id,
      tag: "tag-1",
      queued: false,
    });
    expect(end).toMatchObject({ operationId: start.operationId, failed: false });
    expect(sent).toMatchObject({
      method: "push",
      tag: "tag-1",
      operationCount: 1,
      operationIdsSent: true,
      baseVersionId: env.inserted.versionId,
      data: { operations: [{ $inc: { n: 1 } }] },
    });
    expect(sent.operationIds).toHaveLength(1);
    expect(settled).toMatchObject({
      requestId: sent.requestId,
      ok: true,
      result: {
        hasEntity: false,
        appliedOperationIds: sent.operationIds,
        duplicateOperationIds: [],
      },
    });
    expect(registry).toEqual({
      type: "registry",
      entityName: ENTITY,
      id: env.id,
      operationIds: sent.operationIds,
    });
  });

  it("login: no credentials, no session in any event", async () => {
    const env = await setUp();
    const events: DevtoolsEvent[] = [];
    env.client.onDevtoolsEvent((event) => events.push(event));
    const loggingIn = env.client.login({
      entityName: "user",
      credentials: { email: "canary-credential", password: "canary-password" },
    } as any);
    await flush();
    env.take("login").respondWith({
      ok: 1,
      session: { id: "canary-session-id", userId: "u1", entityName: "user" },
      user: undefined,
      versionId: null,
    });
    await loggingIn;
    await flush();
    const json = JSON.stringify(events);
    expect(events.map((e) => [e.type, (e as any).phase])).toEqual([
      ["request", "sent"],
      ["request", "settled"],
      ["outcome", undefined],
    ]);
    expect(json).not.toContain("canary");
    expect(events[1]).not.toHaveProperty("data");
  });

  it("a listener exception goes to onSyncListenerError; the operation goes on", async () => {
    const reported: unknown[] = [];
    const env = await setUp((error) => reported.push(error));
    const boom = new Error("listener boom");
    env.client.onDevtoolsEvent(() => {
      throw boom;
    });
    const pulled = env.client.pull({ entityName: ENTITY, id: env.id } as any);
    await flush();
    await env.take("pull").deliver();
    await expect(pulled).resolves.toBeUndefined();
    await flush();
    expect(reported.length).toBeGreaterThan(0);
    expect(reported.every((e) => e === boom)).toBe(true);
  });

  it("without a listener, nothing is queued; unsubscribing stops the events", async () => {
    const hub = new DevtoolsHub();
    hub.queue({ type: "lineage" });
    const events: DevtoolsEvent[] = [];
    const unsubscribe = hub.subscribe((event) => events.push(event));
    hub.flush();
    expect(events).toEqual([]);
    hub.queue({ type: "lineage", entityName: "a", id: "1" });
    unsubscribe();
    await flush();
    expect(events).toEqual([]);
  });

  it("events are delivered in a microtask when no write follows", async () => {
    const hub = new DevtoolsHub();
    const events: DevtoolsEvent[] = [];
    hub.subscribe((event) => events.push(event));
    hub.queue({ type: "lineage" });
    expect(events).toEqual([]);
    await Promise.resolve();
    expect(events).toEqual([{ type: "lineage" }]);
  });

  it("persistence: save start / done, and failed with a sanitized error", async () => {
    const env = await setUp();
    const adapter = createInMemoryPersistenceAdapter();
    const onError = vi.fn();
    const persistence = createPersistence<any>({
      adapter,
      store: env.client.store,
      session: false,
      throttleMs: 0,
      onError,
    });
    const events: unknown[] = [];
    persistence.onDevtoolsEvent!((event) => events.push(event));
    env.client.commit({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 1 } },
    } as any);
    await persistence.flush();
    await flush();
    expect(events).toEqual([
      { type: "persistence", action: "save", phase: "start" },
      { type: "persistence", action: "save", phase: "done" },
    ]);
    events.length = 0;
    const failure: any = new Error("disk full");
    failure.detail = { secret: "canary" };
    adapter.save = async () => {
      throw failure;
    };
    env.client.commit({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 1 } },
    } as any);
    await persistence.flush();
    await flush();
    expect(events).toEqual([
      { type: "persistence", action: "save", phase: "start" },
      {
        type: "persistence",
        action: "save",
        phase: "failed",
        error: { message: "disk full" },
      },
    ]);
    expect(onError).toHaveBeenCalledWith(failure);
    await persistence.stop();
  });
});
