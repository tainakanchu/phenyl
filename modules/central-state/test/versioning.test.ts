import { describe, it } from "vitest";
import assert from "assert";
import { Versioning } from "../src/versioning";
import type { EntityVersion } from "@phenylene/interfaces";
import type { GeneralUpdateOperation } from "sp2";

const phenylMeta = {
  versions: [
    {
      id: "version1",
      op: '{"$set":{"name":"user2"}}',
    },
    {
      id: "version2",
      op: '{"$set":{"name":"user3"}}',
    },
  ],
};
const invalidPhenylMeta = {
  versions: [
    {
      id: "version1",
      op: '$set :{ name: "user2" }}',
    },
    {
      id: "version2",
      op: '$set :{ name: "user2" }}',
    },
  ],
};
const entity = {
  id: "user1",
  _PhenylMeta: phenylMeta,
};
const entities = [entity];
const entityWithoutOperation = {
  id: "user1",
  _PhenylMeta: { versions: [] },
};
const entityWithInvalidMetaInfo = {
  id: "user1",
  _PhenylMeta: invalidPhenylMeta,
};

describe("Versioning", () => {
  describe("createQueryResult", () => {
    it("returns QueryResult with version info from entities", () => {
      const result = Versioning.createQueryResult(entities);
      assert.deepStrictEqual(result, {
        entities: [{ id: "user1" }],
        versionsById: { user1: "version2" },
      });
    });
  });
  describe("createSingleQueryResult", () => {
    it("returns SingleQueryResult with version info from a entity", () => {
      const result = Versioning.createSingleQueryResult(entity);
      assert.deepStrictEqual(result, {
        entity: { id: "user1" },
        versionId: "version2",
      });
    });
  });
  describe("createPullQueryResult", () => {
    it("returns PullQueryResult with diff operations", () => {
      const versionId = "version1";
      const result = Versioning.createPullQueryResult(entity, versionId);
      assert.deepStrictEqual(result, {
        versionId: "version2",
        operations: [{ $set: { name: "user3" } }],
        pulled: 1,
      });
    });
    it("returns result without diff operations if operation is not given ", () => {
      const versionId = "version1";
      const result = Versioning.createPullQueryResult(
        entityWithoutOperation,
        versionId
      );
      assert.deepStrictEqual(result, {
        entity: { id: "user1" },
        versionId: null,
      });
    });
  });
  describe("createGetCommandResult", () => {
    it("returns GetCommandResult from entity", () => {
      const result = Versioning.createGetCommandResult(entity);
      assert.deepStrictEqual(result, {
        entity: { id: "user1" },
        n: 1,
        prevVersionId: "version1",
        versionId: "version2",
      });
    });
    it("throws error if versionId is null", () => {
      assert.throws(() =>
        Versioning.createGetCommandResult(entityWithoutOperation)
      );
    });
  });
  describe("createMultiValuesCommandResult", () => {
    it("returns MultiValuesCommandResult from entity", () => {
      const result = Versioning.createMultiValuesCommandResult(entities);
      assert.deepStrictEqual(result, {
        entities: [{ id: "user1" }],
        n: 1,
        prevVersionsById: { user1: "version1" },
        versionsById: { user1: "version2" },
      });
    });
  });
  describe("createPushCommandResult", () => {
    it("returns PushCommandResult from entity, updated entity and local versionId", () => {
      const versionId = "version3";
      const result = Versioning.createPushCommandResult({
        entity,
        updatedEntity: entity,
        versionId,
      });
      // The entity is returned without _PhenylMeta (D9: it was returned
      // with it).
      assert.deepStrictEqual(result, {
        hasEntity: 1,
        entity: { id: "user1" },
        n: 1,
        prevVersionId: "version1",
        versionId: "version2",
      });
    });
    it("returns result that hasEntity is 0", () => {
      const versionId = "version1";
      const result = Versioning.createPushCommandResult({
        entity,
        updatedEntity: entity,
        versionId,
      });
      assert.deepStrictEqual(result, {
        hasEntity: 0,
        operations: [
          {
            $set: {
              name: "user3",
            },
          },
        ],
        n: 1,
        prevVersionId: "version1",
        versionId: "version2",
      });
    });
    it("throws error if latest version id is not existed", () => {
      const versionId = "version1";
      assert.throws(() =>
        Versioning.createPushCommandResult({
          entity: entityWithoutOperation,
          updatedEntity: entityWithoutOperation,
          versionId,
        })
      );
    });
  });

  describe("mergeUpdateOperations", () => {
    it("merges operations into one operation and attach metaInfo", () => {
      const operations = [
        { $set: { name: "user1" } },
        { $unset: { name: "" } },
      ];
      const result = Versioning.mergeUpdateOperations(...operations);
      assert.deepStrictEqual(result["$set"], { name: "user1" });
      assert.deepStrictEqual(result["$unset"], { name: "" });
      assert.strictEqual(
        result["$push"]!["_PhenylMeta.versions"]["$each"][0].op,
        '{"$set":{"name":"user1"},"$unset":{"name":""}}'
      );
    });
  });

  describe("attachMetaInfoToNewEntity", () => {
    it("attaches meta info ('_PhenylMeta' property) to the given entity", () => {
      const result = Versioning.attachMetaInfoToNewEntity({ id: "user1" });
      assert.deepStrictEqual(result._PhenylMeta.versions[0].op, "");
    });
  });

  describe("attachMetaInfoToUpdateCommand", () => {
    it("attaches meta info to the given update command", () => {
      const result = Versioning.attachMetaInfoToUpdateCommand<{
        operation: GeneralUpdateOperation;
      }>({
        operation: { $set: { name: "user1" } },
      });
      const operation = result.operation as {
        $set: object;
        $push: { "_PhenylMeta.versions": { $each: EntityVersion[] } };
      };
      assert.deepStrictEqual(operation["$set"], { name: "user1" });
      assert.strictEqual(
        operation["$push"]["_PhenylMeta.versions"]["$each"][0].op,
        '{"$set":{"name":"user1"}}'
      );
    });
  });

  describe("createStartTransactionOperation", () => {
    it("creates meta info of starting transaction", () => {
      const result = Versioning.createStartTransactionOperation(
        "headVersionId",
        [{ $set: { name: "user1" } }],
        "lockId"
      );

      assert.strictEqual(
        result.$set["_PhenylMeta.locked.clientHeadVersionId"],
        "headVersionId"
      );
      assert.deepStrictEqual(result.$set["_PhenylMeta.locked.ops"], [
        '{"$set":{"name":"user1"}}',
      ]);
      assert.strictEqual(result.$set["_PhenylMeta.locked.id"], "lockId");
    });
  });

  describe("createEndTransactionOperation", () => {
    it("clears meta info of transaction", () => {
      const result = Versioning.createEndTransactionOperation();
      assert.deepStrictEqual(result, {
        $unset: {
          "_PhenylMeta.locked": "",
        },
      });
    });
  });

  describe("getOperationDiffsByVersion", () => {
    it("returns operation diffs by the given versionId", () => {
      const result = Versioning.getOperationDiffsByVersion(entity, "version1");
      assert.deepStrictEqual(result, [{ $set: { name: "user3" } }]);
    });
    it("returns null if versionId is null", () => {
      const result = Versioning.getOperationDiffsByVersion(entity, null);
      assert.deepStrictEqual(result, null);
    });
    it("returns null if operation diffs is not found", () => {
      const result = Versioning.getOperationDiffsByVersion(entity, "version3");
      assert.deepStrictEqual(result, null);
    });
    it("returns null if parsing metaInfo is failed", () => {
      const result = Versioning.getOperationDiffsByVersion(
        entityWithInvalidMetaInfo,
        "version1"
      );
      assert.deepStrictEqual(result, null);
    });
    it("leaves out the lock release stored by older servers (D36)", () => {
      const legacy = {
        id: "user1",
        _PhenylMeta: {
          versions: [
            { id: "version1", op: "" },
            {
              id: "version2",
              op: '{"$set":{"name":"a"},"$unset":{"_PhenylMeta.locked":""}}',
            },
            {
              id: "version3",
              op: '{"$unset":{"nickname":"","_PhenylMeta.locked":""}}',
            },
          ],
        },
      };
      const result = Versioning.getOperationDiffsByVersion(legacy, "version1");
      assert.deepStrictEqual(result, [
        { $set: { name: "a" } },
        { $unset: { nickname: "" } },
      ]);
    });
    it("returns null if entity doesn't have _PhenylMeta property", () => {
      const entityWithoutMetaInfo = { id: "user1" };
      const result = Versioning.getOperationDiffsByVersion(
        // @ts-expect-error deliberately an entity without _PhenylMeta
        entityWithoutMetaInfo,
        "versionId"
      );
      assert.deepStrictEqual(result, null);
    });
  });

  describe("stripMeta", () => {
    it("Strip meta info ('_PhenylMeta' property) from the given entity", () => {
      const result = Versioning.stripMeta(entity);
      assert.deepStrictEqual(result, { id: "user1" });
    });
    it("returns given entity if entity doesn't have _PhenylMeta property", () => {
      const entityWithoutMetaInfo = { id: "user1" };
      // @ts-expect-error deliberately an entity without _PhenylMeta
      const result = Versioning.stripMeta(entityWithoutMetaInfo);
      assert.deepStrictEqual(result, entityWithoutMetaInfo);
    });
  });
});

describe("planDeduplicatedPush: the window (ADR-0012)", () => {
  const op = (n: number) => ({ $set: { n } });
  const versionsOf = (count: number, first = "") =>
    Array.from({ length: count }, (_, i) => ({
      id: `v${i}`,
      op: i === 0 ? first : JSON.stringify(op(i)),
      ...(i === 0 ? {} : { opId: `op${i}` }),
    }));
  const entityWith = (versions: { id: string; op: string }[]) =>
    ({ id: "e1", _PhenylMeta: { versions } }) as any;

  it("fewer than 100 versions: never trimmed, whatever the first one (e.g. stored before versioning)", () => {
    const versions = versionsOf(5, JSON.stringify(op(0)));
    assert.deepStrictEqual(
      Versioning.planDeduplicatedPush(
        entityWith(versions),
        null,
        [op(9)],
        ["new"]
      ),
      { skip: 0 }
    );
    assert.deepStrictEqual(
      Versioning.planDeduplicatedPush(entityWith([]), null, [op(9)], ["new"]),
      { skip: 0 }
    );
  });

  it("100 versions starting with the creation: never trimmed", () => {
    assert.deepStrictEqual(
      Versioning.planDeduplicatedPush(
        entityWith(versionsOf(100)),
        null,
        [op(1)],
        ["op1"]
      ),
      { skip: 1 }
    );
  });

  it("100 versions without the creation: maybe trimmed, a base outside them is refused", () => {
    const versions = versionsOf(100, JSON.stringify(op(0)));
    assert.ok(
      "refuse" in
        Versioning.planDeduplicatedPush(
          entityWith(versions),
          null,
          [op(9)],
          ["new"]
        )
    );
    assert.deepStrictEqual(
      Versioning.planDeduplicatedPush(
        entityWith(versions),
        "v50",
        [op(9)],
        ["new"]
      ),
      { skip: 0 }
    );
  });
});
