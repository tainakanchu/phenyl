import {
  GeneralTypeMap,
  ResponseEntityMapOf,
  AuthCommandMapOf,
  PhenylClients,
} from "@phenylene/interfaces";
import {
  MemoryClientOptions,
  createEntityClient,
} from "./create-entity-client.js";

export function createPhenylClients<TM extends GeneralTypeMap = GeneralTypeMap>(
  params: MemoryClientOptions<ResponseEntityMapOf<TM>> = {}
): PhenylClients<TM> {
  const entityClient = createEntityClient<ResponseEntityMapOf<TM>>(params);
  const sessionClient =
    entityClient.createSessionClient<AuthCommandMapOf<TM>>();
  return {
    entityClient,
    sessionClient,
  };
}
