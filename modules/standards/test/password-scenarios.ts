/**
 * Scenarios of StandardUserDefinition run through PhenylRestApi on a DB:
 * memory-db (`password-scenarios-memory.test.ts`) and mongodb
 * (`modules/mongodb/test/standards-password.test.ts`, which imports this
 * file). They check the stored entity (with its versions), not only the
 * rewritten request.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import PhenylRestApi from "@phenylene/rest-api";
import { GeneralEntityClient } from "@phenylene/interfaces";
import { writeResultOf } from "@phenylene/utils";
import { StandardUserDefinition } from "../src";

export type ScenarioDb = {
  entityClient: GeneralEntityClient & { getDbClient(): unknown };
  /** How this DB splits a DocumentPath into the names it reads. */
  readPath: (docPath: string) => string[];
  close?: () => Promise<void> | void;
};

/** The DbClient of an entity client: reads the stored entity with its meta. */
type RawReader = {
  get(query: { entityName: string; id: string }): Promise<any>;
};

const encrypt = (p: string) => `enc(${p})`;

class User extends StandardUserDefinition {
  authorize() {
    return Promise.resolve(true);
  }
}

/** The users (entity names) and their password paths. */
const USERS = {
  plain: "password",
  nested: "auth.password",
  listed: "accounts[0].password",
} as const;
type UserName = keyof typeof USERS;

const INITIAL: Record<UserName, object> = {
  plain: { email: "a@example.com", password: "INIT" },
  nested: { email: "a@example.com", auth: { password: "INIT", mfa: true } },
  listed: { email: "a@example.com", accounts: [{ password: "INIT" }] },
};

function readAt(value: unknown, path: string[]): unknown {
  let current = value;
  for (const name of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[name];
  }
  return current;
}

/** Key variants of a path (`segments`) and the value they set. */
function keyVariants(segments: string[]): Array<[string, unknown]> {
  const variants: Array<[string, unknown]> = [];
  const nest = (rest: string[], leaf: unknown): unknown =>
    rest.reduceRight((v, name) => ({ [name]: v }), leaf);
  for (let k = 1; k <= segments.length; k++) {
    const head = segments.slice(0, k);
    const rest = segments.slice(k);
    const joined = head.join(".");
    const bracketed = head
      .map((s, i) => (/^\d+$/.test(s) && i > 0 ? `[${s}]` : `.${s}`))
      .join("")
      .replace(/^\./, "");
    const keys = new Set([
      joined,
      bracketed,
      `.${joined}`,
      `${joined}.`,
      head.join(".."),
      head.join("\\."),
      `..${joined}`,
      head.map((s) => (/^\d+$/.test(s) ? "$[]" : s)).join("."),
      head.map((s) => (/^\d+$/.test(s) ? "$" : s)).join("."),
      // MongoDB reads "00" on an array as index 0.
      head.map((s) => (/^\d+$/.test(s) ? `00${s}` : s)).join("."),
      `${joined}[0]`,
    ]);
    const values: unknown[] = [nest(rest, "PLAIN")];
    if (rest.length > 1) values.push({ [rest.join(".")]: "PLAIN" });
    for (const key of keys) {
      for (const value of values) variants.push([key, value]);
    }
  }
  return variants;
}

/** Operations that try to set the password at `segments` to "PLAIN". */
function operationVariants(segments: string[]): object[] {
  const operations: object[] = [];
  for (const [key, value] of keyVariants(segments)) {
    operations.push({ $set: { [key]: value } });
    operations.push({ $currentDate: { [key]: true } });
    operations.push({ $unset: { [key]: "" } });
    if (!key.startsWith("$")) operations.push({ [key]: value });
    if (typeof value === "object" && value !== null) {
      operations.push({ $append: { [key]: value } });
    }
  }
  // $append on a parent with the rest of the path as one (dotted) name.
  for (let k = 1; k < segments.length; k++) {
    const key = segments.slice(0, k).join(".");
    operations.push({
      $append: { [key]: { [segments.slice(k).join(".")]: "PLAIN" } },
    });
  }
  return operations;
}

export function describePasswordScenarios(
  dbName: string,
  setUp: () => Promise<ScenarioDb>
) {
  describe(`StandardUserDefinition on ${dbName}`, () => {
    let db: ScenarioDb;
    let handle: (reqData: object) => Promise<any>;

    beforeAll(async () => {
      db = await setUp();
      const users: Record<string, User> = {};
      for (const [name, passwordPropName] of Object.entries(USERS)) {
        users[name] = new User({
          entityClient: db.entityClient,
          encrypt,
          accountPropName: "email",
          passwordPropName,
        });
      }
      const restApi = new PhenylRestApi(
        { customQueries: {}, customCommands: {}, users, nonUsers: {} },
        { entityClient: db.entityClient }
      );
      handle = async (reqData) => {
        const res: any = await restApi.handleRequestData(reqData as any);
        if (res.type === "error") {
          const error = new Error(res.payload.message);
          Object.assign(error, {
            type: res.payload.type,
            writeResult: writeResultOf(res.payload),
          });
          throw error;
        }
        return res.payload;
      };
    });

    afterAll(async () => {
      await db.close?.();
    });

    const raw = (entityName: string, id: string) =>
      (db.entityClient.getDbClient() as RawReader).get({ entityName, id });

    async function insert(user: UserName) {
      const { entity, versionId } = await handle({
        method: "insertAndGet",
        payload: { entityName: user, value: INITIAL[user] },
      });
      return { id: entity.id as string, versionId: versionId as string };
    }

    describe("push", () => {
      it("encrypts the pushed operations before they are applied and recorded", async () => {
        const { id, versionId } = await insert("plain");
        const res = await handle({
          method: "push",
          payload: {
            entityName: "plain",
            id,
            versionId,
            operations: [{ $set: { password: "PLAIN" } }],
          },
        });
        const stored = await raw("plain", id);
        expect(stored.password).toBe("enc(PLAIN)");
        expect(JSON.stringify(stored)).not.toContain('"PLAIN');
        expect(JSON.stringify(res)).not.toContain("PLAIN");

        // Pulled operations carry neither the plaintext nor the hash.
        const pulled = await handle({
          method: "pull",
          payload: { entityName: "plain", id, versionId },
        });
        expect(pulled.operations).toEqual([{ $set: {} }]);
        expect(pulled.versionId).toBe(res.versionId);
      });

      it("encrypts nested passwords, and strips them from a stale push's operations", async () => {
        const { id, versionId } = await insert("nested");
        const first = await handle({
          method: "push",
          payload: {
            entityName: "nested",
            id,
            versionId,
            operations: [
              { $set: { "auth.password": "PLAIN", email: "b@example.com" } },
            ],
          },
        });
        // A client still on the first version pushes: it gets the operation
        // above (to apply before its own) without the password.
        const second = await handle({
          method: "push",
          payload: {
            entityName: "nested",
            id,
            versionId,
            operations: [
              { $set: { auth: { password: "PLAIN2", mfa: false } } },
            ],
          },
        });
        expect(second.prevVersionId).toBe(first.versionId);
        expect(second.operations).toEqual([
          { $set: { email: "b@example.com" } },
        ]);
        const stored = await raw("nested", id);
        expect(stored.auth).toEqual({ password: "enc(PLAIN2)", mfa: false });
        expect(stored.email).toBe("b@example.com");
        expect(JSON.stringify(stored)).not.toMatch(/"PLAIN/);

        const pulled = await handle({
          method: "pull",
          payload: { entityName: "nested", id, versionId },
        });
        expect(pulled.operations).toEqual([
          { $set: { email: "b@example.com" } },
          { $set: { auth: { mfa: false } } },
        ]);
      });

      it("deduplicates a resent push (operationIds): it is encrypted to the same operations", async () => {
        const { id, versionId } = await insert("plain");
        const command = {
          method: "push",
          payload: {
            entityName: "plain",
            id,
            versionId,
            operations: [{ $set: { password: "PLAIN" } }, { $set: { n: 1 } }],
            operationIds: ["op-1", "op-2"],
          },
        };
        const first = await handle(command);
        expect(first.appliedOperationIds).toEqual(["op-1", "op-2"]);
        const resent = await handle(command);
        expect(resent.appliedOperationIds).toEqual([]);
        expect(resent.duplicateOperationIds).toEqual(["op-1", "op-2"]);
        expect(resent.versionId).toBe(first.versionId);
        // The full entity (a skipped id), without the password.
        expect(resent.entity).toEqual({ id, email: "a@example.com", n: 1 });
        const stored = await raw("plain", id);
        expect(stored.password).toBe("enc(PLAIN)");
        expect(stored._PhenylMeta.versions).toHaveLength(3);
      });

      it("rejects a push with an operation that cannot be encrypted, and applies none of it", async () => {
        const { id, versionId } = await insert("plain");
        await expect(
          handle({
            method: "push",
            payload: {
              entityName: "plain",
              id,
              versionId,
              operations: [
                { $set: { n: 1 } },
                { $rename: { tmp: "password" } },
              ],
            },
          })
        ).rejects.toMatchObject({
          type: "BadRequest",
          writeResult: "notApplied",
        });
        const stored = await raw("plain", id);
        expect(stored.n).toBeUndefined();
        expect(stored._PhenylMeta.versions).toHaveLength(1);
      });
    });

    describe("operators other than $set", () => {
      it.each([
        ["$rename from the password", { $rename: { password: "x" } }],
        ["$rename to the password", { $rename: { x: "password" } }],
        ["$inc", { $inc: { password: 1 } }],
        ["$currentDate", { $currentDate: { password: true } }],
        ["$push", { $push: { password: "PLAIN" } }],
        ["$append of a string", { $append: { password: "PLAIN" } }],
        ["$set below the password", { $set: { "password.x": "PLAIN" } }],
      ])("rejects %s and leaves the entity as it was", async (_, operation) => {
        const { id } = await insert("plain");
        await handle({
          method: "updateById",
          payload: { entityName: "plain", id, operation: { $set: { x: "v" } } },
        });
        await expect(
          handle({
            method: "updateById",
            payload: { entityName: "plain", id, operation },
          })
        ).rejects.toMatchObject({ type: "BadRequest" });
        const stored = await raw("plain", id);
        expect(stored.password).toBe("enc(INIT)");
        expect(stored.x).toBe("v");
        expect(Object.keys(stored).sort()).toEqual(
          ["_PhenylMeta", "email", "id", "password", "x"].sort()
        );
      });

      it.each([
        ["$pop", { $pop: { accounts: -1 } }],
        ["$pull", { $pull: { accounts: { password: "enc(INIT)" } } }],
        ["$pullAll", { $pullAll: { accounts: [{ password: "enc(INIT)" }] } }],
      ])(
        "rejects %s on an array on the password path (it would shift another value to it)",
        async (_, operation) => {
          const { entity } = await handle({
            method: "insertAndGet",
            payload: {
              entityName: "listed",
              value: {
                email: "a@example.com",
                accounts: [{ password: "INIT" }, { password: "PLAIN" }],
              },
            },
          });
          await expect(
            handle({
              method: "updateById",
              payload: { entityName: "listed", id: entity.id, operation },
            })
          ).rejects.toMatchObject({ type: "BadRequest" });
          const stored = await raw("listed", entity.id);
          expect(stored.accounts[0]).toEqual({ password: "enc(INIT)" });
        }
      );

      it("allows $unset of the password and $rename of other fields", async () => {
        const { id } = await insert("nested");
        await handle({
          method: "updateById",
          payload: {
            entityName: "nested",
            id,
            operation: {
              $unset: { "auth.password": "" },
              $rename: { email: "mail" },
            },
          },
        });
        const stored = await raw("nested", id);
        expect(stored.auth).toEqual({ mfa: true });
        expect(stored.mail).toBe("a@example.com");
      });
    });

    it("logs in with a nested password", async () => {
      const { id } = await insert("nested");
      const { user } = await handle({
        method: "login",
        payload: {
          entityName: "nested",
          credentials: { email: "a@example.com", "auth.password": "INIT" },
        },
      });
      expect(user).toEqual({ id, email: "a@example.com", auth: { mfa: true } });
    });

    describe("no key variant stores a plaintext password at the password path", () => {
      for (const [user, passwordPropName] of Object.entries(USERS) as Array<
        [UserName, string]
      >) {
        it(`${passwordPropName}: updateById and push`, async () => {
          const path = db.readPath(passwordPropName);
          const operations = operationVariants(path);
          expect(operations.length).toBeGreaterThan(5);
          const leaks: string[] = [];
          for (const operation of operations) {
            for (const method of ["updateById", "push"]) {
              const { id, versionId } = await insert(user);
              const payload =
                method === "push"
                  ? { entityName: user, id, versionId, operations: [operation] }
                  : { entityName: user, id, operation };
              let accepted = true;
              await handle({ method, payload }).catch(() => {
                accepted = false;
              });
              const value = readAt(await raw(user, id), path);
              const ok =
                value === undefined ||
                (typeof value === "string" && value.startsWith("enc("));
              if (!ok) {
                leaks.push(
                  `${method} ${JSON.stringify(operation)} (accepted: ${accepted}) -> ${JSON.stringify(value)}`
                );
              }
            }
          }
          expect(leaks).toEqual([]);
        });
      }
    });
  });
}
