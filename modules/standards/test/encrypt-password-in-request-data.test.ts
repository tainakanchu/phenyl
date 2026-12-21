import { describe, it } from "vitest";
import powerCrypt from "power-crypt";
import assert from "assert";
import {
  GeneralRequestData,
  GeneralUserEntityRequestData,
} from "@phenylene/interfaces";
import { encryptPasswordInRequestData } from "../src/encrypt-password-in-request-data";

describe("encryptPasswordInRequestData", () => {
  it("does nothing if request isnt update", () => {
    const requestData: GeneralRequestData = {
      method: "get",
      payload: {
        entityName: "user",
        id: "user1",
      },
    };

    const encryptedRequestData = encryptPasswordInRequestData(
      requestData,
      "password",
      powerCrypt
    );
    assert.deepStrictEqual(encryptedRequestData, requestData);
  });

  it("encrypts password if password is in request data with insertOne method", () => {
    const requestData: GeneralRequestData = {
      method: "insertOne",
      payload: {
        entityName: "user",
        value: { password: "test1234" },
      },
    };

    const encryptedRequestData = encryptPasswordInRequestData(
      requestData,
      "password",
      powerCrypt
    );

    const expectedRequestData = {
      method: "insertOne",
      payload: {
        entityName: "user",
        value: { password: "OWoroorUQ5aGLRL62r7LazdwCuPPcf08eGdU+XKQZy0=" },
      },
    };

    assert.deepStrictEqual(encryptedRequestData, expectedRequestData);
  });

  it("encrypts password if password is in request data with insertMulti method", () => {
    const requestData: GeneralRequestData = {
      method: "insertMulti",
      payload: {
        entityName: "user",
        values: [{ password: "test1234" }, { name: "user1" }],
      },
    };

    const encryptedRequestData = encryptPasswordInRequestData(
      requestData,
      "password",
      powerCrypt
    );

    const expectedRequestData = {
      method: "insertMulti",
      payload: {
        entityName: "user",
        values: [
          { password: "OWoroorUQ5aGLRL62r7LazdwCuPPcf08eGdU+XKQZy0=" },
          { name: "user1" },
        ],
      },
    };

    assert.deepStrictEqual(encryptedRequestData, expectedRequestData);
  });

  it("encrypts password if password is in request data with update method", () => {
    const requestData: GeneralRequestData = {
      method: "updateById",
      payload: {
        id: "foo",
        entityName: "user",
        operation: {
          $set: { password: "test1234" },
          $inc: { friends: 3 },
        },
      },
    };

    const encryptedRequestData = encryptPasswordInRequestData(
      requestData,
      "password",
      powerCrypt
    );

    const expectedRequestData = {
      method: "updateById",
      payload: {
        id: "foo",
        entityName: "user",
        operation: {
          $set: { password: "OWoroorUQ5aGLRL62r7LazdwCuPPcf08eGdU+XKQZy0=" },
          $inc: { friends: 3 },
        },
      },
    };

    assert.deepStrictEqual(encryptedRequestData, expectedRequestData);
  });

  describe("a nested passwordPropName", () => {
    const enc = (p: string) => `enc(${p})`;
    const insert = (value: object): GeneralUserEntityRequestData => ({
      method: "insertOne",
      payload: { entityName: "user", value },
    });
    const updateOf = (operation: object): GeneralUserEntityRequestData => ({
      method: "updateById",
      payload: { entityName: "user", id: "u1", operation },
    });

    it("replaces the value at the path and adds no flat key", () => {
      const result = encryptPasswordInRequestData(
        insert({ email: "a@x", a: { b: "plain" } }),
        "a.b",
        enc
      );
      assert.deepStrictEqual(
        result,
        insert({ email: "a@x", a: { b: "enc(plain)" } })
      );
    });

    it("keeps arrays on the path", () => {
      const result = encryptPasswordInRequestData(
        insert({ a: [{ b: "plain" }, { b: "other" }] }),
        "a[0].b",
        enc
      );
      assert.deepStrictEqual(
        result,
        insert({ a: [{ b: "enc(plain)" }, { b: "other" }] })
      );
    });

    it("encrypts a property whose name contains an escaped dot", () => {
      const result = encryptPasswordInRequestData(
        insert({ "a.b": "plain", a: { b: "not the password" } }),
        "a\\.b",
        enc
      );
      assert.deepStrictEqual(
        result,
        insert({ "a.b": "enc(plain)", a: { b: "not the password" } })
      );
    });

    it("encrypts under the path itself and under a parent, in $set and $append", () => {
      const result = encryptPasswordInRequestData(
        updateOf({
          $set: { a: { b: "p1", c: 1 } },
          $append: { a: { b: "p2" } },
          $inc: { n: 1 },
        }),
        "a.b",
        enc
      );
      assert.deepStrictEqual(
        result,
        updateOf({
          $set: { a: { b: "enc(p1)", c: 1 } },
          $append: { a: { b: "enc(p2)" } },
          $inc: { n: 1 },
        })
      );
    });

    it("matches a.0.b and a[0].b", () => {
      const result = encryptPasswordInRequestData(
        updateOf({ $set: { "a.0.b": "p1", "a[0]": { b: "p2" } } }),
        "a[0].b",
        enc
      );
      assert.deepStrictEqual(
        result,
        updateOf({ $set: { "a.0.b": "enc(p1)", "a[0]": { b: "enc(p2)" } } })
      );
    });

    it("encrypts an operation without operators (a $set operand)", () => {
      const result = encryptPasswordInRequestData(
        updateOf({ a: { b: "p1" }, "a.b": "p2", c: { a: { b: "x" } } }),
        "a.b",
        enc
      );
      assert.deepStrictEqual(
        result,
        updateOf({
          a: { b: "enc(p1)" },
          "a.b": "enc(p2)",
          c: { a: { b: "x" } },
        })
      );
    });

    it("encrypts in every update method and in insertMulti", () => {
      for (const method of [
        "updateById",
        "updateMulti",
        "updateAndGet",
        "updateAndFetch",
      ] as const) {
        const reqData = {
          method,
          payload: {
            entityName: "user",
            id: "u1",
            where: {},
            operation: { $set: { "a.b": "plain" } },
          },
        } as GeneralUserEntityRequestData;
        const result: any = encryptPasswordInRequestData(reqData, "a.b", enc);
        assert.deepStrictEqual(result.payload.operation, {
          $set: { "a.b": "enc(plain)" },
        });
      }
      const result: any = encryptPasswordInRequestData(
        {
          method: "insertMulti",
          payload: {
            entityName: "user",
            values: [{ a: { b: "p1" } }, { a: {} }],
          },
        },
        "a.b",
        enc
      );
      assert.deepStrictEqual(result.payload.values, [
        { a: { b: "enc(p1)" } },
        { a: {} },
      ]);
    });

    it("does not touch paths beside the password", () => {
      const reqData = updateOf({
        $set: { "a.bc": "y", ab: "z", "b.a": "x" },
        $unset: { a: "" },
      });
      assert.deepStrictEqual(
        encryptPasswordInRequestData(reqData, "a.b", enc),
        reqData
      );
    });

    it("walks own properties of objects only (no string, no prototype)", () => {
      const inherited = Object.create({ b: "inherited" });
      for (const [value, path] of [
        [{ a: "xyz" }, "a.0"],
        [{ a: inherited }, "a.b"],
      ] as const) {
        const reqData = insert(value);
        const result: any = encryptPasswordInRequestData(reqData, path, enc);
        assert.strictEqual(
          result.payload.value,
          (reqData as any).payload.value
        );
      }
    });

    it("rejects keys that memory-db and MongoDB read differently", () => {
      for (const [operation, path] of [
        [{ $set: { ".password": "p" } }, "password"],
        [{ $set: { ".auth.password": "p" } }, "auth.password"],
        [{ $set: { "auth..password": "p" } }, "auth.password"],
        [{ $append: { a: { "b.c": "p" } } }, "a.b.c"],
        [{ $set: { "a.$[].b": "p" } }, "a[0].b"],
        [{ $set: { "a.00": { b: "p" } } }, "a[0].b"],
        [{ $set: { "a.00.b": "p" } }, "a[0].b"],
        [{ $currentDate: { "a.00.b": true } }, "a[0].b"],
        [{ $unset: { "password.": "" } }, "password"],
        [{ $unset: { "password[0]": "" } }, "password"],
        [{ $unset: { "a.0.b.": "" } }, "a[0].b"],
      ] as const) {
        assert.throws(
          () => encryptPasswordInRequestData(updateOf(operation), path, enc),
          (e: any) => e.type === "BadRequest",
          JSON.stringify(operation)
        );
      }
    });

    it("rejects other operators on the password path, and never encrypts names", () => {
      for (const operation of [
        { $rename: { password: "x" } },
        { $rename: { x: "password" } },
        { $inc: { password: 1 } },
        { $currentDate: { password: true } },
        { $push: { password: "p" } },
      ]) {
        assert.throws(
          () =>
            encryptPasswordInRequestData(updateOf(operation), "password", enc),
          (e: any) => e.type === "BadRequest",
          JSON.stringify(operation)
        );
      }
    });
  });
});
