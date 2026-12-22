import {
  GeneralTypeMap,
  ResponseEntityMapOf,
  AuthCommandMapOf,
  TransactionalPhenylClients,
} from "@phenylene/interfaces";
import {
  MemoryClientOptions,
  createEntityClient,
} from "./create-entity-client.js";

export function createPhenylClients<TM extends GeneralTypeMap = GeneralTypeMap>(
  params: MemoryClientOptions<ResponseEntityMapOf<TM>> = {}
): TransactionalPhenylClients<TM> {
  const entityClient = createEntityClient<ResponseEntityMapOf<TM>>(params);
  const sessionClient =
    entityClient.createSessionClient<AuthCommandMapOf<TM>>();
  return {
    entityClient,
    sessionClient,
  };
}
