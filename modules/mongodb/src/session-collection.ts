import {
  ClientSession,
  Collection,
  CountDocumentsOptions,
  Filter,
  FindOptions,
  MongoServerError,
  MongoWriteConcernError,
  OptionalUnlessRequiredId,
  UpdateFilter,
} from "mongodb";
import { markWriteResult } from "@phenylene/utils";
import { PhenylMongoDocument } from "./connection.js";

type Doc = PhenylMongoDocument;

/**
 * Codes with which the server refuses an update because of what it is, or of
 * the document that it would make. Only these are certain: with others the
 * update may be applied (a server that steps down, a mongos that lost the
 * answer of the shard, a time limit), and there are more of them than the
 * driver lists.
 */
const REFUSED_UPDATE_CODES = new Set<unknown>([
  2, // BadValue
  9, // FailedToParse
  13, // Unauthorized
  14, // TypeMismatch
  28, // PathNotViable
  40, // ConflictingUpdateOperators
  52, // DollarPrefixedFieldName
  54, // NotSingleValueField
  56, // EmptyFieldName
  57, // DottedFieldName
  66, // ImmutableField
  121, // DocumentValidationFailure
  10334, // BSONObjectTooLarge
  11000, // DuplicateKey
  17419, // The updated document would be too large
]);

/**
 * Marks an error of an update of one document that proves that it is not
 * applied (ADR-0009). Any other error tells nothing.
 */
function markRefusedUpdate(e: unknown): unknown {
  return e instanceof MongoServerError &&
    !(e instanceof MongoWriteConcernError) &&
    !e.hasErrorLabel("RetryableWriteError") &&
    REFUSED_UPDATE_CODES.has(e.code)
    ? markWriteResult(e, "notApplied")
    : e;
}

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

  async updateOne(filter: Filter<Doc>, update: UpdateFilter<Doc>) {
    try {
      return await this.coll.updateOne(filter, update, this.options);
    } catch (e) {
      throw markRefusedUpdate(e);
    }
  }

  /** The document as this update left it, or null if none matched. */
  async findOneAndUpdate(filter: Filter<Doc>, update: UpdateFilter<Doc>) {
    try {
      return await this.coll.findOneAndUpdate(filter, update, {
        ...this.options,
        returnDocument: "after",
      });
    } catch (e) {
      throw markRefusedUpdate(e);
    }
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
