import { beforeEach, describe, expect, it } from "vitest";
import type { DeleteCommand } from "@phenylene/interfaces";
import { PhenylMemoryDbClient } from "../src/phenyl-memory-db-client";

type M = { user: { id: string; name: string } };

// Same results as @phenylene/mongodb (test/driver-contract.test.ts): the number
// of entities actually deleted.
describe("PhenylMemoryDbClient#delete", () => {
  let db: PhenylMemoryDbClient<M>;
  beforeEach(async () => {
    db = new PhenylMemoryDbClient<M>();
    await db.insertOne({ entityName: "user", value: { id: "a", name: "r" } });
    await db.insertOne({ entityName: "user", value: { id: "b", name: "r" } });
  });

  it("returns the number of deleted entities (D42)", async () => {
    expect(await db.delete({ entityName: "user", id: "a" })).toBe(1);
    expect(await db.delete({ entityName: "user", id: "a" })).toBe(0);
    expect(await db.delete({ entityName: "user", id: "missing" })).toBe(0);
    expect(await db.delete({ entityName: "user", where: { name: "r" } })).toBe(
      1
    );
    expect(await db.delete({ entityName: "user", where: { name: "r" } })).toBe(
      0
    );
  });

  it("deletes nothing by an empty id (D41, D42)", async () => {
    expect(await db.delete({ entityName: "user", id: "" })).toBe(0);
    const ids = (await db.find({ entityName: "user", where: {} })).map(
      (user) => user.id
    );
    expect(ids.sort()).toEqual(["a", "b"]);
  });

  it("deletes nothing by a command with neither id nor where", async () => {
    const command = { entityName: "user" } as unknown as DeleteCommand<"user">;
    expect(await db.delete(command)).toBe(0);
    expect(await db.find({ entityName: "user", where: {} })).toHaveLength(2);
  });

  // An `id` key makes a delete by id, whatever `where` says (D44): a
  // delete that names an id never becomes a delete of many.
  it("deletes by id when the command has both id and where (D44)", async () => {
    for (const where of [{ name: "r" }, null, undefined]) {
      db = new PhenylMemoryDbClient<M>();
      await db.insertOne({ entityName: "user", value: { id: "a", name: "r" } });
      await db.insertOne({ entityName: "user", value: { id: "b", name: "r" } });
      const command = {
        entityName: "user",
        id: "a",
        where,
      } as unknown as DeleteCommand<"user">;
      expect(await db.delete(command)).toBe(1);
      const ids = (await db.find({ entityName: "user", where: {} })).map(
        (user) => user.id
      );
      expect(ids).toEqual(["b"]);
    }
  });

  it("deletes nothing when the id key is null or undefined, even with where (D44)", async () => {
    for (const id of [null, undefined]) {
      const command = {
        entityName: "user",
        id,
        where: { name: "r" },
      } as unknown as DeleteCommand<"user">;
      expect(await db.delete(command)).toBe(0);
      expect(await db.find({ entityName: "user", where: {} })).toHaveLength(2);
    }
  });

  it("deletes an entity whose id contains a path separator, but not a field (D44)", async () => {
    // Such ids are stored at their document path (pool.user.x.y), as by
    // insertOne; the delete resolves the id the same way.
    await db.insertOne({ entityName: "user", value: { id: "x.y", name: "r" } });
    expect(await db.delete({ entityName: "user", id: "x.y" })).toBe(1);
    expect((db.entityState.pool.user as any).x?.y).toBeUndefined();
    // "a.name" resolves to the field `name` of "a", which is not an entity.
    expect(await db.delete({ entityName: "user", id: "a.name" })).toBe(0);
    expect((await db.get({ entityName: "user", id: "a" })).name).toBe("r");
  });
});
