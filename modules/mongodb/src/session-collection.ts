import {
  ClientSession,
  Collection,
  CountDocumentsOptions,
  Filter,
  FindOptions,
  OptionalUnlessRequiredId,
  UpdateFilter,
} from "mongodb";
import { PhenylMongoDocument } from "./connection.js";

type Doc = PhenylMongoDocument;

/**
 * The operations that `PhenylMongoDbClient` uses of a collection, each
 * carrying the ClientSession of the transaction, if there is one. An
 * operation sent without it silently escapes the transaction, so
 * `PhenylMongoDbClient` must not use the driver's collection directly.
 *
 * ("Session" here is the driver's, not a Phenyl authentication session.)
 */
export class SessionCollection {
  private readonly coll: Collection<Doc>;
  private readonly options: { session: ClientSession } | undefined;

  constructor(coll: Collection<Doc>, clientSession: ClientSession | undefined) {
    this.coll = coll;
    this.options = clientSession && { session: clientSession };
  }

  find(filter: Filter<Doc>, options?: FindOptions) {
    return this.coll
      .find(filter, this.options ? { ...options, ...this.options } : options)
      .toArray();
  }

  countDocuments(filter: Filter<Doc>) {
    return this.coll.countDocuments(
      filter,
      this.options as CountDocumentsOptions | undefined
    );
  }

  insertOne(doc: OptionalUnlessRequiredId<Doc>) {
    return this.coll.insertOne(doc, this.options);
  }

  insertMany(docs: OptionalUnlessRequiredId<Doc>[]) {
    return this.coll.insertMany(docs, this.options);
  }

  replaceOne(filter: Filter<Doc>, doc: Doc) {
    return this.coll.replaceOne(filter, doc, this.options);
  }

  updateOne(filter: Filter<Doc>, update: UpdateFilter<Doc>) {
    return this.coll.updateOne(filter, update, this.options);
  }

  updateMany(filter: Filter<Doc>, update: UpdateFilter<Doc>) {
    return this.coll.updateMany(filter, update, this.options);
  }

  deleteOne(filter: Filter<Doc>) {
    return this.coll.deleteOne(filter, this.options);
  }

  deleteMany(filter: Filter<Doc>) {
    return this.coll.deleteMany(filter, this.options);
  }
}
