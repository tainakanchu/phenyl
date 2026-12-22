/**
 * The push of the servers before ADR-0022 (4.x), kept as it was, for the tests
 * of old and new servers on the same database during an upgrade. It takes a
 * lock without an id, writes without comparing it, and restores the entity it
 * has read on a failure.
 */
import { PhenylEntityClient } from "@phenylene/central-state";
import {
  GeneralDbClient,
  GeneralEntityMap,
  Key,
  PushCommand,
  PushCommandResult,
} from "@phenylene/interfaces";
import { timeStampWithRandomString } from "@phenylene/utils";
import { normalizeUpdateOperation } from "sp2";

const UNLOCK = { "_PhenylMeta.locked": "" };

function versioned(operation: any, more: Record<string, any> = {}): any {
  const normalized: any = normalizeUpdateOperation(operation);
  const version = {
    id: timeStampWithRandomString(),
    op: JSON.stringify(operation),
  };
  return {
    ...normalized,
    ...more,
    $push: {
      ...normalized.$push,
      "_PhenylMeta.versions": { $each: [version], $slice: -100 },
    },
  };
}

export class LegacyEntityClient<
  M extends GeneralEntityMap,
> extends PhenylEntityClient<M> {
  async push<EN extends Key<M>>(
    command: PushCommand<EN>
  ): Promise<PushCommandResult<M[EN]>> {
    const db = this.dbClient as unknown as GeneralDbClient;
    const { entityName, id, versionId, operations } = command;
    const target = { entityName, id };
    let entity: any;
    for (let trial = 1; entity === undefined; trial++) {
      try {
        entity = await db.updateAndGet({
          ...target,
          operation: {
            $set: {
              "_PhenylMeta.locked": {
                timestamp: new Date().toISOString(),
                clientHeadVersionId: versionId,
                ops: operations.map((op) => JSON.stringify(op)),
              },
            },
          },
          filter: { "_PhenylMeta.locked": { $exists: false } },
        });
      } catch (e) {
        if (trial === 5) throw new Error("Cannot acquire lock.", { cause: e });
        await new Promise((resolve) =>
          setTimeout(resolve, 200 * (Math.pow(2, trial - 1) + Math.random()))
        );
      }
    }
    let updated: any;
    try {
      this.validatePushCommand(command, entity, []);
      if (operations.length === 1) {
        updated = await db.updateAndGet({
          ...target,
          operation: versioned(operations[0], { $unset: UNLOCK }),
        });
      } else {
        for (const operation of operations) {
          await db.updateById({ ...target, operation: versioned(operation) });
        }
      }
    } catch (e) {
      await db.replaceOne({ ...target, entity });
      await db.updateById({ ...target, operation: { $unset: UNLOCK } });
      throw e;
    }
    updated ??= await db.updateAndGet({
      ...target,
      operation: { $unset: UNLOCK },
    });
    const { _PhenylMeta: meta, ...rest } = updated;
    return {
      n: 1,
      hasEntity: 1,
      entity: rest,
      prevVersionId: meta.versions.at(-2)?.id ?? null,
      versionId: meta.versions.at(-1).id,
    };
  }
}
