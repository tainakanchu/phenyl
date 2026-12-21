/**
 * The transports of `@phenylene/sync-client`:
 * - `PhenylHttpClient` (`@phenylene/http-client`) is a `SyncTransport` as it is
 *   (type-checked by `tsc --noEmit`, see the first test).
 * - `createInMemoryTransport` behaves like `PhenylHttpClient` over a real
 *   HTTP server: the same scenario of push / pull / login / logout / delete
 *   (successes, and server errors of push, pull and login) gives the same
 *   results and leaves the same
 *   server state, up to generated ids, versionIds and timestamps.
 */
import { afterAll, describe, expect, it } from "vitest";
import http from "http";
import PhenylHttpClient from "@phenylene/http-client";
import PhenylHttpServer from "@phenylene/http-server";
import PhenylRestApi from "@phenylene/rest-api";
import { createEntityClient as createMemoryClient } from "@phenylene/memory-db";
import { StandardUserDefinition } from "@phenylene/standards";
import { GeneralTypeMap, RestApiClient } from "@phenylene/interfaces";
import { SyncTransport } from "@phenylene/sync-client";
import {
  createInMemoryTransport,
  PhenylInMemoryTransport,
} from "@phenylene/sync-client/in-memory";
import { normalizeForComparison } from "../../../client/test/sync-env";
import { listenOnEphemeralPort } from "../helper";

describe("SyncTransport implementations (types)", () => {
  it("PhenylHttpClient and the in-memory transport are SyncTransports", () => {
    // For every type map.
    const asTransport = <TM extends GeneralTypeMap>(
      c: PhenylHttpClient<TM>
    ): SyncTransport<TM> => c;
    const http: SyncTransport<GeneralTypeMap> =
      new PhenylHttpClient<GeneralTypeMap>({
        url: "http://localhost",
      });
    const inMemory: SyncTransport<GeneralTypeMap> =
      {} as PhenylInMemoryTransport<GeneralTypeMap>;
    const full: RestApiClient<GeneralTypeMap> =
      {} as PhenylInMemoryTransport<GeneralTypeMap>;
    // @ts-expect-error a SyncTransport needs push / pull / login / logout / delete
    const missing: SyncTransport<GeneralTypeMap> = {
      push: http.push,
      pull: http.pull,
    };
    expect([asTransport, inMemory, full, missing]).toHaveLength(4);
  });
});

class Patient extends StandardUserDefinition {
  authorize() {
    return Promise.resolve(true);
  }
}

function createRestApi() {
  const dbClient = createMemoryClient<any>();
  const restApi = new PhenylRestApi<any>(
    {
      customQueries: {},
      customCommands: {},
      users: {
        patient: new Patient({
          accountPropName: "email",
          passwordPropName: "password",
          entityClient: dbClient as any,
          ttl: 24 * 3600,
        }),
      },
      nonUsers: { memo: {} },
    } as any,
    {
      entityClient: dbClient as any,
      sessionClient: dbClient.createSessionClient(),
    }
  );
  return { dbClient, restApi };
}

/** A thrown error, as data (the class differs by nothing but its fields). */
function errorData(e: any) {
  return {
    error: true,
    isError: e instanceof Error,
    ok: e.ok,
    at: e.at,
    type: e.type,
    message: e.message,
  };
}

async function attempt(fn: () => Promise<any>) {
  try {
    return { result: await fn() };
  } catch (e) {
    return errorData(e);
  }
}

/** The same scenario through `transport` against the server of `dbClient`. */
async function runScenario(
  transport: RestApiClient<any>,
  dbClient: ReturnType<typeof createMemoryClient>
) {
  const steps: Record<string, unknown> = {};
  const { entity: memo, versionId: v0 } = await transport.insertAndGet({
    entityName: "memo",
    value: { body: "", tags: [] },
  } as any);
  await transport.insertAndGet({
    entityName: "patient",
    value: { email: "a@example.com", password: "pass" },
  } as any);

  steps.loginFailure = await attempt(() =>
    transport.login({
      entityName: "patient",
      credentials: { email: "a@example.com", password: "wrong" },
    } as any)
  );
  const login: any = await attempt(() =>
    transport.login({
      entityName: "patient",
      credentials: { email: "a@example.com", password: "pass" },
    } as any)
  );
  steps.login = login;
  const sessionId = login.result.session.id;

  steps.push = await attempt(() =>
    transport.push(
      {
        entityName: "memo",
        id: memo.id,
        operations: [
          { $set: { body: "hello" } },
          // Values that do not survive JSON.
          { $set: { at: new Date(0), note: undefined } },
          { $push: { tags: "x" } },
        ],
        versionId: v0,
      } as any,
      sessionId
    )
  );
  steps.pushStale = await attempt(() =>
    transport.push(
      {
        entityName: "memo",
        id: memo.id,
        operations: [{ $set: { body: "stale" } }],
        versionId: "unknown-version-id-0000",
      } as any,
      sessionId
    )
  );
  steps.pull = await attempt(() =>
    transport.pull(
      { entityName: "memo", id: memo.id, versionId: v0 } as any,
      sessionId
    )
  );
  steps.pullFull = await attempt(() =>
    transport.pull(
      {
        entityName: "memo",
        id: memo.id,
        versionId: "unknown-version-id-0000",
      } as any,
      sessionId
    )
  );
  steps.delete = await attempt(() =>
    transport.delete({ entityName: "memo", id: memo.id } as any, sessionId)
  );
  steps.deleteAgain = await attempt(() =>
    transport.delete({ entityName: "memo", id: memo.id } as any, sessionId)
  );
  steps.pullDeleted = await attempt(() =>
    transport.pull(
      { entityName: "memo", id: memo.id, versionId: v0 } as any,
      sessionId
    )
  );
  steps.logout = await attempt(() =>
    transport.logout(
      { entityName: "patient", sessionId, userId: login.result.user.id } as any,
      sessionId
    )
  );
  steps.logoutAgain = await attempt(() =>
    transport.logout(
      { entityName: "patient", sessionId, userId: login.result.user.id } as any,
      sessionId
    )
  );
  return normalizeForComparison([
    {
      // Through JSON: results are compared as data.
      local: JSON.parse(JSON.stringify(steps)),
      server: JSON.parse(JSON.stringify((dbClient as any).entityState)),
      requests: [],
    },
  ]);
}

const servers: PhenylHttpServer[] = [];
afterAll(() => {
  for (const server of servers) server.close();
});

describe("createInMemoryTransport behaves like PhenylHttpClient", () => {
  it("gives the same results, errors and server state for the same scenario", async () => {
    const overHttp = createRestApi();
    const server = new PhenylHttpServer(http.createServer(), {
      restApiHandler: overHttp.restApi,
    });
    servers.push(server);
    const port = await listenOnEphemeralPort(server);
    const viaHttp = await runScenario(
      new PhenylHttpClient<any>({ url: `http://localhost:${port}` }),
      overHttp.dbClient
    );

    const inMemory = createRestApi();
    const viaInMemory = await runScenario(
      createInMemoryTransport<any>(inMemory.restApi),
      inMemory.dbClient
    );

    expect(viaInMemory).toEqual(viaHttp);

    // The scenario exercises successes of every method, and server errors of push, pull and login.
    const steps = (viaHttp as any)[0].local;
    expect(steps.login.result).toBeDefined();
    expect(steps.loginFailure).toMatchObject({
      error: true,
      isError: true,
      at: "server",
    });
    expect(steps.push.result).toBeDefined();
    expect(steps.pushStale).toMatchObject({ error: true, type: "BadRequest" });
    expect(steps.delete.result).toBeDefined();
    expect(steps.pullDeleted).toMatchObject({ error: true, type: "NotFound" });
    expect(steps.pullFull.result.entity).toBeDefined();
    expect(steps.logout.result).toBeDefined();
  });

  it("differs from the direct client on values that do not survive JSON (which the in-memory transport mimics)", async () => {
    const direct = createRestApi();
    const viaDirect = await runScenario(
      direct.restApi.createDirectClient() as any,
      direct.dbClient
    );
    const inMemory = createRestApi();
    const viaInMemory = await runScenario(
      createInMemoryTransport<any>(inMemory.restApi),
      inMemory.dbClient
    );
    expect(viaInMemory).not.toEqual(viaDirect);
  });
});
