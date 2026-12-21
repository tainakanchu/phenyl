import { PhenylEntityClientOptions } from "@phenylene/central-state";
import { createEntityClient } from "./create-entity-client.js";
import {
  PhenylClients,
  ResponseEntityMapOf,
  GeneralTypeMap,
  AuthCommandMapOf,
} from "@phenylene/interfaces";
import { MongoDbConnection } from "./connection.js";

export function createPhenylClients<TM extends GeneralTypeMap>(
  conn: MongoDbConnection,
  options: PhenylEntityClientOptions<ResponseEntityMapOf<TM>> = {}
): PhenylClients<TM> {
  const entityClient = createEntityClient<ResponseEntityMapOf<TM>>(
    conn,
    options
  );
  const sessionClient =
    entityClient.createSessionClient<AuthCommandMapOf<TM>>();

  return { entityClient, sessionClient };
}
