import { ClientSession, MongoClient, TransactionOptions } from "mongodb";
import { DbTransactionOutcome } from "@phenylene/interfaces";
import { createServerError } from "@phenylene/utils";

/** How long one commit may take on the server before it is given up. */
const MAX_COMMIT_TIME_MSEC = 30_000;
/** How long a commit of unknown result is sent again. */
const COMMIT_RETRY_TIME_MSEC = 30_000;
const COMMIT_RETRY_INTERVAL_MSEC = 50;
/** MongoDB's error code MaxTimeMSExpired. */
const MAX_TIME_MS_EXPIRED = 50;

const TRANSACTION_OPTIONS: TransactionOptions = {
  readConcern: { level: "snapshot" },
  // With w: 1, a failover could undo a transaction reported as committed.
  writeConcern: { w: "majority" },
  // The only one allowed; the connection string may say otherwise.
  readPreference: "primary",
  maxCommitTimeMS: MAX_COMMIT_TIME_MSEC,
};

/** The clients whose server is known to support transactions. */
const supported = new WeakSet<MongoClient>();

/**
 * Asked before the transaction, since the errors of its operations on a
 * standalone server are misleading (a write suggests `retryWrites=false`).
 */
async function supportsTransactions(client: MongoClient): Promise<boolean> {
  if (supported.has(client)) return true;
  const hello = await client.db("admin").command({ hello: 1 });
  // A replica set has a name; "isdbgrid" is a mongos (sharded cluster).
  if (hello.setName == null && hello.msg !== "isdbgrid") return false;
  supported.add(client);
  return true;
}

function unsupported(message: string): {
  status: "unsupported";
  error: unknown;
} {
  return {
    status: "unsupported",
    error: createServerError(
      `${message} Nothing was executed.`,
      "InternalServer"
    ),
  };
}

function hasLabel(e: unknown, label: string): boolean {
  const error = e as { hasErrorLabel?: (label: string) => boolean } | null;
  return (
    typeof error?.hasErrorLabel === "function" && error.hasErrorLabel(label)
  );
}

/**
 * Commits, sending the commit again while its result is unknown (the server
 * applies it once), by the rules of the driver's own `withTransaction`.
 */
async function commit<R>(
  session: ClientSession,
  result: R
): Promise<DbTransactionOutcome<R>> {
  const deadline = Date.now() + COMMIT_RETRY_TIME_MSEC;
  for (;;) {
    try {
      await session.commitTransaction();
      return { status: "committed", result };
    } catch (error) {
      if (
        hasLabel(error, "UnknownTransactionCommitResult") &&
        (error as { code?: unknown }).code !== MAX_TIME_MS_EXPIRED &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) =>
          setTimeout(resolve, COMMIT_RETRY_INTERVAL_MSEC)
        );
        continue;
      }
      return hasLabel(error, "TransientTransactionError")
        ? { status: "aborted", error, retryable: true }
        : { status: "unknown", error };
    }
  }
}

/** Runs `fn` once in a transaction (see `DbClient#attemptTransaction`). */
export async function attemptMongoTransaction<R>(
  client: MongoClient | undefined,
  fn: (session: ClientSession) => Promise<R>
): Promise<DbTransactionOutcome<R>> {
  if (client == null) {
    return unsupported(
      "This MongoDbConnection does not support transactions: it has no `dbClient` (the MongoClient). Use `connect()`."
    );
  }
  if (!(await supportsTransactions(client))) {
    return unsupported(
      "MongoDB transactions need a replica set (a single node is enough) or a sharded cluster, but the server is a standalone one. Start mongod with --replSet and run rs.initiate()."
    );
  }
  const session = client.startSession();
  try {
    session.startTransaction(TRANSACTION_OPTIONS);
    let result: R;
    try {
      result = await fn(session);
    } catch (error) {
      // A failed abort changes nothing: without a commit, the server drops
      // the transaction by itself.
      await session.abortTransaction().catch(() => {});
      return {
        status: "aborted",
        error,
        retryable: hasLabel(error, "TransientTransactionError"),
      };
    }
    return await commit(session, result);
  } finally {
    await session.endSession().catch(() => {});
  }
}
