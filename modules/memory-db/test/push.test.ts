/** What a push promises (ADR-0022), on memory-db. */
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
  it("pushLockExpiryMsec must be positive", () => {
    for (const pushLockExpiryMsec of [0, -1, NaN]) {
      expect(() => createEntityClient({ pushLockExpiryMsec })).toThrow(
        RangeError
      );
    }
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
