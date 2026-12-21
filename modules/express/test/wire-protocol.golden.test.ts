/*
 * Golden tests of the HTTP wire protocol (docs/compatibility.md §4).
 *
 * Every case is run against three front-ends with memory-db behind
 * PhenylRestApi: the two express middlewares and @phenylene/http-server. The
 * request is the exact one PhenylHttpClient sends (checked against a
 * recording server below), and the response (status and JSON body) must be
 * the same on every front-end and equal to the expectation in
 * wire-protocol/expected.ts. Only server-generated ids (`<idN>`) and stack
 * traces (`<stack>`) are normalized.
 *
 * Separately: PhenylHttpClient sends every header it sends in the
 * expectation (only node-fetch's defaults are left out), the response
 * header names of each front-end (beyond those of the HTTP server and
 * express), a few raw bodies, and a path outside /api.
 *
 * These tests pin the current behaviour, oddities included (see
 * expected.ts); a change of an expectation is a change of the wire protocol
 * and needs a row in docs/migration.md.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import http, { Server } from "http";
import { AddressInfo } from "net";
import PhenylHttpClient from "@phenylene/http-client";
import { cases } from "./wire-protocol/cases";
import { expected, Exchange } from "./wire-protocol/expected";
import {
  FRONTS,
  WireRequest,
  send,
  startFront,
  toWireRequest,
  createNormalizer,
  toWireResponse,
  replaceGeneratedIds,
} from "./wire-protocol/harness";

function wireRequestOf(
  step: (typeof cases)[number]["steps"][number]
): WireRequest {
  return "reqData" in step ? toWireRequest(step.reqData) : step.raw;
}

const dump: { [name: string]: Exchange[] } = {};

describe("HTTP wire protocol (golden)", () => {
  afterAll(() => {
    // GOLDEN_DUMP=<file>: writes the actual exchanges (to review a change).
    if (process.env.GOLDEN_DUMP) {
      fs.writeFileSync(process.env.GOLDEN_DUMP, JSON.stringify(dump, null, 2));
    }
  });

  it("has an expectation for every case, and none for another", () => {
    expect(Object.keys(expected).sort()).toEqual(
      cases.map((c) => c.name).sort()
    );
  });

  for (const c of cases) {
    describe(c.name, () => {
      for (const front of FRONTS) {
        it(front, async () => {
          const server = await startFront(front, c.options);
          try {
            const normalize = createNormalizer();
            const exchanges: Exchange[] = [];
            for (const step of c.steps) {
              const request = wireRequestOf(step);
              const response = toWireResponse(
                await send(server.url, request),
                normalize
              );
              exchanges.push({ request, response });
            }
            if (front === FRONTS[0]) dump[c.name] = exchanges;
            expect(exchanges).toEqual(expected[c.name]);
          } finally {
            await server.close();
          }
        });
      }
    });
  }
});

describe("PhenylHttpClient sends the encoded request as is", () => {
  let server: Server;
  let url: string;
  let recorded: WireRequest[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        // Every header sent, except those of the fetch implementation
        // (node-fetch) with their default values: an extra header set by
        // PhenylHttpClient (or a default value it overrides) is recorded, and
        // so is a content-length that is not the length of the body.
        const headers: { [name: string]: string } = {};
        for (const [name, value] of Object.entries(req.headers)) {
          if (name === "host") continue;
          if (
            name === "content-length" &&
            value === String(Buffer.byteLength(body))
          ) {
            continue;
          }
          const fetchDefault = FETCH_DEFAULT_HEADERS[name];
          if (fetchDefault != null && fetchDefault.test(String(value))) {
            continue;
          }
          headers[name] = String(value);
        }
        recorded.push({
          method: req.method!,
          url: req.url!,
          headers,
          ...(body !== "" ? { body } : {}),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "find", payload: {} }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );

  for (const c of cases) {
    const reqDataSteps = c.steps.filter((s) => "reqData" in s);
    if (reqDataSteps.length === 0) continue;
    it(c.name, async () => {
      recorded = [];
      const client = new PhenylHttpClient<any>({ url });
      for (const step of reqDataSteps) {
        await client.handleRequestData((step as { reqData: any }).reqData);
      }
      expect(recorded).toEqual(
        reqDataSteps.map(wireRequestOf).map((r) => ({
          ...r,
          headers: lowerCaseKeys(r.headers),
        }))
      );
      // The client never sends a repeated key (which the servers reject with
      // 400): its query string is at most the single key "d".
      for (const { url: sent } of recorded) {
        const keys = [...new URL(sent, "http://x").searchParams.keys()];
        expect(keys).toEqual(keys.length === 0 ? [] : ["d"]);
      }
    });
  }
});

/** The headers node-fetch adds, with their default values. */
const FETCH_DEFAULT_HEADERS: { [name: string]: RegExp } = {
  accept: /^\*\/\*$/,
  "accept-encoding": /^gzip,deflate$/,
  // node-fetch >= 2.6.13 leaves this to Node's agent (`keep-alive`); older
  // versions forced `close`. A hop-by-hop header, not part of the protocol.
  connection: /^keep-alive$/,
  "user-agent": /^node-fetch\/1\.0 /,
};

function lowerCaseKeys(headers: { [name: string]: string }) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
  );
}

/** express's own 404 page (finalhandler) for GET /foo. */
const EXPRESS_NOT_FOUND = {
  status: 404,
  headers: {
    "content-length": "142",
    "content-security-policy": "default-src 'none'",
    "content-type": "text/html; charset=utf-8",
    "x-content-type-options": "nosniff",
  },
  text: '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot GET /foo</pre>\n</body>\n</html>\n',
};

describe("response headers by front-end", () => {
  // Headers of the HTTP server / express itself, not set by Phenyl.
  const IGNORED = ["date", "connection", "keep-alive", "etag", "x-powered-by"];
  const headerNames = (raw: { headers: object }) =>
    Object.keys(raw.headers)
      .filter((name) => !IGNORED.includes(name))
      .sort();

  const requests: { [name: string]: WireRequest } = {
    get: { method: "GET", url: "/api/diary/d1", headers: {} },
    "get (NotFound)": { method: "GET", url: "/api/diary/nope", headers: {} },
    "post (insertOne)": {
      method: "POST",
      url: "/api/diary/insertOne",
      headers: { "Content-Type": "application/json" },
      body: '{"entityName":"diary","value":{"id":"d9","title":"new"}}',
    },
    "put (updateById)": {
      method: "PUT",
      url: "/api/diary/updateById",
      headers: { "Content-Type": "application/json" },
      body: '{"entityName":"diary","id":"d1","operation":{"$set":{"title":"x"}}}',
    },
    "get (repeated query key: BadRequest)": {
      method: "GET",
      url: "/api/diary/d1?x=1&x=2",
      headers: {},
    },
    "post (malformed JSON: error)": {
      method: "POST",
      url: "/api/diary/insertOne",
      headers: { "Content-Type": "application/json" },
      body: '{"entityName":',
    },
  };
  // The exact bytes of a few bodies (key order, no whitespace).
  const rawBodies: { [name: string]: string } = {
    get: '{"type":"get","payload":{"entity":{"id":"d1","title":"first"},"versionId":"v-d1-2"}}',
    "post (insertOne)":
      '{"type":"insertOne","payload":{"n":1,"versionId":"<id>"}}',
    "put (updateById)":
      '{"type":"updateById","payload":{"n":1,"prevVersionId":"v-d1-2","versionId":"<id>"}}',
  };
  // createPhenylApiMiddleware answers with express's res.json, and
  // createPhenylMiddleware with ServerLogic's encodeResponse sent by
  // express's res.send (which appends the charset); PhenylHttpServer sends
  // encodeResponse's headers as they are.
  const contentTypes = {
    createPhenylApiMiddleware: "application/json; charset=utf-8",
    createPhenylMiddleware: "application/json; charset=utf-8",
    PhenylHttpServer: "application/json",
  };
  // A path outside /api: the express middlewares call next() (express's
  // own 404 page), PhenylHttpServer answers with the default
  // customRequestHandler of ServerLogic.
  const nonApi: WireRequest = { method: "GET", url: "/foo", headers: {} };
  const nonApiResponses = {
    createPhenylApiMiddleware: EXPRESS_NOT_FOUND,
    createPhenylMiddleware: EXPRESS_NOT_FOUND,
    PhenylHttpServer: {
      status: 404,
      headers: { "content-length": "64", "content-type": "text/plain" },
      text: 'Not Found.\nThe requested URL "/foo" is not found on this server.',
    },
  };

  for (const front of FRONTS) {
    it(front, async () => {
      const server = await startFront(front);
      try {
        for (const [name, r] of Object.entries(requests)) {
          const raw = await send(server.url, r);
          expect({ name, headers: headerNames(raw) }).toEqual({
            name,
            headers: ["content-length", "content-type"],
          });
          expect(raw.headers["content-type"]).toBe(contentTypes[front]);
          expect(raw.headers["content-length"]).toBe(
            String(Buffer.byteLength(raw.text))
          );
          if (name in rawBodies) {
            expect(replaceGeneratedIds(raw.text)).toBe(rawBodies[name]);
          }
        }
        const raw = await send(server.url, nonApi);
        const expectedNonApi = nonApiResponses[front];
        expect({
          status: raw.status,
          headers: Object.fromEntries(
            headerNames(raw).map((name) => [name, raw.headers[name]])
          ),
          text: raw.text,
        }).toEqual(expectedNonApi);
      } finally {
        await server.close();
      }
    });
  }
});

// decodeResponse reads only the body: PhenylHttpClient resolves the 201 of
// every insert method (D35) like a 200.
describe("PhenylHttpClient on a 201 response", () => {
  for (const front of FRONTS) {
    it(front, async () => {
      const server = await startFront(front);
      try {
        const client = new PhenylHttpClient<any>({ url: server.url });
        const one = await client.insertOne({
          entityName: "diary",
          value: { id: "c1", title: "a" },
        });
        expect(one.n).toBe(1);
        const multi = await client.insertMulti({
          entityName: "diary",
          values: [{ id: "c2", title: "b" }],
        });
        expect(multi.n).toBe(1);
        const got = await client.insertAndGet({
          entityName: "diary",
          value: { id: "c3", title: "c" },
        });
        expect(got.entity).toEqual({ id: "c3", title: "c" });
      } finally {
        await server.close();
      }
    });
  }
});

// A bracketed key (`?d[x]=1`) is an object only for the qs parser of
// express (the "extended" query parser, express 4's default), so the express
// middlewares reject it like a repeated key (400 BadRequest). Node's
// querystring (PhenylHttpServer) keeps the literal key "d[x]" with a string
// value: an unknown key, so the request is decoded as if it had no `d`
// (here: get by id).
describe("bracketed query keys", () => {
  const nested: WireRequest = {
    method: "GET",
    url: "/api/diary/d1?d[x]=1",
    headers: {},
  };
  const nestedSessionId: WireRequest = {
    method: "GET",
    url: "/api/diary/d1?sessionId[id]=sess-1",
    headers: {},
  };
  const badRequest = (name: string) => ({
    status: 400,
    body: {
      type: "error",
      payload: {
        ok: 0,
        at: "server",
        type: "BadRequest",
        message: `Invalid query string: the value of "${name}" is not a single string. Repeated keys (?a=1&a=2) and nested keys (?a[b]=1) are not allowed.`,
        stack: "<stack>",
      },
    },
  });
  const getD1 = {
    status: 200,
    body: {
      type: "get",
      payload: { entity: { id: "d1", title: "first" }, versionId: "v-d1-2" },
    },
  };
  const expectations: {
    [front in (typeof FRONTS)[number]]: [WireRequest, unknown][];
  } = {
    createPhenylApiMiddleware: [
      [nested, badRequest("d")],
      [nestedSessionId, badRequest("sessionId")],
    ],
    createPhenylMiddleware: [
      [nested, badRequest("d")],
      [nestedSessionId, badRequest("sessionId")],
    ],
    PhenylHttpServer: [
      [nested, getD1],
      [nestedSessionId, getD1],
    ],
  };

  for (const front of FRONTS) {
    it(front, async () => {
      const server = await startFront(front);
      try {
        for (const [request, response] of expectations[front]) {
          const raw = await send(server.url, request);
          expect(raw.headers["content-type"]).toBe(
            front === "PhenylHttpServer"
              ? "application/json"
              : "application/json; charset=utf-8"
          );
          expect(toWireResponse(raw, createNormalizer())).toEqual(response);
        }
      } finally {
        await server.close();
      }
    });
  }
});

// ServerLogic checks the query before dispatching, so a non-API path it
// serves (createPhenylMiddleware's /explorer, any path of PhenylHttpServer)
// gets the same 400 JSON error without calling customRequestHandler.
// createPhenylApiMiddleware does not serve /explorer (express's 404).
describe("/explorer with a repeated query key", () => {
  const explorer: WireRequest = {
    method: "GET",
    url: "/explorer?x=1&x=2",
    headers: {},
  };
  const badRequest = {
    status: 400,
    body: {
      type: "error",
      payload: {
        ok: 0,
        at: "server",
        type: "BadRequest",
        message:
          'Invalid query string: the value of "x" is not a single string. Repeated keys (?a=1&a=2) and nested keys (?a[b]=1) are not allowed.',
        stack: "<stack>",
      },
    },
  };
  const contentTypes = {
    createPhenylMiddleware: "application/json; charset=utf-8",
    PhenylHttpServer: "application/json",
  };

  for (const front of ["createPhenylMiddleware", "PhenylHttpServer"] as const) {
    it(front, async () => {
      const server = await startFront(front);
      try {
        const raw = await send(server.url, explorer);
        expect(raw.headers["content-type"]).toBe(contentTypes[front]);
        expect(toWireResponse(raw, createNormalizer())).toEqual(badRequest);
      } finally {
        await server.close();
      }
    });
  }

  it("createPhenylApiMiddleware", async () => {
    const server = await startFront("createPhenylApiMiddleware");
    try {
      const raw = await send(server.url, explorer);
      expect(raw.status).toBe(404);
      expect(raw.headers["content-type"]).toBe("text/html; charset=utf-8");
    } finally {
      await server.close();
    }
  });
});
