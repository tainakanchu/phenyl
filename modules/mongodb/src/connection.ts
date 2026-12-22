import {
  Collection,
  Document,
  MongoClient,
  MongoClientOptions,
  ObjectId,
} from "mongodb";

/**
 * A stored entity: `id` is stored as `_id`, an ObjectId when it is a 24-digit
 * lower-case hex string and the string itself otherwise.
 */
export type PhenylMongoDocument = Document & { _id?: string | ObjectId };

export interface MongoDbConnection {
  close(): void;
  collection(entityName: string): Collection<PhenylMongoDocument>;
  /** Needed for transactions only. `connect()` provides it. */
  readonly dbClient?: MongoClient;
}

export async function connect(
  url: string,
  dbName: string,
  mongoClientOptions?: MongoClientOptions
): Promise<MongoDbConnection> {
  const dbClient = new MongoClient(url, mongoClientOptions);
  await dbClient.connect();
  return new PhenylMongoDbConnection({ dbClient, dbName });
}

export function close(db: MongoDbConnection): void {
  db.close();
}

type PhenylMongoDbConnectionParams = {
  dbClient: MongoClient;
  dbName: string;
  collections?: {
    [entityName: string]: Collection<PhenylMongoDocument>;
  };
};

export class PhenylMongoDbConnection implements MongoDbConnection {
  dbClient: MongoClient;
  dbName: string;
  collections: {
    [entityName: string]: Collection<PhenylMongoDocument>;
  };

  constructor(params: PhenylMongoDbConnectionParams) {
    this.dbClient = params.dbClient;
    this.dbName = params.dbName;
    this.collections = params.collections || {};
  }

  collection(entityName: string): Collection<PhenylMongoDocument> {
    if (this.collections[entityName] == null) {
      const coll = this.dbClient
        .db(this.dbName)
        .collection<PhenylMongoDocument>(entityName);
      this.collections[entityName] = coll;
    }
    return this.collections[entityName];
  }

  close(): void {
    this.dbClient.close();
  }
}
