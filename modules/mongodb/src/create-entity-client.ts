import {
  PhenylEntityClient,
  PhenylEntityClientOptions,
} from "@phenylene/central-state";

import { GeneralEntityMap } from "@phenylene/interfaces";
import { MongoDbConnection } from "./connection.js";
import { PhenylMongoDbClient } from "./mongodb-client.js";

export function createEntityClient<M extends GeneralEntityMap>(
  conn: MongoDbConnection,
  options: PhenylEntityClientOptions<M> = {}
): PhenylMongoDbEntityClient<M> {
  return new PhenylMongoDbEntityClient(conn, options);
}

export class PhenylMongoDbEntityClient<
  M extends GeneralEntityMap,
> extends PhenylEntityClient<M> {
  constructor(
    conn: MongoDbConnection,
    options: PhenylEntityClientOptions<M> = {}
  ) {
    const dbClient = new PhenylMongoDbClient<M>(conn);
    super(dbClient, options);
  }
}
