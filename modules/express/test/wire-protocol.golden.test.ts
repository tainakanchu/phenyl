/*
 * Golden tests of the HTTP wire protocol (docs/compatibility.md §4).
 *
 * Every case is run against three front-ends with memory-db behind
 * PhenylRestApi: the two express middlewares and @phenyl/http-server. The
 * request is the exact one PhenylHttpClient sends (checked against a
 * recording server below), and the response (status and JSON body) must be
 * the same on every front-end and equal to the expectation in
 * wire-protocol/expected.ts. Only server-generated ids (`<idN>`) and stack
 * traces (`<stack>`) are normalized.
 *
 * These tests pin the current behaviour, oddities included (see
 * expected.ts); a change of an expectation is a change of the wire protocol
 * and needs a row in docs/migration.md.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import http, { Server } from "http";
import { AddressInfo } from "net";
import PhenylHttpClient from "@phenyl/http-client";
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
} from "./wire-protocol/harness";

function wireRequestOf(
  step: typeof cases[number]["steps"][number]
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
        const headers: { [name: string]: string } = {};
        for (const name of ["authorization", "content-type"]) {
          const value = req.headers[name];
          if (typeof value === "string") {
            headers[name === "content-type" ? "Content-Type" : name] = value;
          }
        }
        const body = Buffer.concat(chunks).toString("utf8");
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
      expect(recorded).toEqual(reqDataSteps.map(wireRequestOf));
    });
  }
});

describe("response headers by front-end", () => {
  const request: WireRequest = {
    method: "GET",
    url: "/api/diary/d1",
    headers: {},
  };
  const notFound: WireRequest = {
    method: "GET",
    url: "/api/diary/nope",
    headers: {},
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
  for (const front of FRONTS) {
    it(front, async () => {
      const server = await startFront(front);
      try {
        for (const r of [request, notFound]) {
          const raw = await send(server.url, r);
          expect(raw.headers["content-type"]).toBe(contentTypes[front]);
          expect(raw.headers["content-length"]).toBe(
            String(Buffer.byteLength(raw.text))
          );
        }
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
