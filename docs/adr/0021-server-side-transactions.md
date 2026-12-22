# ADR-0021: Server-side transactions over several entities

- Status: Implemented
- Date: 2026-12-22
- Related: ADR-0009, ADR-0012, ADR-0013, ADR-0020

## Context

A custom command that writes several entities in sequence leaves the earlier writes behind when a later one fails, and that
half-done state can make a re-run fail too (e.g. on a duplicate check). Nothing on the server prevents it: `EntityClient` and
`DbClient` cannot carry a MongoDB session, and the lock and rollback of `push` cover one entity.

Required: inside a custom command, reads and writes over several entities run as one transaction; an exception undoes every
write; code that uses no transaction is unchanged. Undoing calls to external APIs is out of scope.

This is not `client.transaction` of ADR-0020 (which batches local commits on the client), nor the server-side atomic push designed
there as a follow-up. It is an API that server code calls directly. That follow-up can be built on it: `push` on `tx` (below) is the
per-entity step it needs.

### Facts checked on MongoDB 6.0.30 and 8.3.17 with driver 7.10.1

- Any server error of an operation (write conflict, duplicate key, invalid update) aborts the whole transaction. The next operation
  then fails with `NoSuchTransaction` **labelled `TransientTransactionError`**. So when a callback swallows a duplicate-key error and
  goes on, retrying on that label repeats a hopeless transaction until the time limit.
- `Promise.all` of two operations in one transaction may well succeed: the driver does not detect it, although MongoDB does not
  support it.
- On a standalone server a write fails with "This MongoDB deployment does not support retryable writes. Please add
  retryWrites=false ...", which points the wrong way; a read fails with code 20. `hello` has neither `setName` nor `msg: "isdbgrid"`.
- `markWriteResult` keeps the error instance, so the labels survive it. Wrapping an error in a new one loses them.

## Decision

### API

```ts
const result = await entityClient.transaction(
  async (tx) => {
    const { entity: order } = await tx.get({ entityName: "order", id });
    await tx.updateById({
      entityName: "order",
      id,
      operation: { $set: { status: "paid" } },
    });
    await tx.insertOne({
      entityName: "payment",
      value: { orderId: id, amount: order.total },
    });
    return order.total;
  },
  { maxRetryTimeMsec: 10_000 } // the default
);
```

- `tx` is an `EntityClient<M>`, so the types of the entity map are kept and helpers written against `EntityClient` take either client.
  Custom commands already get `entityClient` by closure: `execute` does not change.
- `transaction` is a method of `PhenylEntityClient` (so of both `createEntityClient`s) and of a new interface
  `TransactionalEntityClient<M> extends EntityClient<M>`. It is **not** added to `EntityClient`: a required member would break every
  implementer at compile time, and an optional one would make every caller check for it. `createPhenylClients` returns the narrower type.
- `DbClient` gets one **optional** member:

  ```ts
  attemptTransaction?<R>(fn: (tx: DbClient<M>) => Promise<R>): Promise<DbTransactionOutcome<R>>;

  type DbTransactionOutcome<R> =
    | { status: "committed"; result: R }
    | { status: "aborted"; error: unknown; retryable: boolean }
    | { status: "unknown"; error: unknown };
  ```

  It runs `fn` once and tells how the attempt ended. The DbClient classifies (only it can read the driver's labels); the retry loop,
  the guards and the marks are in central-state, once for all DbClients. A third-party DbClient without it compiles and runs as
  before, and `transaction` rejects before calling `fn`. There is **never** a silent non-atomic fallback.

- Names avoid "session", which in Phenyl is an authentication session. The driver's `ClientSession` stays inside `@phenylene/mongodb`.

### MongoDB

- Every driver call of `PhenylMongoDbClient` goes through one small facade over the collection, which adds the `ClientSession`. No
  method can forget it, including the second read of the write-then-read methods and the existence check after an unmatched update.
- `readConcern: "snapshot"`, `writeConcern: { w: "majority" }`, `readPreference: "primary"`, whatever the connection string says. With
  `w: 1` a failover could undo a transaction already reported as committed.
- Before the first transaction of a `MongoClient`, `hello` is sent and a standalone server is refused with a message that says a
  replica set is needed. A positive answer is remembered; a negative one is not. The callback has not run at that point.
- The driver's `ClientSession#withTransaction` is not used. Its time limit is fixed at 120 s, it knows only the driver's errors (not
  a held push lock), and it repeats the swallowed-error case above. `startTransaction` / `commitTransaction` / `abortTransaction` are
  used with the same rules: a commit whose error is labelled `UnknownTransactionCommitResult` is sent again (for up to 30 s, except
  after `MaxTimeMSExpired`), one labelled `TransientTransactionError` is an aborted, retryable attempt, and any other failure of the
  commit is `unknown`.

### Retries

- An aborted, retryable attempt (write conflict, held push lock, failover) runs the **callback again** on a fresh snapshot, with the
  driver's back-off (5 ms × 1.5ⁿ, at most 500 ms, with jitter). The callback must have no side effect outside `tx`.
- No attempt starts later than `maxRetryTimeMsec` after the first one (10 s by default; `0` = a single attempt). A running attempt is
  not interrupted (MongoDB ends a transaction after `transactionLifetimeLimitSeconds`, 60 s by default). When time is up,
  `transaction` rejects with an `InternalServer` error whose `cause` is the last error.
- Error labels are never hidden: the first error of the database in an attempt is kept as is and handed to the DbClient, even when
  the callback swallowed it or wrapped it. When it is not retryable, the callback's own error is what `transaction` rejects with.

### What `tx` refuses

The rules are the same on every DbClient, so a mistake shows on memory-db too:

- **A swallowed database error.** After an operation failed with an error of the database, every later one rejects with that error
  and the transaction rejects even if the callback returns. `NotFound` / `BadRequest` of Phenyl (a missing entity, a filter that does
  not match) come before any write and may be caught.
- **Parallel operations.** A call made while another one is running is refused, and the transaction fails even if the refusal is
  swallowed (`Promise.allSettled`). Queueing them instead was rejected: it would hide that they do not run in parallel.
- **A call that was not awaited** and is still running when the callback returns: the call is waited for, then everything is undone and
  `transaction` rejects.
- **`tx` used after the end**: rejected.
- **The outer `entityClient` inside the callback**, and so a nested `transaction`: rejected. This is the likeliest mistake (both names
  are in scope), it silently leaves the transaction, and on MongoDB a write of an entity the transaction has already written waits for
  that transaction, which waits for the callback. It is detected with `AsyncLocalStorage`, taken from `process.getBuiltinModule` so
  that central-state gains no Node.js import (memory-db also runs in browsers).

**Not detected**, documented instead:

- another entity client over the same database: each `createEntityClient(connection)` has its own DbClient, and refusing every entity
  client would also refuse one of another database;
- the outer client on runtimes without `process.getBuiltinModule` (Node.js before 20.16, browsers);
- the outer `DbClient` or `SessionClient` used directly;
- a helper that is not awaited and happens to be between two operations when the callback returns (its next operation is rejected, but
  the transaction has been committed).

`tx.getDbClient()` is as low-level as the ordinary one: its writes add no version and do not check the push lock.

`tx.getDbClient()` and `tx.createSessionClient()` are bound to the transaction and guarded in the same way. The session client of `tx`
awaits the deletion of an expired session, which the ordinary one leaves running.

### `push` and the push lock

The ordinary `push` takes a lock on the entity (`_PhenylMeta.locked`), waits with back-off while another push holds it, and restores the
entity itself on a failure. None of this works in a transaction: a snapshot never sees the lock released, the rollback would run on an
aborted transaction, and both replace the driver's error. So `push` on `tx` is separate:

- It reads the entity, validates and plans the deduplication on it (the same code as the ordinary push), and writes one version per
  operation. It takes no lock: the transaction isolates it, and a concurrent change of the entity is a write conflict, after which the
  whole callback runs again on what is then stored. Versions, results and operation-id deduplication are those of the ordinary push.
- If the entity is **locked** by an ordinary push, the attempt is aborted and retried.
- If an operation fails after an earlier one of the same push was written, the transaction can no longer commit, even when the callback
  catches the error: half a push is never committed.

Updates and deletes on `tx` also retry when the entity is locked, unlike the ordinary ones. An ordinary push of several operations that
fails restores the entity as it was when locked, which would undo this transaction's write of it and keep the others. The check is free
for updates (the written entity is read back anyway) and costs one read for deletes. An entity whose lock was left behind by a crashed
process therefore cannot be written by a transaction, just as it cannot be pushed to today. Reads do not check the lock, as today.

### `detail.writeResult` (ADR-0009)

- An attempt that did not commit: `notApplied`. An unknown commit: `unknown`. An error already marked `unknown` keeps its mark: it
  may tell of a write that is not part of this transaction. `delete` on `tx` does not mark its errors, since the transaction decides.
- `PhenylRestApi` still answers **every** failure of a custom command as `unknown`. The mark tells about one transaction, and the command
  may have written before or after it (another transaction, an external API), which the server cannot know.

### VersionDiff

`PhenylRestApi` publishes nothing for a custom command today (`createVersionDiff` covers only the update and push requests), so nothing is
published for a transaction, committed or not. Subscribed clients learn of the change at their next pull or push, as with any write of
a custom command. An application that publishes by itself must do so after `transaction` has resolved.

### memory-db

- `tx` works on the immutable `entityState` as it was when the attempt started; others do not see its writes. At the end, without an
  await, each entity that `tx` changed is compared with the live one: if any was changed or deleted meanwhile, by a transaction or not,
  nothing is written and the attempt is retried. Otherwise only those entities are replaced, so concurrent writes to others are kept.
- Differences from MongoDB: a conflict shows at the end instead of at the write (and an ordinary write never waits); inserting an
  existing id overwrites (as memory-db always did) where MongoDB fails with a duplicate key; an invalid update is reported as
  `NotFound` (as memory-db always did), which may be caught.
- Both give snapshot isolation: two transactions that each read what the other writes can both commit (write skew). To make one of them
  retry, write to the entity that the decision depends on.

## Alternatives

- **A `transaction` argument on every method**: forgetting it on one call silently escapes the transaction. Rejected.
- **An ambient transaction** (the ordinary `entityClient` joins the running one through `AsyncLocalStorage`): correctness would depend on
  async context being kept everywhere, and nothing in the code would show what is in the transaction. Used only to detect mistakes.
- **Compensating writes for DbClients without transactions**: not atomic when the process stops midway. Rejected.

## Consequences

- MongoDB must be a replica set (a single node is enough) or a sharded cluster, also locally and in tests. Without transactions, a
  standalone server works as before.
- External API calls are not undone, and a retry repeats them if they are inside the callback. Applications call them outside the
  callback, with an idempotency key and a stored progress, so that a re-run resumes.
- Methods overridden in an application's subclass of `PhenylEntityClient` (or of a DbClient) are not used by `tx`.
- A subclass that already has an incompatible `transaction` method no longer compiles, nor does a DbClient with an unrelated
  `attemptTransaction`.
