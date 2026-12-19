import { describe, it } from "vitest";
import assert from "assert";
import decodeRequest from "../src/decode-request";

/**
 * DecodeRequest allows wider expressions than encodeRequest returns.
 * This test checks "wider" parts.
 */
describe("Parsing path", () => {
  it('detects first "/api/" and parse URLs', () => {
    const reqData = decodeRequest({
      headers: {},
      path: "/api/api/api",
      method: "GET",
    });
    assert.deepStrictEqual(reqData, {
      method: "get",
      payload: {
        id: "api",
        entityName: "api",
      },
    });
  });
  it("path whose depth is greater than three are not allowed", () => {
    assert.throws(
      () =>
        decodeRequest({
          headers: {},
          path: "/api/api/api/api",
          method: "GET",
        }),
      /greater than 3/
    );
  });
});
describe("sessionId", () => {
  it("uses value in querystring prior to headers", () => {
    const reqData = decodeRequest({
      headers: {
        authorization: "sessionId-in-headers",
      },
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user/xxxx",
      method: "GET",
    });
    assert(reqData.sessionId === "sessionId-in-querystring");
  });

  it("is null in querystring", () => {
    const reqData = decodeRequest({
      headers: {},
      path: "/api/user/xxxx",
      method: "GET",
    });
    assert(reqData.sessionId == null);
  });
});
describe("GET request", () => {
  it('when no methodName is given and payload.where exists, regarded as "find"', () => {
    const reqData = decodeRequest({
      headers: {},
      qsParams: {
        d: JSON.stringify({
          where: {
            firstName: "John",
          },
        }),
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user",
      method: "GET",
    });
    assert(reqData.method === "find");
    assert(reqData.payload.entityName === "user");
  });
  it('when no methodName is given and payload.where does not exist, regarded as "runCustomQuery"', () => {
    const reqData = decodeRequest({
      headers: {},
      path: "/api/user",
      method: "GET",
    });
    assert(reqData.method === "runCustomQuery");
    assert(reqData.payload.name === "user");
  });
});

describe("POST request", () => {
  it('when no methodName is given and payload.value exists, regarded as "isnertOne"', () => {
    const reqData = decodeRequest({
      headers: {},
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      body: JSON.stringify({
        value: {
          firstName: "John",
        },
      }),
      path: "/api/user",
      method: "POST",
    });
    assert(reqData.method === "insertOne");
    assert(reqData.payload.entityName === "user");
  });
  it('when no methodName is given and payload.values exists, regarded as "isnertMulti"', () => {
    const reqData = decodeRequest({
      headers: {},
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      body: JSON.stringify({
        values: [
          {
            firstName: "John",
          },
        ],
      }),
      path: "/api/user",
      method: "POST",
    });
    assert(reqData.method === "insertMulti");
    assert(reqData.payload.entityName === "user");
  });
  it('when no methodName is given and payload.value or payload.values does not exist, regarded as "runCustomCommand"', () => {
    const reqData = decodeRequest({
      headers: {},
      body: JSON.stringify({
        params: {
          firstName: "John",
        },
      }),
      path: "/api/user",
      method: "POST",
    });
    assert(reqData.method === "runCustomCommand");
    assert(reqData.payload.name === "user");
  });
  it("when body is given. and it parse into payload", () => {
    const reqData = decodeRequest({
      headers: {},
      body: JSON.stringify({
        params: {
          firstName: "John",
        },
      }),
      path: "/api/user",
      method: "POST",
    });
    assert(reqData.method === "runCustomCommand");
    assert(reqData.payload.params.firstName === "John");
  });
  it("when parsedBody is given instead of body. and it set into payload", () => {
    const reqData = decodeRequest({
      headers: {},
      parsedBody: {
        params: {
          firstName: "John",
        },
      },
      path: "/api/user",
      method: "POST",
    });
    assert(reqData.method === "runCustomCommand");
    assert(reqData.payload.params.firstName === "John");
  });
});

describe("PUT request", () => {
  it('when no methodName is given and payload.operation exists, regarded as "updateById"', () => {
    const reqData = decodeRequest({
      headers: {},
      body: JSON.stringify({
        id: "john",
        operation: {
          $set: {
            firstName: "John",
          },
        },
      }),
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user",
      method: "PUT",
    });
    assert(reqData.method === "updateById");
    assert(reqData.payload.entityName === "user");
  });
  it("when body is given and it parse into payload", () => {
    const reqData = decodeRequest({
      headers: {},
      body: JSON.stringify({
        id: "john",
        operation: {
          $set: {
            firstName: "John",
          },
        },
      }),
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user",
      method: "PUT",
    });

    assert(reqData.method === "updateById");
    assert(reqData.payload.id === "john");
  });

  it("when body is given and it parse into payload", () => {
    const reqData = decodeRequest({
      headers: {},
      parsedBody: {
        id: "john",
        operation: {
          $set: {
            firstName: "John",
          },
        },
      },
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user",
      method: "PUT",
    });
    assert(reqData.method === "updateById");
    assert(reqData.payload.id === "john");
  });

  it("when methodName is none of updateById, updateMulti, updateAndGet, updateAndFetch or push, regarded as IdUpdateCommand", () => {
    const reqData = decodeRequest({
      headers: {},
      body: JSON.stringify({
        operation: {
          $set: {
            firstName: "John",
          },
        },
      }),
      qsParams: {
        sessionId: "sessionId-in-querystring",
      },
      path: "/api/user/john",
      method: "PUT",
    });
    assert(reqData.method === "updateById");
    assert(reqData.payload.id === "john");
  });

  it("when methodName is none of updateById, updateMulti, updateAndGet, updateAndFetch or push and no operation is given in body, Error is thrown", () => {
    assert.throws(
      () =>
        decodeRequest({
          headers: {},
          body: JSON.stringify({
            params: {
              firstName: "John",
            },
          }),
          qsParams: {
            sessionId: "sessionId-in-querystring",
          },
          path: "/api/user/john",
          method: "PUT",
        }),
      /Could not decode the given PUT request/
    );
  });
});
describe("query string params", () => {
  // EncodedHttpRequest says string values only, but HTTP frameworks parse
  // repeated keys into arrays and qs's bracketed keys into objects. They are
  // passed here unchecked by the adapters (express), so the type is cast.
  const decodeWithQuery = (qsParams: unknown) =>
    decodeRequest({
      headers: {},
      qsParams: qsParams as { [name: string]: string },
      path: "/api/diary/find",
      method: "GET",
    });
  const isBadRequest = (key: string) => (err: unknown) => {
    const e = err as { at: string; type: string; message: string };
    assert.strictEqual(e.at, "server");
    assert.strictEqual(e.type, "BadRequest");
    assert.match(e.message, new RegExp(`"${key}"`));
    return true;
  };

  it("rejects a repeated key (an array value) with BadRequest", () => {
    assert.throws(
      () =>
        decodeWithQuery({
          d: JSON.stringify({ where: {} }),
          sessionId: ["a", "b"],
        }),
      isBadRequest("sessionId")
    );
    assert.throws(
      () => decodeWithQuery({ d: [JSON.stringify({ where: {} }), "{}"] }),
      isBadRequest("d")
    );
  });

  it("rejects a nested key (an object value) with BadRequest", () => {
    assert.throws(
      () => decodeWithQuery({ d: { where: "1" } }),
      isBadRequest("d")
    );
  });

  it("rejects a non-string value of a key Phenyl does not read", () => {
    assert.throws(
      () => decodeWithQuery({ d: JSON.stringify({ where: {} }), x: ["1"] }),
      isBadRequest("x")
    );
  });

  it("rejects query string params that are not an object", () => {
    assert.throws(() => decodeWithQuery("d=1"), /not a key-value object/);
  });

  it("accepts string values, empty ones included", () => {
    const reqData = decodeWithQuery({
      d: JSON.stringify({ where: {} }),
      x: "",
    });
    assert.strictEqual(reqData.method, "find");
  });

  it("accepts an object without prototype (Node's querystring)", () => {
    const qsParams = Object.assign(Object.create(null), {
      d: JSON.stringify({ where: {} }),
    });
    assert.strictEqual(decodeWithQuery(qsParams).method, "find");
  });
});
