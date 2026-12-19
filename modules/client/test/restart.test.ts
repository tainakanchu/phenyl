/**
 * Restart of the application (ADR-0014): the LocalState saved by
 * `createPersistence` while a push was in flight (or of unknown result) is
 * restored (`restoreLocalState`) into a new client, and `resume()` pushes
 * the pending commits. Over the real in-memory server (`./sync-env`): a
 * deduplicating server applies them exactly once; a server that ignores
 * `operationIds` (old server) applies a push that was in flight twice
 * (H7, a known limitation).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClient,
  createInMemoryPersistenceAdapter,
  createLocalStore,
  createPersistedClient,
  createPersistence,
  isPushResultUnknownError,
  restoreLocalState,
  resumePendingPushes,
  UnreadablePersistedStateError,
  PersistedCommitsDroppedError,
} from "../src";
import {
  createControllableClient,
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
} from "./sync-env";

const A = { $inc: { n: 1 }, $push: { tags: "a" } };
const B = { $inc: { n: 10 }, $push: { tags: "b" } };

/** A server that does not know `operationIds` (it never sees them). */
function oldServer(server: any) {
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "push") {
        return (command: any) => {
          const withoutIds = { ...command };
          delete withoutIds.operationIds;
          return target.push(withoutIds);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

async function createEnv(
  options: { old?: boolean; requestTimeoutMs?: number } = {}
) {
  const base = await createSyncServer();
  const backend = options.old ? oldServer(base.server) : base.server;
  const controllable = createControllableClient(backend);
  const client = createClient<any>({
    transport: controllable.client,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  const adapter = createInMemoryPersistenceAdapter();
  const persistence = createPersistence<any>({
    adapter,
    store: client,
    session: false,
    throttleMs: 50,
  });
  await client.useEntities([ENTITY]);
  await client
    .entity(ENTITY, base.id)
    .follow(base.inserted.entity, base.inserted.versionId);
  const ref = { entityName: ENTITY, id: base.id };

  /** A new process: a new client (and transport) over the saved snapshot. */
  const restart = async (clientOptions: { resumeOnOnline?: boolean } = {}) => {
    const { state, report } = restoreLocalState<any>(await adapter.load());
    const transport = createControllableClient(backend);
    const restarted = createClient<any>({
      transport: transport.client,
      store: createLocalStore<any>(state),
      ...clientOptions,
    });
    return { restarted, transport, report };
  };
  return {
    ...base,
    backend,
    controllable,
    take: controllable.take,
    client,
    adapter,
    persistence,
    ref,
    restart,
  };
}

/** Resumes, delivering each push to the server as it is sent. */
async function resumeDelivering(client: any, transport: any) {
  const resumed = client.resume();
  await flush();
  while (transport.pending.length > 0) {
    await transport.take().deliver();
    await flush();
  }
  return resumed;
}

/** Commits A and pushes it; the push is in flight (taken, not answered). */
async function pushInFlight(env: Awaited<ReturnType<typeof createEnv>>) {
  const push = env.client.commitAndPush({ ...env.ref, operation: A });
  await flush();
  const call = env.take("push");
  // The snapshot is saved while the push is in flight.
  await env.persistence.flush();
  return { push, call };
}

describe("restart with a push in flight", () => {
  it("a raw copy of the LocalState keeps the dead request tag forever; restoreLocalState clears it", async () => {
    const env = await createEnv();
    await pushInFlight(env);
    const raw = JSON.parse(JSON.stringify(env.client.getState()));
    expect(raw.network.requests).toHaveLength(1);

    // Before ADR-0014 (a raw copy into createLocalStore): the tag of a
    // request of the old process stays (a sync status shows "syncing").
    const transport = createControllableClient(env.backend);
    const rawClient = createClient<any>({
      transport: transport.client,
      store: createLocalStore<any>(raw),
    });
    await resumeDelivering(rawClient, transport);
    expect(rawClient.getState().network.requests).toEqual(raw.network.requests);

    // Restored: no per-process leftovers.
    const { state, report } = restoreLocalState<any>(raw);
    expect(report.status).toBe("restored");
    expect(state.network).toEqual({ requests: [], isOnline: true });
    expect(state).not.toHaveProperty("error");
  });

  it("deduplicating server, the push had been applied: resume applies it exactly once", async () => {
    const env = await createEnv();
    const { call } = await pushInFlight(env);
    await call.executeOnServer(); // applied; the response never arrives (crash)

    const { restarted, transport, report } = await env.restart();
    expect(report.status).toBe("restored");
    const info = restarted.entity(ENTITY, env.id).info()!;
    expect(info.commits).toEqual([A]);
    expect(restarted.getState().network.requests).toEqual([]);

    const resumed = await resumeDelivering(restarted, transport);
    expect(resumed).toEqual([
      {
        entityName: ENTITY,
        id: env.id,
        outcome: expect.objectContaining({ status: "confirmed" }),
      },
    ]);
    const sent = transport.all.filter((c) => c.method === "push");
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.operationIds).toEqual(info.commitIds);
    expect(sent[0].serverResult.duplicateOperationIds).toEqual(info.commitIds);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    const after = restarted.entity(ENTITY, env.id);
    expect(after.info()!.commits).toEqual([]);
    expect(after.get()).toMatchObject({ n: 1, tags: ["a"] });
    expect(restarted.getState().network.requests).toEqual([]);
  });

  it("deduplicating server, the push had not reached it: resume applies it once", async () => {
    const env = await createEnv();
    await pushInFlight(env); // never executed (lost before the server)
    const { restarted, transport } = await env.restart();
    await resumeDelivering(restarted, transport);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(restarted.entity(ENTITY, env.id).info()!.commits).toEqual([]);
  });

  it("known limitation (H7): a server that ignores operationIds applies a push that was in flight twice", async () => {
    const env = await createEnv({ old: true });
    const { call } = await pushInFlight(env);
    await call.executeOnServer();
    const { restarted, transport } = await env.restart();
    await resumeDelivering(restarted, transport);
    // Pinned: applied twice (no way to tell the resend from a new push).
    expect(await env.serverEntity()).toMatchObject({ n: 2, tags: ["a", "a"] });
    expect(restarted.entity(ENTITY, env.id).info()!.commits).toEqual([]);
  });

  it("commits made after the push was sent are pushed with it; only the new ones are applied", async () => {
    const env = await createEnv();
    const { call } = await pushInFlight(env);
    await call.executeOnServer();
    await env.client.commit({ ...env.ref, operation: B });
    await env.persistence.flush();
    const { restarted, transport } = await env.restart();
    await resumeDelivering(restarted, transport);
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
    expect(restarted.entity(ENTITY, env.id).get()).toMatchObject({
      n: 11,
      tags: ["a", "b"],
    });
  });

  it("known limitation (ADR-0012 window): after 100+ other versions the resend is refused; a pull and a new push apply it again", async () => {
    const env = await createEnv();
    const { call } = await pushInFlight(env);
    await call.executeOnServer();
    for (let i = 0; i < 101; i++) {
      await env.server.push({
        entityName: ENTITY,
        id: env.id,
        operations: [{ $inc: { m: 1 } }],
        versionId: await env.serverVersionId(),
      });
    }
    const { restarted, transport } = await env.restart();
    const [resumed] = await resumeDelivering(restarted, transport);
    // Refused, not applied (the default validator: "Too many diffs").
    expect(resumed.outcome!.status).toBe("failed");
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(restarted.entity(ENTITY, env.id).info()!.commits).toEqual([A]);
    // The server no longer has the operation id: from a newer base, the
    // commit is applied again.
    const pulled = restarted.pull(env.ref);
    await flush();
    await transport.take("pull").deliver();
    await pulled;
    const pushed = restarted.push(env.ref);
    await flush();
    await transport.take("push").deliver();
    await pushed;
    expect(await env.serverEntity()).toMatchObject({ n: 2, tags: ["a", "a"] });
  });

  it("a pushAndCommit in flight is not in the snapshot: the server may have it, a pull brings it", async () => {
    const env = await createEnv();
    void env.client.pushAndCommit({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await env.persistence.flush();
    await call.executeOnServer();
    const { restarted, transport } = await env.restart();
    const resumed = await resumeDelivering(restarted, transport);
    expect(resumed).toEqual([]);
    expect(restarted.entity(ENTITY, env.id).get()).toMatchObject({ n: 0 });
    const pull = restarted.entity(ENTITY, env.id).pull();
    await flush();
    await transport.take("pull").deliver();
    await pull;
    expect(restarted.entity(ENTITY, env.id).get()).toMatchObject({
      n: 1,
      tags: ["a"],
    });
  });
});

describe("restart after other failures", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a push of unknown result (timed out) saved before the restart: the old process's block is gone, resume resends it once", async () => {
    const env = await createEnv({ requestTimeoutMs: 1000 });
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    vi.advanceTimersByTime(1000);
    await flush();
    await push;
    expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
    const flushed = env.persistence.flush();
    await flush();
    await flushed;

    const { restarted, transport } = await env.restart();
    expect(restarted.getState()).not.toHaveProperty("error");
    await resumeDelivering(restarted, transport);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(restarted.entity(ENTITY, env.id).info()!.commits).toEqual([]);
  });

  it("NetworkFailed after the server applied (in unreachedCommits): resume pushes once and clears the entries", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    await call.executeOnServer();
    call.fail(networkFailed());
    await push;
    expect(env.client.getState().unreachedCommits).toHaveLength(1);
    const flushed = env.persistence.flush();
    await flush();
    await flushed;

    const { restarted, transport } = await env.restart();
    expect(restarted.getState().unreachedCommits).toHaveLength(1);
    await resumeDelivering(restarted, transport);
    expect(transport.all.filter((c) => c.method === "push")).toHaveLength(1);
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
    expect(restarted.getState().unreachedCommits).toEqual([]);
  });
});

describe("resume", () => {
  it("nothing pending: no request", async () => {
    const env = await createEnv();
    expect(await env.client.resume()).toEqual([]);
    expect(env.controllable.all).toEqual([]);
  });

  it("stale unreachedCommits entries (no commits left, entity gone) are removed without a request", async () => {
    const env = await createEnv();
    const { restarted, transport } = await env.restart();
    const saved = restoreLocalState<any>({
      ...JSON.parse(JSON.stringify(restarted.getState())),
      unreachedCommits: [
        { entityName: ENTITY, id: env.id, commitCount: 1, commitIds: ["gone"] },
        { entityName: ENTITY, id: "unknown", commitCount: 1 },
      ],
    }).state;
    const client = createClient<any>({
      transport: transport.client,
      store: createLocalStore<any>(saved),
    });
    expect(await client.resume()).toEqual([]);
    expect(client.getState().unreachedCommits).toEqual([]);
    expect(transport.all).toEqual([]);
  });

  it("a failed push keeps the entries (not sent again by the cleanup)", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    const resumed = env.client.resume();
    await flush();
    env.take("push").fail(networkFailed());
    const [result] = await resumed;
    expect(result.outcome!.status).toBe("failed");
    expect(
      env.controllable.all.filter((c) => c.method === "push")
    ).toHaveLength(1);
    expect(env.client.getState().unreachedCommits).toHaveLength(1);
  });

  it("a push that rejects does not stop the others, resume never rejects", async () => {
    const fake: any = {
      getState: () => ({
        entities: { x: { a: { commits: [1] }, b: { commits: [2] } } },
        unreachedCommits: [],
      }),
      pushWithOutcome: async ({ id }: any) => {
        if (id === "a") throw new Error("writer");
        return { status: "confirmed", tag: "t" };
      },
      repush: async () => {},
    };
    expect(await resumePendingPushes(fake)).toEqual([
      { entityName: "x", id: "a", error: new Error("writer") },
      { entityName: "x", id: "b", outcome: { status: "confirmed", tag: "t" } },
    ]);
  });

  it("resumeOnOnline: online() resumes the pending pushes", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    await env.persistence.flush();
    const { restarted, transport } = await env.restart({
      resumeOnOnline: true,
    });
    await restarted.offline();
    expect(transport.all).toEqual([]);
    const online = restarted.online();
    await flush();
    await transport.take("push").deliver();
    await online;
    expect(restarted.getState().network.isOnline).toBe(true);
    expect(await env.serverEntity()).toMatchObject({ n: 1 });
  });

  it("without resumeOnOnline, online() sends nothing", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    await env.client.offline();
    await env.client.online();
    await flush();
    expect(env.controllable.all).toEqual([]);
  });
});

describe("createPersistedClient", () => {
  it("restores, saves, and resumes", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    await env.persistence.flush();
    const transport = createControllableClient(env.backend);
    const { client, persistence, report } = await createPersistedClient<any>({
      transport: transport.client,
      persistence: { adapter: env.adapter, session: false, throttleMs: 0 },
    });
    expect(report.status).toBe("restored");
    expect(client.entity(ENTITY, env.id).info()!.commits).toEqual([A]);
    await resumeDelivering(client, transport);
    expect(await persistence.flush()).toBe(true);
    expect(
      restoreLocalState<any>(await env.adapter.load()).state.entities[ENTITY][
        env.id
      ].commits
    ).toEqual([]);
  });

  it("an unreadable snapshot: rejects and saves nothing, unless discardUnreadable", async () => {
    const adapter = createInMemoryPersistenceAdapter({ format: 99, state: {} });
    const transport = createControllableClient({});
    const error = await createPersistedClient<any>({
      transport: transport.client,
      persistence: { adapter, session: false },
    }).catch((e) => e);
    expect(error).toBeInstanceOf(UnreadablePersistedStateError);
    expect(error.snapshot).toEqual({ format: 99, state: {} });
    expect(JSON.parse(adapter.saved!)).toEqual({ format: 99, state: {} });

    const { client, report } = await createPersistedClient<any>({
      transport: transport.client,
      persistence: { adapter, session: false, discardUnreadable: true },
    });
    expect(report.status).toBe("rejected");
    expect(client.getState().entities).toEqual({});
  });

  it("session: false drops a stored session from the state and, once at start, from the storage (format 0 rewritten)", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    const legacy = {
      ...JSON.parse(JSON.stringify(env.client.getState())),
      session: { id: "secret", entityName: "user", userId: "u", expiredAt: "" },
    };
    const adapter = createInMemoryPersistenceAdapter(legacy);
    const { client, persistence, report } = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: { adapter, session: false, throttleMs: 0 },
    });
    expect(report.format).toBe(0);
    expect(client.getState()).not.toHaveProperty("session");
    expect(await persistence.flush()).toBe(true);
    const stored = JSON.parse(adapter.saved!);
    expect(stored.format).toBe(1);
    expect(adapter.saved).not.toContain("secret");
    expect(stored.state.entities[ENTITY][env.id].commits).toEqual([A]);
  });

  it("explicit undefined options mean the defaults (saveOnStart, restore.session)", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    const legacy = {
      ...JSON.parse(JSON.stringify(env.client.getState())),
      session: { id: "secret", entityName: "user", userId: "u", expiredAt: "" },
    };
    const adapter = createInMemoryPersistenceAdapter(legacy);
    const { client, persistence } = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: {
        adapter,
        session: false,
        throttleMs: 0,
        saveOnStart: undefined,
        restore: { session: undefined },
      },
    });
    expect(client.getState()).not.toHaveProperty("session");
    await new Promise((r) => setTimeout(r, 10));
    expect(await persistence.flush()).toBe(true);
    expect(JSON.parse(adapter.saved!).format).toBe(1);
    expect(adapter.saved).not.toContain("secret");
  });

  it("a snapshot of the current format, restored as saved: not rewritten at start", async () => {
    const env = await createEnv();
    await env.client.commit({ ...env.ref, operation: A });
    await env.persistence.flush();
    const saves = env.adapter.saves;
    const { persistence } = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: { adapter: env.adapter, session: true, throttleMs: 0 },
    });
    expect(await persistence.flush()).toBe(true);
    expect(env.adapter.saves).toBe(saves);
  });

  it("a commit lost by the JSON storage (a RegExp): rejected unless acceptDroppedCommits; then the prefix is restored, the tail reported, the storage not rewritten unless rewriteRepaired", async () => {
    const env = await createEnv();
    const lost = { $pull: { tags: { $regex: /^a$/ } } };
    await env.client.commit({ ...env.ref, operation: A });
    await env.client.commit({ ...env.ref, operation: lost });
    await env.client.commit({ ...env.ref, operation: B });
    expect(env.client.entity(ENTITY, env.id).info()!.head).toMatchObject({
      n: 11,
      tags: ["b"],
    });
    await env.persistence.flush();
    const stored = env.adapter.saved;
    const saves = env.adapter.saves;

    // By default: rejected, nothing created, the storage untouched.
    const refused = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: { adapter: env.adapter, session: false, throttleMs: 0 },
    }).catch((e) => e);
    expect(refused).toBeInstanceOf(PersistedCommitsDroppedError);
    expect(refused.report.commitsDropped).toBe(true);
    expect(refused.snapshot).toEqual(JSON.parse(stored!));
    await new Promise((r) => setTimeout(r, 10));
    expect(env.adapter.saves).toBe(saves);
    expect(env.adapter.saved).toBe(stored);

    const { client, persistence, report } = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: {
        adapter: env.adapter,
        session: false,
        throttleMs: 0,
        acceptDroppedCommits: true,
      },
    });
    expect(report.status).toBe("repaired");
    expect(report.commitsDropped).toBe(true);
    expect(client.entity(ENTITY, env.id).info()!.commits).toEqual([A]);
    const [issue] = report.issues;
    expect(issue.path).toBe(`state.entities.${ENTITY}.${env.id}.commits`);
    expect((issue.dropped as any).commits).toEqual([
      { $pull: { tags: { $regex: {} } } },
      B,
    ]);
    await new Promise((r) => setTimeout(r, 10));
    expect(await persistence.flush()).toBe(true);
    expect(env.adapter.saves).toBe(saves);
    expect(env.adapter.saved).toBe(stored);
    await persistence.stop();

    // Opt-in: rewritten at start.
    const opted = await createPersistedClient<any>({
      transport: createControllableClient(env.backend).client,
      persistence: {
        adapter: env.adapter,
        session: false,
        throttleMs: 0,
        acceptDroppedCommits: true,
        rewriteRepaired: true,
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(await opted.persistence.flush()).toBe(true);
    expect(env.adapter.saves).toBe(saves + 1);
    expect(
      JSON.parse(env.adapter.saved!).state.entities[ENTITY][env.id].commits
    ).toEqual([A]);
  });

  it("a failing load rejects", async () => {
    const adapter = createInMemoryPersistenceAdapter();
    adapter.load = () => Promise.reject(new Error("io"));
    await expect(
      createPersistedClient<any>({
        transport: createControllableClient({}).client,
        persistence: { adapter, session: false },
      })
    ).rejects.toThrow("io");
  });
});

describe("logging in again keeps the user's pending commits", () => {
  const unauthorized = () => {
    const e: any = new Error("Session expired");
    e.type = "Unauthorized";
    e.at = "server";
    return e;
  };
  const sessionOf = (id: string) => ({
    id: "s2",
    entityName: ENTITY,
    userId: id,
    expiredAt: "2100-01-01T00:00:00.000Z",
  });
  /** Changes the counter on the server (another client). */
  const serverPush = async (env: any, operation: any) =>
    env.server.push({
      entityName: ENTITY,
      id: env.id,
      operations: [operation],
      versionId: await env.serverVersionId(),
    });

  /**
   * A restart without a session: A failed with NetworkFailed before it
   * (in unreachedCommits), B was never sent, resume fails Unauthorized.
   */
  async function restartedWithoutSession() {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    env.take("push").fail(networkFailed());
    await push;
    await env.client.commit({ ...env.ref, operation: B });
    await env.persistence.flush();
    const saved = env.client.entity(ENTITY, env.id).info()!;
    const { restarted, transport } = await env.restart();
    const resumed = restarted.resume();
    await flush();
    transport.take("push").fail(unauthorized());
    await resumed;
    const kept = restarted.entity(ENTITY, env.id).info()!;
    expect(kept.commits).toEqual([A, B]);
    expect(restarted.getState().unreachedCommits).toHaveLength(1);
    return { env, restarted, transport, saved };
  }

  it("login: the commits and their commitIds are rebased onto the logged-in user, unreached entries kept; resume applies each once", async () => {
    const { env, restarted, transport, saved } =
      await restartedWithoutSession();
    await serverPush(env, { $push: { tags: "s" } });
    const login = restarted.login({
      entityName: ENTITY,
      credentials: {},
    } as any);
    await flush();
    transport.take("login").respondWith({
      session: sessionOf(env.id),
      user: await env.serverEntity(),
      versionId: await env.serverVersionId(),
    });
    await login;

    const info = restarted.entity(ENTITY, env.id).info()!;
    expect(restarted.getState().session).toMatchObject({ id: "s2" });
    expect(info.versionId).toBe(await env.serverVersionId());
    expect(info.origin).toMatchObject({ n: 0, tags: ["s"] });
    expect(info.commits).toEqual([A, B]);
    expect(info.commitIds).toEqual(saved.commitIds);
    expect(info.head).toMatchObject({ n: 11, tags: ["s", "a", "b"] });
    expect(restarted.getState().unreachedCommits).toHaveLength(1);

    await resumeDelivering(restarted, transport);
    expect(await env.serverEntity()).toMatchObject({
      n: 11,
      tags: ["s", "a", "b"],
    });
    expect(restarted.entity(ENTITY, env.id).info()!.commits).toEqual([]);
    expect(restarted.getState().unreachedCommits).toEqual([]);
  });

  it("setSession with the user: the same", async () => {
    const { env, restarted, transport, saved } =
      await restartedWithoutSession();
    await restarted.setSession({
      session: sessionOf(env.id),
      user: await env.serverEntity(),
      versionId: await env.serverVersionId(),
    } as any);
    const info = restarted.entity(ENTITY, env.id).info()!;
    expect(info.commits).toEqual([A, B]);
    expect(info.commitIds).toEqual(saved.commitIds);
    expect(restarted.getState().unreachedCommits).toHaveLength(1);
    await resumeDelivering(restarted, transport);
    expect(await env.serverEntity()).toMatchObject({ n: 11, tags: ["a", "b"] });
  });

  it("commits that cannot be applied to the logged-in user: the entity info is kept as it was", async () => {
    const { env, restarted } = await restartedWithoutSession();
    const before = restarted.entity(ENTITY, env.id).info()!;
    await serverPush(env, { $set: { tags: 5 } });
    await restarted.setSession({
      session: sessionOf(env.id),
      user: await env.serverEntity(),
      versionId: await env.serverVersionId(),
    } as any);
    expect(restarted.getState().session).toMatchObject({ id: "s2" });
    expect(restarted.entity(ENTITY, env.id).info()).toEqual(before);
    expect(restarted.getState().unreachedCommits).toHaveLength(1);
  });

  it("a push of the user in flight: the entity info is kept as it was, and the push's response is applied", async () => {
    const env = await createEnv();
    const push = env.client.commitAndPush({ ...env.ref, operation: A });
    await flush();
    const call = env.take("push");
    const before = env.client.entity(ENTITY, env.id).info()!;
    await env.client.setSession({
      session: sessionOf(env.id),
      user: await env.serverEntity(),
      versionId: await env.serverVersionId(),
    } as any);
    expect(env.client.getState().session).toMatchObject({ id: "s2" });
    expect(env.client.entity(ENTITY, env.id).info()).toEqual(before);
    await call.deliver();
    await push;
    await flush();
    expect(env.controllable.all.map((c) => c.method)).toEqual(["push"]);
    const info = env.client.entity(ENTITY, env.id).info()!;
    expect(info.commits).toEqual([]);
    expect(info.origin).toMatchObject({ n: 1, tags: ["a"] });
    expect(await env.serverEntity()).toMatchObject({ n: 1, tags: ["a"] });
  });

  it("a push of the user of unknown result: the entity info is kept and the push stays blocked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const env = await createEnv({ requestTimeoutMs: 1000 });
      const push = env.client.commitAndPush({ ...env.ref, operation: A });
      await flush();
      const call = env.take("push");
      await call.executeOnServer();
      vi.advanceTimersByTime(1000);
      await flush();
      await push;
      expect(isPushResultUnknownError(env.client.getState().error)).toBe(true);
      const before = env.client.entity(ENTITY, env.id).info()!;
      await env.client.setSession({
        session: sessionOf(env.id),
        user: await env.serverEntity(),
        versionId: await env.serverVersionId(),
      } as any);
      expect(env.client.entity(ENTITY, env.id).info()).toEqual(before);
      // Still blocked: not resent (a server that ignores operationIds
      // would apply it twice).
      await env.client.push(env.ref);
      await flush();
      expect(
        env.controllable.all.filter((c) => c.method === "push")
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
