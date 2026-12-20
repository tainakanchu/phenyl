import { describe, it } from "vitest";
import assert from "assert";
import { removePasswordFromResponseEntity } from "../src/remove-password-from-response-data";

describe("removePasswordFromResponseEntity", () => {
  it("should be removed passwordPropName", () => {
    const entity = {
      password: "hogehoge",
      name: "Foo Bar",
      id: "foobar",
    };

    const result = removePasswordFromResponseEntity(entity, "password");
    assert.deepStrictEqual(result, { name: "Foo Bar", id: "foobar" });
  });

  it("should be no change when entity doesn't have passwordPropName", () => {
    const entity = {
      name: "Foo Bar",
      id: "foobar",
    };

    const result = removePasswordFromResponseEntity(entity, "password");
    assert.deepStrictEqual(result, { name: "Foo Bar", id: "foobar" });
  });

  it("removes a nested passwordPropName at its path only", () => {
    const entity = {
      id: "foobar",
      auth: { password: "hash", mfa: true },
      "auth.password": "not at the path",
    };

    const result = removePasswordFromResponseEntity(entity, "auth.password");
    assert.deepStrictEqual(result, {
      id: "foobar",
      auth: { mfa: true },
      "auth.password": "not at the path",
    });
  });

  it("removes a property whose name contains an escaped dot", () => {
    const entity = { id: "foobar", "auth.password": "hash", auth: { a: 1 } };

    const result = removePasswordFromResponseEntity(entity, "auth\\.password");
    assert.deepStrictEqual(result, { id: "foobar", auth: { a: 1 } });
  });
});
