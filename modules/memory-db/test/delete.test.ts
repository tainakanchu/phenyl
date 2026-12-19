import { beforeEach, describe, expect, it } from "vitest";
import type { DeleteCommand } from "@phenyl/interfaces";
import { PhenylMemoryDbClient } from "../src/phenyl-memory-db-client";

type M = { user: { id: string; name: string } };

// Same results as @phenyl/mongodb (test/driver-contract.test.ts): the number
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
});
