/**
 * `connectReduxDevtools` with a fake extension object (the part of the
 * Redux DevTools extension API it uses: `connect` -> `init` / `send` /
 * `subscribe` / `unsubscribe`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@phenylene/sync-client";
import { createSyncServer, ENTITY, flush } from "../../client/test/sync-env";
import { connectReduxDevtools, createSyncRecorder } from "../src";

function fakeExtension() {
  const calls: { method: string; args: any[] }[] = [];
  let listener: ((message: any) => void) | undefined;
  const extension = {
    connect(options: Record<string, unknown>) {
      calls.push({ method: "connect", args: [options] });
      return {
        init: (state: unknown) => calls.push({ method: "init", args: [state] }),
        send: (action: any, state: unknown) =>
          calls.push({ method: "send", args: [action, state] }),
        subscribe: (l: (message: any) => void) => {
          listener = l;
          return () => {
            listener = undefined;
            calls.push({ method: "unsubscribeListener", args: [] });
          };
        },
        unsubscribe: () => calls.push({ method: "unsubscribe", args: [] }),
      };
    },
  };
  return {
    extension,
    calls,
    listening: () => listener !== undefined,
    sent: () =>
      calls.filter((c) => c.method === "send").map((c) => c.args[0].type),
  };
}

async function setUp() {
  const env = await createSyncServer();
  const client = createClient<any>({ transport: env.controllable.client });
  await client.useEntities([ENTITY]);
  return { ...env, client };
}

const follow = (env: Awaited<ReturnType<typeof setUp>>) =>
  env.client.follow({
    entityName: ENTITY,
    entity: { ...env.inserted.entity, secret: "canary-body" },
    versionId: env.inserted.versionId,
  } as any);

afterEach(() => {
  delete (globalThis as any).__REDUX_DEVTOOLS_EXTENSION__;
});

describe("connectReduxDevtools", () => {
  it("without an extension: a no-op (as on React Native and Node)", async () => {
    const env = await setUp();
    const bridge = connectReduxDevtools(env.client);
    expect(bridge.connected).toBe(false);
    bridge.disconnect();
    await follow(env);
  });

  it("connects read-only, sends the state and the recorder's events", async () => {
    const env = await setUp();
    const fake = fakeExtension();
    const bridge = connectReduxDevtools(env.client, {
      name: "my app",
      extension: fake.extension,
    });
    expect(bridge.connected).toBe(true);
    const [connect, init] = fake.calls;
    expect(connect.args[0]).toMatchObject({
      name: "my app",
      features: {
        jump: false,
        skip: false,
        reorder: false,
        import: false,
        dispatch: false,
        persist: false,
      },
    });
    expect(init.method).toBe("init");
    expect(init.args[0]).toMatchObject({
      entities: { [ENTITY]: {} },
      hasSession: false,
    });

    await follow(env);
    const pulling = env.client.pull({ entityName: ENTITY, id: env.id } as any);
    await flush();
    await env.take("pull").deliver();
    await pulling;
    await flush();
    expect(fake.sent()).toEqual([
      "phenyl/devtools/state",
      "phenyl/devtools/lineage",
      "phenyl/devtools/operation/start",
      "phenyl/devtools/operation/run",
      "phenyl/devtools/request/pull/sent",
      "phenyl/devtools/request/pull/settled",
      "phenyl/devtools/operation/end",
    ]);
    const settled = fake.calls.find(
      (c) =>
        c.method === "send" &&
        c.args[0].type === "phenyl/devtools/request/pull/settled"
    )!;
    expect(settled.args[0].payload).toMatchObject({
      type: "request",
      phase: "settled",
      ok: true,
    });
    expect(settled.args[1].entities[ENTITY][env.id]).toMatchObject({
      versionId: env.inserted.versionId,
      commitCount: 0,
    });
    bridge.disconnect();
    expect(fake.calls.map((c) => c.method)).toContain("unsubscribe");
  });

  it("read-only: no listener for messages from the monitor", async () => {
    const env = await setUp();
    const fake = fakeExtension();
    connectReduxDevtools(env.client, { extension: fake.extension });
    await follow(env);
    expect(fake.listening()).toBe(false);
    expect(fake.calls.filter((c) => c.method === "init")).toHaveLength(1);
  });

  it("an extension that throws: reported, the client goes on", async () => {
    const env = await setUp();
    const reported: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      reported.push(args[1]);
    });
    try {
      const boom = new Error("cannot serialize");
      const extension = {
        connect: () => ({
          init: () => {
            throw boom;
          },
          send: () => {
            throw boom;
          },
          unsubscribe: () => {
            throw boom;
          },
        }),
      };
      const bridge = connectReduxDevtools(env.client, { extension });
      await follow(env);
      const pulling = env.client.pull({
        entityName: ENTITY,
        id: env.id,
      } as any);
      await flush();
      await env.take("pull").deliver();
      await expect(pulling).resolves.toBeUndefined();
      await flush();
      bridge.disconnect();
      expect(reported.length).toBeGreaterThan(2);
      expect(reported.every((e) => e === boom)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  for (const [name, connect] of [
    [
      "throws",
      () => {
        throw new Error("no connection");
      },
    ],
    ["returns nothing", () => undefined],
    ["returns an object without init / send", () => ({})],
    ["returns a non-callable send", () => ({ init() {}, send: 1 })],
    [
      "returns an init getter that throws",
      () => ({
        get init(): never {
          throw new Error("no init");
        },
        send() {},
      }),
    ],
  ] as const) {
    it(`an extension whose connect ${name}: not connected, nothing subscribed`, async () => {
      const env = await setUp();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const onDevtoolsEvent = vi.spyOn(env.client, "onDevtoolsEvent");
      const subscribe = vi.spyOn(env.client, "subscribe");
      const bridge = connectReduxDevtools(env.client, {
        extension: { connect } as any,
      });
      expect(bridge.connected).toBe(false);
      expect(onDevtoolsEvent).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      bridge.disconnect();
      await follow(env);
      spy.mockRestore();
    });
  }

  it("the sanitized state is computed once per LocalState", async () => {
    const env = await setUp();
    const recorder = createSyncRecorder(env.client);
    const first = recorder.getState();
    expect(recorder.getState()).toBe(first);
    await follow(env);
    const second = recorder.getState();
    expect(second).not.toBe(first);
    expect(recorder.getState()).toBe(second);
    recorder.dispose();
  });

  it("finds the global extension; never sends the session id or entity bodies", async () => {
    const env = await setUp();
    const fake = fakeExtension();
    (globalThis as any).__REDUX_DEVTOOLS_EXTENSION__ = fake.extension;
    const bridge = connectReduxDevtools(env.client);
    expect(bridge.connected).toBe(true);
    await env.client.setSession({
      session: { id: "canary-session", entityName: "user", userId: "u" },
    } as any);
    await follow(env);
    expect(env.client.getState().session).toMatchObject({
      id: "canary-session",
    });
    const json = JSON.stringify(fake.calls);
    expect(json).not.toContain("canary-session");
    expect(json).not.toContain("canary-body");
    expect(json).toContain('"hasSession":true');
  });

  it("a recorder of the application is used as is, not disposed on disconnect", async () => {
    const env = await setUp();
    const recorder = createSyncRecorder(env.client, { includeData: true });
    const fake = fakeExtension();
    const bridge = connectReduxDevtools(env.client, {
      recorder,
      extension: fake.extension,
    });
    await follow(env);
    expect(JSON.stringify(fake.calls)).toContain("canary-body");
    bridge.disconnect();
    const before = recorder.getEvents().length;
    const pulling = env.client.pull({ entityName: ENTITY, id: env.id } as any);
    await flush();
    await env.take("pull").deliver();
    await pulling;
    await flush();
    expect(recorder.getEvents().length).toBeGreaterThan(before);
    expect(fake.sent()).not.toContain("phenyl/devtools/request/pull/sent");
  });
});
