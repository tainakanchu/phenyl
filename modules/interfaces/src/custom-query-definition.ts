import { GeneralCustomQuery } from "./query.js";
import { GeneralCustomQueryResult } from "./query-result.js";
import { GeneralCustomQueryRequestData } from "./request-data.js";
import { GeneralDefinition } from "./entity-definition.js";
import { Session } from "./session.js";

export interface CustomQueryDefinition extends GeneralDefinition {
  authorize?(
    reqData: GeneralCustomQueryRequestData,
    session?: Session
  ): Promise<boolean>;

  normalize?(
    reqData: GeneralCustomQueryRequestData,
    session?: Session
  ): Promise<GeneralCustomQueryRequestData>;

  validate?(
    reqData: GeneralCustomQueryRequestData,
    session?: Session
  ): Promise<void>;

  execute(
    query: GeneralCustomQuery,
    session?: Session
  ): Promise<GeneralCustomQueryResult>;
}

export type GeneralCustomQueryExecuteFn = (
  query: GeneralCustomQuery,
  session?: Session
) => Promise<GeneralCustomQueryResult>;
