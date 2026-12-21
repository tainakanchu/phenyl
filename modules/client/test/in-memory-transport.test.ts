/**
 * `createInMemoryTransport`: a `PhenylRestApi` in the same process, reached
 * with the HTTP encoding and a JSON round-trip. Its equivalence with
 * `PhenylHttpClient` over a real HTTP server is tested in `@phenylene/redux`
 * (`test/integration/transport-equivalence.test.ts`), which has the HTTP
 * packages as devDependencies.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as root from "../src";
import { createClient, SyncTransport } from "../src";
import {
  createInMemoryTransport,
  PhenylInMemoryTransport,
} from "../src/in-memory";
import { createSyncServer, ENTITY } from "./sync-env";

const A = { $inc: { n: 1 } };

afterEach(() => {
  vi.useRealTimers();
});

describe("createInMemoryTransport", () => {
  it("is exported from the entry @phenylene/sync-client/in-memory only", () => {
    expect("createInMemoryTransport" in root).toBe(false);
    expect("PhenylInMemoryTransport" in root).toBe(false);
  });

  it("is a RestApiClient (and a SyncTransport) over the given PhenylRestApi", async () => {
    const env = await createSyncServer();
    const transport = createInMemoryTransport<any>(env.restApi);
    expect(transport).toBeInstanceOf(PhenylInMemoryTransport);
    const asSyncTransport: SyncTransport<any> = transport;

    const pushed = await asSyncTransport.push({
      entityName: ENTITY,
      id: env.id,
      operations: [A],
      versionId: env.inserted.versionId,
    });
    expect(pushed).toMatchObject({ hasEntity: 0, operations: [] });
    expect((await env.serverEntity()).n).toBe(1);

    const pulled = await asSyncTransport.pull({
      entityName: ENTITY,
      id: env.id,
      versionId: env.inserted.versionId,
    });
    expect(pulled).toMatchObject({ pulled: 1, operations: [A] });
    // The other methods of RestApiClient work as well.
    expect(
      (await transport.get({ entityName: ENTITY, id: env.id })).entity.n
    ).toBe(1);
  });

  it("server errors reject with the same error as the direct client gives", async () => {
    const env = await createSyncServer();
    const transport = createInMemoryTransport<any>(env.restApi);
    const query = { entityName: ENTITY, id: "no-such-id", versionId: "v" };
    const viaTransport = await transport.pull(query).catch((e: any) => e);
    const viaDirect = await env.server.pull(query).catch((e: any) => e);
    expect(viaTransport).toBeInstanceOf(Error);
    expect(viaTransport).toMatchObject({
      ok: 0,
      at: "server",
      type: "NotFound",
    });
    expect(viaTransport.message).toBe(viaDirect.message);
    expect(viaTransport.type).toBe(viaDirect.type);
  });

  it("copies requests and responses through JSON, as the wire does (the direct client does not)", async () => {
    const env = await createSyncServer({ lenientPush: true });
    const transport = createInMemoryTransport<any>(env.restApi);
    const born = new Date(0);
    const operation = { $set: { born, note: undefined } };
    await transport.push({
      entityName: ENTITY,
      id: env.id,
      operations: [operation],
      versionId: env.inserted.versionId,
    });
    const stored: any = await env.serverEntity();
    // As over HTTP: the Date arrives as its ISO string, undefined as null.
    expect(stored.born).toBe(born.toISOString());
    expect(stored.note).toBeNull();
    // The operation object given to the transport is not shared with the server.
    expect(operation.$set.born).toBe(born);
    // The direct client passes the objects as they are.
    await env.server.push({
      entityName: ENTITY,
      id: env.id,
      operations: [{ $set: { bornDirect: born } }],
      versionId: null,
    });
    expect(((await env.serverEntity()) as any).bornDirect).toBeInstanceOf(Date);

    // The response is a copy too: mutating it does not reach the server.
    const got: any = await transport.get({ entityName: ENTITY, id: env.id });
    got.entity.n = 999;
    expect((await env.serverEntity()).n).toBe(0);
  });

  it("drives createClient against the in-memory server", async () => {
    const env = await createSyncServer();
    const client = createClient<any>({
      transport: createInMemoryTransport<any>(env.restApi),
    });
    await client.useEntities([ENTITY]);
    const counter = client.entity(ENTITY, env.id);
    await counter.follow(env.inserted.entity, env.inserted.versionId);
    counter.commit(A);
    await counter.push();
    expect(counter.info()!.commits).toEqual([]);
    expect(counter.get()).toEqual(await env.serverEntity());
    expect((await env.serverEntity()).n).toBe(1);
  });

  it("latencyMs delays the request and the response", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const env = await createSyncServer();
    const transport = createInMemoryTransport<any>(env.restApi, {
      latencyMs: 100,
    });
    let done = false;
    const p = transport
      .push({
        entityName: ENTITY,
        id: env.id,
        operations: [A],
        versionId: env.inserted.versionId,
      })
      .then(() => (done = true));
    await vi.advanceTimersByTimeAsync(99);
    expect((await env.serverEntity()).n).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await env.serverEntity()).n).toBe(1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(done).toBe(true);
  });
});
