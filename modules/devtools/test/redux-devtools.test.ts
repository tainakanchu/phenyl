/**
 * `connectReduxDevtools` with a fake extension object (the part of the
 * Redux DevTools extension API it uses: `connect` -> `init` / `send` /
 * `subscribe` / `unsubscribe`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@phenyl/client";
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
    message: (m: any) => listener?.(m),
    sent: () => calls.filter((c) => c.method === "send").map((c) => c.args[0].type),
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
    expect(init.args[0]).toMatchObject({ entities: { [ENTITY]: {} }, hasSession: false });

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
      (c) => c.method === "send" && c.args[0].type === "phenyl/devtools/request/pull/settled"
    )!;
    expect(settled.args[0].payload).toMatchObject({ type: "request", phase: "settled", ok: true });
    expect(settled.args[1].entities[ENTITY][env.id]).toMatchObject({
      versionId: env.inserted.versionId,
      commitCount: 0,
    });
    bridge.disconnect();
    expect(fake.calls.map((c) => c.method)).toContain("unsubscribe");
  });

  it("messages from the monitor change nothing; START re-sends the state", async () => {
    const env = await setUp();
    const fake = fakeExtension();
    connectReduxDevtools(env.client, { extension: fake.extension });
    await follow(env);
    const state = env.client.getState();
    fake.message({ type: "DISPATCH", payload: { type: "JUMP_TO_STATE" }, state: "{}" });
    fake.message({ type: "ACTION", payload: "{\"type\":\"phenyl/reset\"}" });
    expect(env.client.getState()).toBe(state);
    const inits = () => fake.calls.filter((c) => c.method === "init").length;
    expect(inits()).toBe(1);
    fake.message({ type: "START" });
    expect(inits()).toBe(2);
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
    expect(env.client.getState().session).toMatchObject({ id: "canary-session" });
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
