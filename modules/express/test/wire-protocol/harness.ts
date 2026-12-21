/*
 * Harness of the golden tests of the HTTP wire protocol
 * (wire-protocol.golden.test.ts): runs a request against a real HTTP server
 * (three front-ends, memory-db behind PhenylRestApi) and returns the exact
 * request and response, normalized only where the server generates values
 * (ids, stack traces).
 */
import http, { IncomingHttpHeaders, Server } from "http";
import { AddressInfo } from "net";
import express from "express";
import { createEntityClient } from "@phenylene/memory-db";
import PhenylRestApi from "@phenylene/rest-api";
import PhenylHttpServer from "@phenylene/http-server";
import { encodeRequest } from "@phenylene/http-rules";
import { createServerError } from "@phenylene/utils";
import {
  AuthenticationResult,
  EncodedHttpRequest,
  EntityState,
  GeneralFunctionalGroup,
  GeneralRequestData,
  GeneralRestApiHandler,
  LoginCommand,
  PushValidation,
} from "@phenylene/interfaces";
import { createPhenylApiMiddleware, createPhenylMiddleware } from "../../src";

export const FRONTS = [
  "createPhenylApiMiddleware",
  "createPhenylMiddleware",
  "PhenylHttpServer",
] as const;
export type Front = (typeof FRONTS)[number];

/** The request on the wire, as `PhenylHttpClient` sends it. */
export type WireRequest = {
  method: string;
  /** Path and query string, as sent (`?d=` + encodeURIComponent(JSON)). */
  url: string;
  /** The headers set by the encoder (fetch adds host, accept, etc.). */
  headers: { [name: string]: string };
  body?: string;
};

export type WireResponse = {
  status: number;
  /** The JSON body, normalized by a normalizer (`createNormalizer`). */
  body: unknown;
};

/**
 * The functional group shared by every case:
 * - member (users): login / logout; authenticate always succeeds.
 * - diary, legacy: no hooks (allow-all).
 * - secret: authorize requires a session (Unauthorized otherwise).
 * - strict: validate always throws a plain Error (BadRequest).
 * - wrapped: wrapExecution fails after the own execution (InternalServer,
 *   writeResult "unknown" for a write).
 * - getVersion (custom query), echo / forbidden / crash (custom commands).
 */
export function createFunctionalGroup(): GeneralFunctionalGroup {
  return {
    users: {
      member: {
        async authenticate(
          loginCommand: LoginCommand<"member", { email: string }>
        ): Promise<
          AuthenticationResult<"member", { id: string; name: string }, {}>
        > {
          return {
            preSession: {
              entityName: "member",
              expiredAt: "2999-01-01T00:00:00.000Z",
              userId: loginCommand.credentials.email,
            },
            user: { id: "m1", name: "Alice" },
            versionId: "v-m1-1",
          };
        },
      },
    },
    nonUsers: {
      diary: {},
      legacy: {},
      secret: {
        async authorize(_reqData: unknown, session: unknown) {
          return session != null;
        },
      },
      strict: {
        async validate() {
          throw new Error("title is required");
        },
      },
      wrapped: {
        async wrapExecution(
          reqData: unknown,
          session: unknown,
          executeOwn: (r: unknown, s: unknown) => Promise<unknown>
        ) {
          await executeOwn(reqData, session);
          throw new TypeError("post-processing failed");
        },
      },
    },
    customQueries: {
      getVersion: {
        async execute(query: { params: { name: string } }) {
          return { name: query.params.name, version: "1.2.3" };
        },
      },
    },
    customCommands: {
      echo: {
        async execute(command: { params: unknown }) {
          return { echoed: command.params };
        },
      },
      forbidden: {
        async execute() {
          throw createServerError("Not allowed to do this.", "Forbidden");
        },
      },
      crash: {
        async execute() {
          throw new TypeError("Cannot read properties of undefined");
        },
      },
    },
  } as unknown as GeneralFunctionalGroup;
}

/** A version entry of the seeded `_PhenylMeta.versions`. */
export function meta(...versions: [string, object | ""][]) {
  return {
    versions: versions.map(([id, op]) => ({
      id,
      op: op === "" ? "" : JSON.stringify(op),
    })),
  };
}

/**
 * The seeded data: entities with literal version ids, and a session
 * "sess-1" (member m1) that does not expire.
 */
export function createSeed(): EntityState<any> {
  return {
    pool: {
      diary: {
        d1: {
          id: "d1",
          title: "first",
          _PhenylMeta: meta(
            ["v-d1-1", ""],
            ["v-d1-2", { $set: { title: "first" } }]
          ),
        },
        d2: { id: "d2", title: "second", _PhenylMeta: meta(["v-d2-1", ""]) },
      },
      secret: {
        s1: { id: "s1", code: "xyz", _PhenylMeta: meta(["v-s1-1", ""]) },
      },
      strict: {
        t1: { id: "t1", title: "t", _PhenylMeta: meta(["v-t1-1", ""]) },
      },
      legacy: {
        // A version stored by a server before the D36 fix.
        l1: {
          id: "l1",
          title: "b",
          _PhenylMeta: meta(
            ["v-l1-1", ""],
            [
              "v-l1-2",
              { $set: { title: "b" }, $unset: { "_PhenylMeta.locked": "" } },
            ]
          ),
        },
      },
      wrapped: {
        w1: { id: "w1", n: 1, _PhenylMeta: meta(["v-w1-1", ""]) },
      },
      member: {
        m1: { id: "m1", name: "Alice", _PhenylMeta: meta(["v-m1-1", ""]) },
      },
      _PhenylSession: {
        "sess-1": {
          id: "sess-1",
          entityName: "member",
          userId: "m1",
          expiredAt: "2999-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

export type ServerOptions = {
  validatePushCommand?: PushValidation<any>;
};

export async function startFront(
  front: Front,
  options: ServerOptions = {}
): Promise<{ url: string; close: () => Promise<void> }> {
  const entityClient = createEntityClient<any>({
    entityState: createSeed(),
    ...(options.validatePushCommand
      ? { validatePushCommand: options.validatePushCommand }
      : {}),
  });
  const restApiHandler = new PhenylRestApi(createFunctionalGroup(), {
    entityClient,
  }) as unknown as GeneralRestApiHandler;

  let server: Server;
  if (front === "PhenylHttpServer") {
    server = http.createServer();
    const phenylServer = new PhenylHttpServer(server, { restApiHandler });
    await new Promise<void>((resolve) =>
      phenylServer.listen(0, "127.0.0.1", undefined, resolve)
    );
  } else {
    const app = express();
    app.use(
      front === "createPhenylApiMiddleware"
        ? createPhenylApiMiddleware(restApiHandler)
        : createPhenylMiddleware({ restApiHandler })
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
  }
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * The wire request of `reqData`: `encodeRequest`, with the query string
 * built the way `PhenylHttpClient` builds it (`stringifyQsParams`).
 */
export function toWireRequest(reqData: GeneralRequestData): WireRequest {
  const encoded: EncodedHttpRequest = encodeRequest(reqData);
  const qs =
    encoded.qsParams == null
      ? ""
      : "?" +
        Object.keys(encoded.qsParams)
          .map(
            (name) => `${name}=${encodeURIComponent(encoded.qsParams![name])}`
          )
          .join("&");
  return {
    method: encoded.method,
    url: encoded.path + qs,
    headers: encoded.headers as { [name: string]: string },
    ...(encoded.body !== undefined ? { body: encoded.body } : {}),
  };
}

export type RawResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
};

/** Sends `request` as is and reads the raw response. */
export function send(
  baseUrl: string,
  request: WireRequest
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      baseUrl + request.url,
      { method: request.method, headers: request.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (request.body !== undefined) req.write(request.body);
    req.end();
  });
}

/** The ids `timeStampWithRandomString` generates (9 + 15 characters). */
const GENERATED_ID = /\b0[0-9a-z]{8}[A-Za-z0-9]{15}\b/g;

/** `text` with every generated id replaced by "<id>" (raw bodies). */
export function replaceGeneratedIds(text: string): string {
  return text.replace(GENERATED_ID, "<id>");
}

/**
 * Replaces generated ids (in values and in keys) with `<id1>`, `<id2>`, ...
 * in order of first appearance across every response given to the same
 * normalizer (the same id gets the same label, so relations between the
 * steps of a case stay pinned), and the value of every `stack` property
 * (which must be a string) with "<stack>".
 */
export function createNormalizer(): (value: unknown) => unknown {
  const labels = new Map<string, string>();
  const replaceIds = (s: string) =>
    s.replace(GENERATED_ID, (id) => {
      if (!labels.has(id)) labels.set(id, `<id${labels.size + 1}>`);
      return labels.get(id)!;
    });
  const walk = (v: unknown, key?: string): unknown => {
    if (key === "stack") {
      if (typeof v !== "string") {
        throw new Error(`stack is not a string: ${JSON.stringify(v)}`);
      }
      return "<stack>";
    }
    if (typeof v === "string") return replaceIds(v);
    if (Array.isArray(v)) return v.map((e) => walk(e));
    if (v != null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, e]) => [replaceIds(k), walk(e, k)])
      );
    }
    return v;
  };
  return walk;
}

export function toWireResponse(
  raw: RawResponse,
  normalize: (value: unknown) => unknown
): WireResponse {
  return { status: raw.status, body: normalize(JSON.parse(raw.text)) };
}
