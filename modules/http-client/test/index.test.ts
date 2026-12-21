import { describe, it, beforeAll, afterAll } from "vitest";
import { createServer } from "http";
import { AddressInfo } from "net";
import assert from "assert";
import PhenylHttpServer from "@phenylene/http-server";
import PhenylRestApi from "@phenylene/rest-api";
import { createEntityClient } from "@phenylene/memory-db";
import { GeneralTypeMap } from "@phenylene/interfaces";
import PhenylHttpClient from "../src/index";

const entityClient = createEntityClient();

class NonUserDefinition {
  constructor() {}
}

const functionalGroup = {
  customQueries: undefined,
  customCommands: undefined,
  users: undefined,
  nonUsers: { nonUser: new NonUserDefinition() },
};

const restApiHandler = new PhenylRestApi(functionalGroup, {
  entityClient,
  sessionClient: entityClient.createSessionClient(),
});

const server = new PhenylHttpServer(createServer(), {
  restApiHandler,
  customRequestHandler: () =>
    Promise.resolve({
      headers: { "Content-Type": "text/plain" },
      body: "body text",
      statusCode: 200,
    }),
});

describe("constructor", () => {
  it("holds url when created", () => {
    const client = new PhenylHttpClient({ url: "http://127.0.0.1:8080" });
    const expected = "http://127.0.0.1:8080";

    assert.deepStrictEqual(client.url, expected);
  });
});

describe("PhenylHttpClient as http client", () => {
  // The server listens on an OS-assigned port so suites can run in parallel.
  let url: string;
  let client: PhenylHttpClient<GeneralTypeMap>;
  beforeAll(async () => {
    const port = await new Promise<number>((resolve, reject) => {
      server.server.once("error", reject);
      server.listen(0, undefined, undefined, () => {
        server.server.off("error", reject);
        resolve((server.server.address() as AddressInfo).port);
      });
    });
    url = `http://127.0.0.1:${port}`;
    client = new PhenylHttpClient({ url });
  });

  it("can handle request data", async () => {
    const { entity } = await client.insertAndGet({
      entityName: "nonUser",
      value: { id: "nonUser1" },
    });

    assert.strictEqual(entity.id, "nonUser1");
  });

  it("can handle request data with qsParams", async () => {
    const { entities } = await client.find({
      entityName: "nonUser",
      where: { id: "nonUser1" },
    });

    assert.strictEqual(entities.length, 1);
    assert.strictEqual(entities[0].id, "nonUser1");
  });

  it("throws error when fetch fails", async () => {
    client.url = "http://127.0.0.1:7000";
    let error;
    try {
      await client.find({
        entityName: "nonUser",
        where: { id: "nonUser1" },
      });
    } catch (e: any) {
      error = e;
    }
    assert.strictEqual(error.ok, 0);
    client.url = url;
  });

  describe("requestText", () => {
    it("returns text for the specified path", async () => {
      const text = await client.requestText("");
      assert.strictEqual(text, "body text");
    });
  });

  afterAll(() => {
    server.close();
  });
});
