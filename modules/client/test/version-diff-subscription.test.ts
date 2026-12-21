/**
 * `subscribeVersionDiffs`: VersionDiffs from a `VersionDiffSubscriber` (here
 * an in-memory pub/sub the server publishes to, as a websocket server
 * would) are fed into `patch`, and optionally trigger pulls.
 */
import { describe, expect, it, vi } from "vitest";
import { VersionDiff, VersionDiffListener } from "@phenylene/interfaces";
import {
  createClient,
  createLocalStore,
  subscribeVersionDiffs,
  SyncEngine,
  VersionDiffTarget,
} from "../src";
import { createSyncServer, ENTITY, flush, networkFailed } from "./sync-env";

class InMemoryPubSub {
  listeners: VersionDiffListener[] = [];
  subscribeVersionDiff(listener: VersionDiffListener) {
    this.listeners.push(listener);
  }
  publishVersionDiff(versionDiff: VersionDiff) {
    this.listeners.forEach((listener) => listener(versionDiff));
  }
}

async function createEnv() {
  const pubsub = new InMemoryPubSub();
  const base = await createSyncServer({ versionDiffPublisher: pubsub });
  const client = createClient<any>({ transport: base.controllable.client });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const pulls = () =>
    base.controllable.all.filter((c) => c.method === "pull").length;
  /** Another client's push, straight to the server (publishes a diff without operation). */
  const otherPush = async (operation: object) => {
    const { versionId } = await base.server.get({
      entityName: ENTITY,
      id: base.id,
    });
    await base.server.push({
      entityName: ENTITY,
      id: base.id,
      operations: [operation],
      versionId,
    });
  };
  return { ...base, pubsub, client, counter, pulls, otherPush };
}

describe("subscribeVersionDiffs", () => {
  it("patches a diff that carries an operation and starts at the local versionId (no pull)", async () => {
    const env = await createEnv();
    subscribeVersionDiffs(env.pubsub, env.client, { pullOnNeedsPull: true });
    env.pubsub.publishVersionDiff({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: env.inserted.versionId,
      versionId: "v-next",
      operation: { $inc: { n: 5 } },
    } as VersionDiff);
    await flush();
    expect(env.counter.info()!.versionId).toBe("v-next");
    expect(env.counter.get()!.n).toBe(5);
    expect(env.pulls()).toBe(0);
  });

  it("a diff without operation (another client's push) changes nothing unless pullOnNeedsPull", async () => {
    const env = await createEnv();
    subscribeVersionDiffs(env.pubsub, env.client);
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    expect(env.pubsub.listeners).toHaveLength(1);
    expect(env.counter.info()!.versionId).toBe(env.inserted.versionId);
    expect(env.pulls()).toBe(0);
  });

  it("with pullOnNeedsPull, such a diff pulls the entity, which catches up", async () => {
    const env = await createEnv();
    subscribeVersionDiffs(env.pubsub, env.client, { pullOnNeedsPull: true });
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    expect(env.pulls()).toBe(1);
    await env.take("pull").deliver();
    await flush();
    expect(env.counter.get()).toEqual(await env.serverEntity());
    expect(env.counter.info()!.versionId).toBe(await env.serverVersionId());
  });

  it("coalesces pulls per entity: diffs during a pull cause at most one more pull", async () => {
    const env = await createEnv();
    subscribeVersionDiffs(env.pubsub, env.client, { pullOnNeedsPull: true });
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    const first = env.take("pull");
    // The first pull's response predates the later pushes.
    await first.executeOnServer();
    await env.otherPush({ $inc: { n: 1 } });
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    expect(env.pulls()).toBe(1);
    first.release();
    await flush();
    expect(env.pulls()).toBe(2);
    await env.take("pull").deliver();
    await flush();
    expect(env.pulls()).toBe(2);
    expect(env.counter.get()!.n).toBe(3);
    expect(env.counter.info()!.versionId).toBe(await env.serverVersionId());
  });

  it("does not pull for an entity that is not followed, nor once the local versionId is the diff's", async () => {
    const env = await createEnv();
    subscribeVersionDiffs(env.pubsub, env.client, { pullOnNeedsPull: true });
    env.pubsub.publishVersionDiff({
      entityName: ENTITY,
      id: "not-followed",
      prevVersionId: "a",
      versionId: "b",
    });
    env.pubsub.publishVersionDiff({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: "older",
      versionId: env.inserted.versionId,
    });
    await flush();
    expect(env.pulls()).toBe(0);
  });

  it("stops when unsubscribed", async () => {
    const env = await createEnv();
    const stop = subscribeVersionDiffs(env.pubsub, env.client, {
      pullOnNeedsPull: true,
    });
    stop();
    env.pubsub.publishVersionDiff({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: env.inserted.versionId,
      versionId: "v-next",
      operation: { $inc: { n: 5 } },
    } as VersionDiff);
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    expect(env.counter.info()!.versionId).toBe(env.inserted.versionId);
    expect(env.pulls()).toBe(0);
  });

  it("calls the source's unsubscribe function when it returns one", () => {
    const off = vi.fn();
    const stop = subscribeVersionDiffs(
      { subscribeVersionDiff: () => off },
      {
        getState: () => ({ entities: {} }) as any,
        patch: async () => {},
        pull: async () => {},
      }
    );
    stop();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("reports a failed pull to onError with the diff", async () => {
    const env = await createEnv();
    const onError = vi.fn();
    subscribeVersionDiffs(env.pubsub, env.client, {
      pullOnNeedsPull: true,
      onError,
    });
    await env.otherPush({ $inc: { n: 1 } });
    await flush();
    const error = networkFailed();
    env.take("pull").fail(error);
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBe(error);
    expect(onError.mock.calls[0][1]).toMatchObject({
      entityName: ENTITY,
      id: env.id,
    });
  });

  it("feeds a SyncEngine as well", async () => {
    const env = await createEnv();
    const store = createLocalStore<any>(env.client.getState());
    const engine = new SyncEngine<any, unknown>({
      transport: env.controllable.client,
      getState: () => store.getState(),
      writer: { apply: (ops) => store.apply(ops), reset: () => store.reset() },
    });
    const target: VersionDiffTarget<any> = engine;
    subscribeVersionDiffs(env.pubsub, target);
    env.pubsub.publishVersionDiff({
      entityName: ENTITY,
      id: env.id,
      prevVersionId: env.inserted.versionId,
      versionId: "v-next",
      operation: { $inc: { n: 2 } },
    } as VersionDiff);
    await flush();
    expect(store.getState().entities[ENTITY][env.id].versionId).toBe("v-next");
  });
});
