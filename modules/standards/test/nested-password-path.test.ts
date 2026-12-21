import { describe, it, expect } from "vitest";
import PhenylRestApi from "@phenylene/rest-api";
import { createEntityClient } from "@phenylene/memory-db";
import { GeneralRequestData } from "@phenylene/interfaces";
import { StandardUserDefinition } from "../src";

/**
 * `passwordPropName` is a DocumentPath. These tests go through
 * PhenylRestApi and the memory DB and check the stored entity: the
 * encrypted password must replace the value at the path the plaintext was
 * read from, and no flat key named after the path may be created.
 */
const encrypt = (p: string) => `enc(${p})`;

class User extends StandardUserDefinition {
  authorize() {
    return Promise.resolve(true);
  }
}

function setUp() {
  const entityClient = createEntityClient();
  const params = { entityClient, encrypt, accountPropName: "email" };
  const restApi = new PhenylRestApi(
    {
      customQueries: {},
      customCommands: {},
      users: {
        // A nested path.
        nested: new User({ ...params, passwordPropName: "auth.password" }),
        // A property whose name contains a dot (escaped in the path).
        dotted: new User({ ...params, passwordPropName: "auth\\.password" }),
        // The default, top-level "password".
        plain: new User(params),
      },
      nonUsers: {},
    },
    { entityClient }
  );
  const handle = async (reqData: GeneralRequestData): Promise<any> => {
    const res: any = await restApi.handleRequestData(reqData as any);
    if (res.type === "error") throw new Error(res.payload.message);
    return res.payload;
  };
  const stored = async (entityName: string, id: string) =>
    (await entityClient.get({ entityName, id })).entity as any;
  return { handle, stored };
}

describe('a nested passwordPropName ("auth.password")', () => {
  it("insertOne stores the encrypted value at the path, without a flat key", async () => {
    const { handle, stored } = setUp();
    const { entity } = await handle({
      method: "insertAndGet",
      payload: {
        entityName: "nested",
        value: { email: "a@example.com", auth: { password: "pw", mfa: true } },
      },
    });
    expect(await stored("nested", entity.id)).toEqual({
      id: entity.id,
      email: "a@example.com",
      auth: { password: "enc(pw)", mfa: true },
    });
    // The response has neither the plaintext nor the hash.
    expect(entity).toEqual({
      id: entity.id,
      email: "a@example.com",
      auth: { mfa: true },
    });
  });

  it("insertMulti encrypts every value at the path", async () => {
    const { handle, stored } = setUp();
    const { entities: values } = await handle({
      method: "insertAndGetMulti",
      payload: {
        entityName: "nested",
        values: [
          { email: "a@example.com", auth: { password: "pw1" } },
          { email: "b@example.com", auth: { password: "pw2" } },
        ],
      },
    });
    expect(values.map((v: any) => v.auth)).toEqual([{}, {}]);
    expect(Object.keys(values[0])).not.toContain("auth.password");
    expect(await stored("nested", values[0].id)).toEqual({
      id: values[0].id,
      email: "a@example.com",
      auth: { password: "enc(pw1)" },
    });
    expect((await stored("nested", values[1].id)).auth).toEqual({
      password: "enc(pw2)",
    });
  });

  describe("update operations", () => {
    async function insertThenUpdate(operation: object) {
      const { handle, stored } = setUp();
      const { entity } = await handle({
        method: "insertAndGet",
        payload: {
          entityName: "nested",
          value: { email: "a@example.com", auth: { password: "old" } },
        },
      });
      const res = await handle({
        method: "updateAndGet",
        payload: { entityName: "nested", id: entity.id, operation },
      });
      return { res, entity: await stored("nested", entity.id) };
    }

    it('$set: {"auth.password": ...} (the path as the key)', async () => {
      const { res, entity } = await insertThenUpdate({
        $set: { "auth.password": "new" },
      });
      expect(entity.auth).toEqual({ password: "enc(new)" });
      expect(res.entity.auth).toEqual({});
    });

    it("$set: {auth: {password: ...}} (a parent object)", async () => {
      const { entity } = await insertThenUpdate({
        $set: { auth: { password: "new", mfa: false } },
      });
      expect(entity).toEqual({
        id: entity.id,
        email: "a@example.com",
        auth: { password: "enc(new)", mfa: false },
      });
    });

    it("$append: {auth: {password: ...}}", async () => {
      const { entity } = await insertThenUpdate({
        $append: { auth: { password: "new" } },
      });
      expect(entity.auth).toEqual({ password: "enc(new)" });
    });

    it("an operation without operators (a $set operand)", async () => {
      const { entity } = await insertThenUpdate({ "auth.password": "new" });
      expect(entity.auth).toEqual({ password: "enc(new)" });
    });

    it("an operation without operators, with a parent object", async () => {
      const { entity } = await insertThenUpdate({ auth: { password: "new" } });
      expect(entity.auth).toEqual({ password: "enc(new)" });
    });

    it("updateMulti", async () => {
      const { handle, stored } = setUp();
      const { entity } = await handle({
        method: "insertAndGet",
        payload: {
          entityName: "nested",
          value: { email: "a@example.com", auth: { password: "old" } },
        },
      });
      await handle({
        method: "updateMulti",
        payload: {
          entityName: "nested",
          where: { email: "a@example.com" },
          operation: { $set: { "auth.password": "new" } },
        },
      });
      expect((await stored("nested", entity.id)).auth).toEqual({
        password: "enc(new)",
      });
    });
  });

  it("login compares the password at the path", async () => {
    const { handle } = setUp();
    const { entity } = await handle({
      method: "insertAndGet",
      payload: {
        entityName: "nested",
        value: { email: "a@example.com", auth: { password: "pw", mfa: true } },
      },
    });
    const { user } = await handle({
      method: "login",
      payload: {
        entityName: "nested",
        // The credentials are keyed by passwordPropName itself.
        credentials: { email: "a@example.com", "auth.password": "pw" },
      },
    });
    expect(user).toEqual({
      id: entity.id,
      email: "a@example.com",
      auth: { mfa: true },
    });
    await expect(
      handle({
        method: "login",
        payload: {
          entityName: "nested",
          credentials: { email: "a@example.com", "auth.password": "wrong" },
        },
      })
    ).rejects.toThrow();
  });
});

describe('a passwordPropName with an escaped dot ("auth\\\\.password")', () => {
  it("encrypts the property whose name contains the dot, and logs in", async () => {
    const { handle, stored } = setUp();
    const { entity } = await handle({
      method: "insertAndGet",
      payload: {
        entityName: "dotted",
        value: { email: "a@example.com", "auth.password": "pw" },
      },
    });
    expect(await stored("dotted", entity.id)).toEqual({
      id: entity.id,
      email: "a@example.com",
      "auth.password": "enc(pw)",
    });
    expect(entity).toEqual({ id: entity.id, email: "a@example.com" });

    await handle({
      method: "updateById",
      payload: {
        entityName: "dotted",
        id: entity.id,
        operation: { $set: { "auth\\.password": "new" } },
      },
    });
    expect((await stored("dotted", entity.id))["auth.password"]).toBe(
      "enc(new)"
    );

    const { user } = await handle({
      method: "login",
      payload: {
        entityName: "dotted",
        credentials: { email: "a@example.com", "auth\\.password": "new" },
      },
    });
    expect(user).toEqual({ id: entity.id, email: "a@example.com" });
  });
});

describe('the default passwordPropName ("password")', () => {
  it("an operation without operators is encrypted", async () => {
    const { handle, stored } = setUp();
    const { entity } = await handle({
      method: "insertAndGet",
      payload: {
        entityName: "plain",
        value: { email: "a@example.com", password: "old" },
      },
    });
    // Not an UpdateOperation type, but sp2 applies it as a $set operand.
    const operation: object = { password: "new" };
    await handle({
      method: "updateById",
      payload: { entityName: "plain", id: entity.id, operation },
    });
    expect((await stored("plain", entity.id)).password).toBe("enc(new)");
  });
});
