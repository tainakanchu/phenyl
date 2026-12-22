import { DbClient, EntityClient, TransactionalEntityClient } from "../src";
import { IsExtends, assertType } from "./helpers";

/**
 * Transactions (ADR-0021) are an addition: implementations of DbClient and
 * EntityClient written before them still implement the interfaces.
 */
{
  type M = { user: { id: string; name: string } };

  type OlderDbClient = Omit<DbClient<M>, "attemptTransaction">;
  assertType<IsExtends<OlderDbClient, DbClient<M>>>();

  type OlderEntityClient = Omit<TransactionalEntityClient<M>, "transaction">;
  assertType<IsExtends<OlderEntityClient, EntityClient<M>>>();

  // @ts-expect-error EntityClient does not promise transactions.
  assertType<IsExtends<EntityClient<M>, TransactionalEntityClient<M>>>();
}

/** `tx` keeps the types of the entity map. */
export async function typed(
  client: TransactionalEntityClient<{ user: { id: string; name: string } }>
): Promise<string> {
  return client.transaction(async (tx) => {
    // @ts-expect-error No such entity name.
    await tx.get({ entityName: "usr", id: "1" });
    const { entity } = await tx.get({ entityName: "user", id: "1" });
    return entity.name;
  });
}
