import { describe, expect, it } from "vitest";
import type { GeneralRequestData } from "@phenylene/interfaces";
import { switchByRequestMethod } from "../src/switch-by-request-method";

describe("switchByRequestMethod", () => {
  it("passes the payload of a known method to its handler", async () => {
    const reqData: GeneralRequestData = {
      method: "get",
      payload: { entityName: "user", id: "foo" },
    };
    const result = await switchByRequestMethod(reqData, {
      async get(query) {
        return query;
      },
      async handleDefault() {
        throw new Error("handleDefault should not be called");
      },
    });
    expect(result).toEqual({ entityName: "user", id: "foo" });
  });

  it("passes the whole request data to notMatch, as RequestDataHandlers declares", async () => {
    // A method the switch does not know (e.g. sent by a newer client).
    const reqData = {
      method: "unknownMethod",
      payload: { foo: 1 },
    } as unknown as GeneralRequestData;
    const result = await switchByRequestMethod(reqData, {
      async notMatch(received) {
        return received;
      },
      async handleDefault() {
        throw new Error("handleDefault should not be called");
      },
    });
    expect(result).toBe(reqData);
  });

  it("passes the whole request data to handleDefault for an unknown method", async () => {
    const reqData = {
      method: "unknownMethod",
      payload: { foo: 1 },
    } as unknown as GeneralRequestData;
    const result = await switchByRequestMethod(reqData, {
      async handleDefault(received) {
        return received;
      },
    });
    expect(result).toBe(reqData);
  });
});
