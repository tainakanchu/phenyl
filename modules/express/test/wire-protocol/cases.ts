/*
 * Cases of the golden tests of the HTTP wire protocol. Each step is a
 * RequestData (encoded as PhenylHttpClient encodes it) or a raw request,
 * sent in order to one server. The seed and the functional group are in
 * harness.ts; the expected exchanges are in expected.ts.
 */
import { GeneralRequestData } from "@phenylene/interfaces";
import { ServerOptions, WireRequest } from "./harness";

export type Step = { reqData: GeneralRequestData } | { raw: WireRequest };

export type Case = {
  name: string;
  options?: ServerOptions;
  steps: Step[];
};

const SESSION = "sess-1";

export const cases: Case[] = [
  // ---- reads
  {
    name: "find",
    steps: [
      {
        reqData: {
          method: "find",
          payload: { entityName: "diary", where: { title: "first" } },
        },
      },
    ],
  },
  {
    name: "find (with a session: authorization header)",
    steps: [
      {
        reqData: {
          method: "find",
          payload: { entityName: "secret", where: {} },
          sessionId: SESSION,
        },
      },
    ],
  },
  {
    name: "findOne",
    steps: [
      {
        reqData: {
          method: "findOne",
          payload: { entityName: "diary", where: { id: "d2" } },
        },
      },
    ],
  },
  {
    name: "findOne (no match: NotFound)",
    steps: [
      {
        reqData: {
          method: "findOne",
          payload: { entityName: "diary", where: { title: "none" } },
        },
      },
    ],
  },
  {
    name: "get",
    steps: [
      {
        reqData: { method: "get", payload: { entityName: "diary", id: "d1" } },
      },
    ],
  },
  {
    name: "get (missing id: NotFound)",
    steps: [
      {
        reqData: {
          method: "get",
          payload: { entityName: "diary", id: "nope" },
        },
      },
    ],
  },
  {
    name: "getByIds",
    steps: [
      {
        reqData: {
          method: "getByIds",
          payload: { entityName: "diary", ids: ["d1", "d2"] },
        },
      },
    ],
  },
  {
    name: "pull (known versionId: operations)",
    steps: [
      {
        reqData: {
          method: "pull",
          payload: { entityName: "diary", id: "d1", versionId: "v-d1-1" },
        },
      },
    ],
  },
  {
    name: "pull (unknown versionId: entity)",
    steps: [
      {
        reqData: {
          method: "pull",
          payload: { entityName: "diary", id: "d1", versionId: "v-unknown" },
        },
      },
    ],
  },
  // ---- inserts
  {
    name: "insertOne (201)",
    steps: [
      {
        reqData: {
          method: "insertOne",
          payload: { entityName: "diary", value: { id: "d9", title: "new" } },
        },
      },
    ],
  },
  {
    name: "insertMulti (201)",
    steps: [
      {
        reqData: {
          method: "insertMulti",
          payload: {
            entityName: "diary",
            values: [
              { id: "d8", title: "a" },
              { id: "d9", title: "b" },
            ],
          },
        },
      },
    ],
  },
  {
    name: "insertAndGet (201)",
    steps: [
      {
        reqData: {
          method: "insertAndGet",
          payload: { entityName: "diary", value: { id: "d9", title: "new" } },
        },
      },
    ],
  },
  {
    name: "insertAndGetMulti (201)",
    steps: [
      {
        reqData: {
          method: "insertAndGetMulti",
          payload: {
            entityName: "diary",
            values: [{ id: "d8", title: "a" }, { title: "generated id" }],
          },
        },
      },
    ],
  },
  // ---- updates
  {
    name: "updateById",
    steps: [
      {
        reqData: {
          method: "updateById",
          payload: {
            entityName: "diary",
            id: "d1",
            operation: { $set: { title: "updated" } },
          },
        },
      },
    ],
  },
  {
    name: "updateById (missing id: NotFound)",
    steps: [
      {
        reqData: {
          method: "updateById",
          payload: {
            entityName: "diary",
            id: "nope",
            operation: { $set: { title: "updated" } },
          },
        },
      },
    ],
  },
  {
    name: "updateMulti",
    steps: [
      {
        reqData: {
          method: "updateMulti",
          payload: {
            entityName: "diary",
            where: {},
            operation: { $set: { read: true } },
          },
        },
      },
    ],
  },
  {
    name: "updateAndGet",
    steps: [
      {
        reqData: {
          method: "updateAndGet",
          payload: {
            entityName: "diary",
            id: "d2",
            operation: { $set: { title: "updated" } },
          },
        },
      },
    ],
  },
  {
    name: "updateAndFetch",
    steps: [
      {
        reqData: {
          method: "updateAndFetch",
          payload: {
            entityName: "diary",
            where: { id: "d2" },
            operation: { $set: { read: true } },
          },
        },
      },
    ],
  },
  // ---- push
  {
    name: "push (one operation), then pull",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d1",
            versionId: "v-d1-1",
            operations: [{ $set: { title: "pushed" } }],
          },
        },
      },
      {
        reqData: {
          method: "pull",
          payload: { entityName: "diary", id: "d1", versionId: "v-d1-2" },
        },
      },
    ],
  },
  {
    name: "push (two operations), then pull",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d2",
            versionId: "v-d2-1",
            operations: [{ $set: { title: "a" } }, { $set: { body: "b" } }],
          },
        },
      },
      {
        reqData: {
          method: "pull",
          payload: { entityName: "diary", id: "d2", versionId: "v-d2-1" },
        },
      },
    ],
  },
  {
    name: "pull (a version stored by an older server)",
    steps: [
      {
        reqData: {
          method: "pull",
          payload: { entityName: "legacy", id: "l1", versionId: "v-l1-1" },
        },
      },
    ],
  },
  {
    name: "push (unknown versionId: BadRequest, notApplied)",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d1",
            versionId: "v-unknown",
            operations: [{ $set: { title: "pushed" } }],
          },
        },
      },
    ],
  },
  {
    name: "push with operationIds, then the same push again (deduplicated: hasEntity 1)",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d2",
            versionId: "v-d2-1",
            operations: [{ $set: { title: "a" } }, { $set: { body: "b" } }],
            operationIds: ["op-1", "op-2"],
          },
        },
      },
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d2",
            versionId: "v-d2-1",
            operations: [
              { $set: { title: "a" } },
              { $set: { body: "b" } },
              { $set: { title: "c" } },
            ],
            operationIds: ["op-1", "op-2", "op-3"],
          },
        },
      },
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d2",
            versionId: "v-d2-1",
            operations: [{ $set: { title: "a" } }],
            operationIds: ["op-1"],
          },
        },
      },
    ],
  },
  {
    name: "push with operationIds (not a prefix: BadRequest, unknown)",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d1",
            versionId: "v-d1-2",
            operations: [{ $set: { title: "a" } }],
            operationIds: ["op-1"],
          },
        },
      },
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d1",
            versionId: "v-d1-2",
            operations: [{ $set: { title: "b" } }, { $set: { title: "a" } }],
            operationIds: ["op-2", "op-1"],
          },
        },
      },
    ],
  },
  {
    name: "push with operationIds (invalid: BadRequest, notApplied)",
    steps: [
      {
        // Raw: PhenylHttpClient validates the request before sending it.
        raw: {
          method: "PUT",
          url: "/api/diary/push",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            entityName: "diary",
            id: "d1",
            versionId: "v-d1-2",
            operations: [{ $set: { title: "a" } }],
            operationIds: ["op-1", "op-2"],
          }),
        },
      },
    ],
  },
  {
    name: "push (custom validatePushCommand: hasEntity 1)",
    options: { validatePushCommand: () => undefined },
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "d2",
            versionId: null,
            operations: [{ $set: { title: "pushed" } }],
          },
        },
      },
    ],
  },
  {
    name: "push (missing id: NotFound, notApplied)",
    steps: [
      {
        reqData: {
          method: "push",
          payload: {
            entityName: "diary",
            id: "nope",
            versionId: "v-d1-1",
            operations: [{ $set: { title: "pushed" } }],
          },
        },
      },
    ],
  },
  // ---- delete
  {
    name: "delete (single)",
    steps: [
      {
        reqData: {
          method: "delete",
          payload: { entityName: "diary", id: "d1" },
        },
      },
    ],
  },
  {
    name: "delete (multi)",
    steps: [
      {
        reqData: {
          method: "delete",
          payload: { entityName: "diary", where: { title: "second" } },
        },
      },
    ],
  },
  // ---- custom query / command
  {
    name: "runCustomQuery",
    steps: [
      {
        reqData: {
          method: "runCustomQuery",
          payload: { name: "getVersion", params: { name: "foo" } },
        },
      },
    ],
  },
  {
    name: "runCustomCommand",
    steps: [
      {
        reqData: {
          method: "runCustomCommand",
          payload: { name: "echo", params: { a: 1, b: [true, null] } },
          sessionId: SESSION,
        },
      },
    ],
  },
  // ---- auth
  {
    name: "login",
    steps: [
      {
        reqData: {
          method: "login",
          payload: {
            entityName: "member",
            credentials: { email: "alice@example.com", password: "pw" },
          },
        },
      },
    ],
  },
  {
    name: "logout",
    steps: [
      {
        reqData: {
          method: "logout",
          payload: { entityName: "member", sessionId: SESSION, userId: "m1" },
          sessionId: SESSION,
        },
      },
    ],
  },
  {
    name: "logout (unknown sessionId)",
    steps: [
      {
        reqData: {
          method: "logout",
          payload: {
            entityName: "member",
            sessionId: "sess-unknown",
            userId: "m1",
          },
        },
      },
    ],
  },
  // ---- errors
  {
    name: "BadRequest (validate throws)",
    steps: [
      {
        reqData: {
          method: "insertOne",
          payload: { entityName: "strict", value: { id: "t2" } },
        },
      },
    ],
  },
  {
    name: "Unauthorized (authorize returns false: no session)",
    steps: [
      {
        reqData: { method: "get", payload: { entityName: "secret", id: "s1" } },
      },
    ],
  },
  {
    name: "Unauthorized (unknown session)",
    steps: [
      {
        reqData: {
          method: "get",
          payload: { entityName: "secret", id: "s1" },
          sessionId: "sess-unknown",
        },
      },
    ],
  },
  {
    name: "Forbidden (thrown by a custom command)",
    steps: [
      {
        reqData: {
          method: "runCustomCommand",
          payload: { name: "forbidden", params: {} },
        },
      },
    ],
  },
  {
    name: "NotFound (unknown entity name)",
    steps: [
      {
        reqData: { method: "get", payload: { entityName: "unknown", id: "x" } },
      },
    ],
  },
  {
    name: "NotFound (unknown custom command)",
    steps: [
      {
        reqData: {
          method: "runCustomCommand",
          payload: { name: "unknownCommand", params: {} },
        },
      },
    ],
  },
  {
    name: "InternalServer (custom command throws a TypeError: unknown)",
    steps: [
      {
        reqData: {
          method: "runCustomCommand",
          payload: { name: "crash", params: {} },
        },
      },
    ],
  },
  {
    name: "InternalServer (wrapExecution throws after the write: unknown)",
    steps: [
      {
        reqData: {
          method: "updateById",
          payload: {
            entityName: "wrapped",
            id: "w1",
            operation: { $inc: { n: 1 } },
          },
        },
      },
    ],
  },
  // ---- raw requests
  {
    name: "sessionId in the query string wins over the authorization header",
    steps: [
      {
        raw: {
          method: "GET",
          url: "/api/secret/s1?sessionId=sess-1",
          headers: { authorization: "sess-unknown" },
        },
      },
    ],
  },
  {
    name: "path too deep (decode error: no writeResult)",
    steps: [
      { raw: { method: "GET", url: "/api/diary/d1/extra", headers: {} } },
    ],
  },
  {
    name: "logout (null sessionId: BadRequest)",
    steps: [
      {
        raw: {
          method: "POST",
          url: "/api/member/logout",
          headers: { "Content-Type": "application/json" },
          body: '{"entityName":"member","sessionId":null,"userId":"m1"}',
        },
      },
    ],
  },
  {
    name: "malformed JSON body (decode error: InternalServer)",
    steps: [
      {
        raw: {
          method: "POST",
          url: "/api/diary/insertOne",
          headers: { "Content-Type": "application/json" },
          body: '{"entityName":',
        },
      },
    ],
  },
  // ---- query string params with a non-string value: 400 on every front.
  // (A bracketed key, `?d[x]=1`, is an object for express only; see
  // "bracketed query keys" in wire-protocol.golden.test.ts.)
  {
    name: "repeated sessionId in the query string (BadRequest)",
    steps: [
      {
        raw: {
          method: "GET",
          url: "/api/secret/s1?sessionId=sess-1&sessionId=sess-1",
          headers: {},
        },
      },
    ],
  },
  {
    name: "repeated d in the query string (BadRequest)",
    steps: [
      {
        raw: {
          method: "GET",
          url: `/api/diary/find?d=${encodeURIComponent(
            JSON.stringify({ entityName: "diary", where: {} })
          )}&d=${encodeURIComponent(
            JSON.stringify({ entityName: "diary", where: { id: "d2" } })
          )}`,
          headers: {},
        },
      },
    ],
  },
  {
    name: "repeated d in the query string of a DELETE (BadRequest, not deleted)",
    steps: [
      {
        raw: {
          method: "DELETE",
          url: `/api/diary/delete?d=${encodeURIComponent(
            JSON.stringify({ entityName: "diary", where: { title: "first" } })
          )}&d=${encodeURIComponent(
            JSON.stringify({ entityName: "diary", where: { title: "second" } })
          )}`,
          headers: { "Content-Type": "application/json" },
        },
      },
      {
        reqData: {
          method: "getByIds",
          payload: { entityName: "diary", ids: ["d1", "d2"] },
        },
      },
    ],
  },
  {
    name: "repeated unknown key in the query string (BadRequest)",
    steps: [
      { raw: { method: "GET", url: "/api/diary/d1?x=1&x=2", headers: {} } },
    ],
  },
];
