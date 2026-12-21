/**
 * A few sync scenarios through `createClient` over the real in-memory server
 * (`./sync-env`). The full H/N/R scenario suites run in `@phenylene/redux`
 * through both its Redux adapter and `createClient`, comparing the outcomes
 * (`modules/redux/test/sync-helper.ts`).
 */
import { describe, it, expect } from "vitest";
import { createClient } from "../src";
import { createSyncServer, ENTITY, flush, networkFailed } from "./sync-env";

async function createEnv() {
  const base = await createSyncServer();
  const client = createClient<any>({ transport: base.controllable.client });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  return { ...base, client, counter };
}

const A = { $inc: { n: 1 } };
const B = { $inc: { n: 10 } };

describe("createClient over the in-memory server", () => {
  it("a commit made while its push is in flight stays local and is pushed next", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p1 = env.counter.push();
    env.counter.commit(B);
    await env.take("push").deliver();
    await p1;
    expect(env.counter.info()!.commits).toEqual([B]);
    expect(env.counter.info()!.origin.n).toBe(1);
    expect(env.counter.get()!.n).toBe(11);

    const p2 = env.counter.push();
    await env.take("push").deliver();
    await p2;
    expect(env.counter.info()!.commits).toEqual([]);
    expect((await env.serverEntity()).n).toBe(11);
    expect(env.counter.get()).toEqual(await env.serverEntity());
  });

  it("a failed push keeps the commits and records the error with the request tag", async () => {
    const env = await createEnv();
    env.counter.commit(A);
    const p = env.counter.push();
    const [tag] = env.client.getState().network.requests;
    env.take("push").fail(networkFailed());
    await p;
    await flush();
    const state = env.client.getState();
    expect(state.error).toMatchObject({
      type: "NetworkFailed",
      actionTag: tag,
    });
    expect(state.network.requests).toEqual([]);
    expect(env.counter.info()!.commits).toEqual([A]);
    expect((await env.serverEntity()).n).toBe(0);
  });
});
