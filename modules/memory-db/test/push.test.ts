/** What a push promises (ADR-0022), on memory-db. */
import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { createEntityClient } from "../src/create-entity-client";
import { PhenylMemoryDbClient } from "../src/phenyl-memory-db-client";
import {
  PushMap,
  describePushScenarios,
  withoutTransactions,
} from "./push-scenarios";

describePushScenarios("memory-db", async () => ({
  dbClient: new PhenylMemoryDbClient<PushMap>(),
  isAtomic: true,
}));

describePushScenarios("memory-db without transactions", async () => ({
  dbClient: withoutTransactions(new PhenylMemoryDbClient<PushMap>()),
  isAtomic: false,
}));

describe("options", () => {
  it("an age of a lock that is zero, negative, not a finite number or too small is refused", async () => {
    const client = createEntityClient<PushMap>();
    for (const msec of [0, -1, NaN, Infinity, 1, 999]) {
      expect(() => createEntityClient({ pushLockExpiryMsec: msec })).toThrow(
        /pushLockExpiryMsec must be a finite number .* at least 1000/
      );
      await expect(
        client.releasePushLocks({ entityName: "doc", olderThanMsec: msec })
      ).rejects.toThrow(/olderThanMsec must be a finite number/);
    }
    createEntityClient({ pushLockExpiryMsec: 1000 });
  });

  it("releasePushLocks of the outer client is refused inside a transaction", async () => {
    const client = createEntityClient<PushMap>();
    await expect(
      client.transaction(async () => {
        await client.releasePushLocks({ entityName: "doc" });
      })
    ).rejects.toThrow(/releasePushLocks/);
  });
});

describe("the upgrade step of docs/migration.md", () => {
  const migration = readFileSync(
    path.resolve(__dirname, "../../../docs/migration.md"),
    "utf8"
  );
  const [, section] = migration.split("## Push without a permanent lock");
  const [, code] = /```ts\n([^`]*releasePushLocks[^`]*)```/.exec(section)!;

  it("as written, right after the last 4.x server has been stopped: no lock is left", async () => {
    type M = { order: { id: string } };
    const entityClient = createEntityClient<M>();
    const lock = async (id: string, ageMsec: number) => {
      await entityClient.insertOne({ entityName: "order", value: { id } });
      const timestamp = new Date(Date.now() - ageMsec).toISOString();
      await entityClient.dbClient.updateById({
        entityName: "order",
        id,
        operation: { $set: { "_PhenylMeta.locked": { timestamp, ops: [] } } },
      });
    };
    await lock("old", 3_600_000);
    await lock("young", 59_500);
    await entityClient.insertOne({ entityName: "order", value: { id: "no" } });

    const AsyncFunction = (async () => {}).constructor as any;
    await new AsyncFunction("entityClient", code)(entityClient);

    const entities = await entityClient.dbClient.find({
      entityName: "order",
      where: {},
    });
    expect(entities).toHaveLength(3);
    for (const entity of entities) {
      expect((entity as any)._PhenylMeta.locked).toBeUndefined();
    }
  });
});
