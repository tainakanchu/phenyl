# @phenylene/central-state
central-state is handling entity and abstraction layer from DB. It's independent from DB like mongo or memory.

## Installation

```sh
npm install @phenylene/central-state
```

## Push deduplication (Phase 6, ADR-0012)

When `PhenylEntityClient#push` receives `PushCommand.operationIds` (optional; IDs of the same length as `operations`), it records an `opId` on each version, and
if already-recorded IDs form a leading part of the command, it skips those operations and applies only the rest. The response carries `appliedOperationIds` / `duplicateOperationIds`,
and if anything was skipped, it returns the whole entity (`hasEntity: 1`). A known ID that is not part of a leading prefix, a known ID attached to a different operation, or a base outside the window (after versions have been truncated beyond 100 entries)
is rejected with `BadRequest` (`detail.writeResult: "unknown"`) without applying anything. A push without `operationIds` behaves as before. For details, see `docs/adr/0012-*.md`.

While rolling out to multiple nodes, run `PhenylRestApi` with `respondWithOperationIds: false` (recording mode: it records and deduplicates but does not put the IDs in the response),
and switch to the default `true` once all nodes are on the new version (Phase 6 in `docs/migration.md`).

## How a push is written (ADR-0022)

A push is applied as a whole or not at all, and leaves nothing locked, **if the DbClient has transactions** (`@phenylene/memory-db`; `@phenylene/mongodb` on a replica set, for which one node is enough) or if there is only one
operation to apply. No acknowledged write of others is lost when a push fails, whatever the DbClient.

- When others write the entity at the same time, the push is planned and validated again. `validatePushCommand` may therefore run several times for one push, and must have no side effect. After about 3.5 seconds, the push
  fails with "Cannot acquire lock" (`detail.writeResult: "notApplied"`).
- `"notApplied"` is about the request that failed, not about its operations: in a resend, those that an earlier request had applied are skipped, and they stay applied when the rest fails. Send the push again as it is, with the same operation ids; do not make new operations of it.
- After a server is killed in the middle of a push of several operations, MongoDB holds its transaction for `transactionLifetimeLimitSeconds` (60 by default; it may take up to 90 s). Until then, writes of that entity wait or fail, `updateById` included. Reads do not.

### Without transactions

On a standalone MongoDB, or a DbClient without `attemptTransaction`, the operations of a push are written one by one under a lock. **This mode is weaker. Prefer a replica set.**

- Others see the operations one by one.
- If the server crashes, the operations written so far stay, and other pushes of the entity fail until the lock expires. The client's resend with the same operation ids applies the rest; without ids, it applies them twice.
- If an operation fails, those before it are undone, unless someone else wrote one of the same top-level fields meanwhile. Then **they stay**, and the push fails with `"unknown"`; a resend fails again at the same operation.
- `pushLockExpiryMsec` (option of the entity client, 60,000 by default) is how long a push may write nothing before another one takes its lock. It must exceed the longest pause between two writes of a push (a slow database, a stopped process): **a small value cuts pushes in half that are only slow**. Values below 1,000 are refused. It is measured by
  the clock of the database, so the clocks of the servers do not matter. A push that loses its lock this way erases nothing, but stays half done, as after a crash.
- A resend that comes after more than 100 other versions of the entity is refused, and what was applied stays; if the client has pulled in between, it is applied twice.

### Locks of 4.x

A server of 4.x that crashed during a push leaves a lock that nothing removes by itself, and pushes and transactions of the entity fail until it is removed. **After every 4.x server has been stopped**, for each entity name:

```ts
const { released, skipped } = await entityClient.releasePushLocks({ entityName: "order" });
// released: ["..."], skipped: [{ id: "...", retryAfterMsec: 42000 }]
```

It removes locks that are older than `olderThanMsec` (by default, `pushLockExpiryMsec`; at least 1,000) and returns the ids of their entities. Younger ones are left and returned as `skipped`, with the time after which they can be removed: **repeat it until `skipped` is empty** (a loop is in `docs/migration.md`). The first operations of those pushes may be applied. They stay; check the entities if clients do not send operation ids. Do not call it while
a 4.x server is running: a push that is only slow would go on writing, and may erase what others wrote since.

Going back from this version to 4.x: on a database without transactions, call it before (with all servers of this version stopped), since 4.x never removes a lock.

## Transactions over several entities (ADR-0021)

`entityClient.transaction(fn, options?)` runs reads and writes over several entities as one transaction: when `fn` resolves, every write
is applied; when it throws, none is. Use it in a custom command that writes more than one entity.

```ts
const customCommands = {
  payOrder: {
    async authorize(reqData, session) {
      return session != null;
    },
    async execute({ params }) {
      const paymentId = await entityClient.transaction(async (tx) => {
        const { entity: order } = await tx.get({ entityName: "order", id: params.orderId });
        if (order.status !== "new") throw new Error("The order is already paid.");
        await tx.updateById({
          entityName: "order",
          id: order.id,
          operation: { $set: { status: "paid" } },
        });
        // If this fails, the order is still "new", and the command can be run again.
        const { entity: payment } = await tx.insertAndGet({
          entityName: "payment",
          value: { orderId: order.id, amount: order.total },
        });
        return payment.id;
      });
      return { ok: 1, result: { paymentId } };
    },
  },
};
```

> **Passwords are not encrypted by `tx`.** The encryption of `StandardUserDefinition` (`@phenylene/standards`) belongs to the requests that go through
> `PhenylRestApi`. As with a direct call of `entityClient`, inserting, updating or pushing a user through `tx` stores the password **as plain
> text** in the entity and, for an update or a push, also in its version history (`_PhenylMeta.versions`). Encrypt it first, with the function that the user definition uses:
>
> ```ts
> const password = memberDefinition.encrypt(params.password); // a StandardUserDefinition
> await entityClient.transaction(async (tx) => {
>   await tx.insertOne({ entityName: "member", value: { account: params.account, password } });
>   // ...
> });
> ```
>
> The same goes for the operations of an update or a push (`{ $set: { password } }`). Results of `tx` contain the encrypted password: do not return them to the client as they are.

`tx` has the methods of `EntityClient` (`push` included), plus `getDbClient()` and `createSessionClient()` bound to the transaction.
Helpers that take an `EntityClient` work with `tx`. To type a variable that has `transaction`, use `TransactionalEntityClient<M>`.

Rules for `fn`:

- **It may run several times.** When another write conflicts (or a push of a 4.x server holds the lock of an entity it reads or writes), all is undone and
  `fn` runs again on fresh data. It must have no side effect other than through `tx`: do not send mails, publish or change variables that
  outlive it. No new attempt starts after `maxRetryTimeMsec` (default 10,000; `0` for a single attempt). See [Time](#time).
- **Await each call of `tx` before the next one.** Parallel calls (`Promise.all`) and calls that are not awaited make the transaction fail.
  A call that is not awaited and itself fails, e.g. with `NotFound`, is also an ordinary unhandled rejection, which ends the Node.js process by default.
- **Use `tx`, not the outer `entityClient`**, whose calls would not belong to the transaction. They are refused inside `fn`, and so are nested
  transactions (on Node.js 20.16 or later), and the transaction fails even if `fn` catches the error. What is not checked: the outer `DbClient` and `SessionClient`,
  and a second entity client created on the same connection. Create one entity client per database and share it.
- `NotFound` and `BadRequest` errors of `tx` may be caught. After any other error of the database, or a push that failed halfway, the
  transaction rejects even if `fn` catches the error.
- Keep it short. On MongoDB, a transaction ends after 60 seconds (`transactionLifetimeLimitSeconds`), and other writes of the same
  entities wait for it.

When it rejects, the error is the one thrown by `fn` (or the database's), with `detail.writeResult`: `"notApplied"`, or `"unknown"` when the
answer to the commit was lost. `PhenylRestApi` answers a failed custom command as `"unknown"` in any case, since it does not know what else the
command has written. As for any custom command, no VersionDiff is published.

Two transactions that each read what the other one writes can both be committed (snapshot isolation). To prevent it, write to the entity that the
decision depends on.

Reads of `tx` never return an entity that a push of a 4.x server has half done (those of this version are never half done where there are transactions): the transaction is retried instead. But a `where`
that the half-done state does not match misses that entity, in `find`, `findOne`, `updateMulti`, `updateAndFetch` and `delete`, and `sort`, `skip` and `limit` can select other entities because of it. When missing it would be wrong, read
the entity by id. `tx.getDbClient()` does not check this at all.

The DbClient must support transactions: `@phenylene/memory-db` does, and so does `@phenylene/mongodb` on a replica set
([how to start one](../mongodb/README.md#transactions)). Otherwise `transaction` rejects before calling `fn`; it never runs without atomicity.
A DbClient of your own supports them by implementing the optional `attemptTransaction` (see `DbClient` in `@phenylene/interfaces`).

### Time

`maxRetryTimeMsec` limits when attempts *start*, not how long the call takes. The worst case is about `maxRetryTimeMsec`, plus the duration of one
attempt, plus about 30 seconds (up to about a minute if the server is slow to answer) when the answer to the commit is lost: with the default, 40 seconds and more.

`requestTimeoutMs` of `@phenylene/sync-client` applies to push, pull and delete, not to custom commands. It matters when a push or delete runs a transaction, e.g. in
`wrapExecution`: set it above the worst case, or lower `maxRetryTimeMsec`; a client that gives up first treats the result as unknown, although the server may still commit.
The same goes for any timeout of your HTTP client, proxy or serverless function around a custom command: when it fires, the command may still be committed, so
the command must be safe to run again.

On Node.js 22 and older, the first transaction makes every `await` of the process slower from then on (a `get` of memory-db: about 240 → 470 ns; hardly measurable next to
a real database). Node.js 24 and later are not affected. `outsideTransaction` does not avoid it.

### "The outer entity client was called inside the callback", but it was not

What the callback starts is taken for a part of it, also shared code that serves other requests. Two cases are refused although nothing is wrong:

- **A queue** whose loop is started by its first job: if that job comes from a callback, the loop runs the jobs of other requests as if they were in the transaction.
- **A cached initialization** (`ready ??= init()`) first needed in a callback: the refusal is cached, and every later use fails.

Start them with `outsideTransaction`, or before the transaction:

```ts
if (!looping) entityClient.outsideTransaction(() => void loop());
ready ??= entityClient.outsideTransaction(() => init());
```

The opposite is not detected: a job queued from a callback runs in the context of the loop. If the loop was started outside a transaction, a job that calls the
outer `entityClient` is not refused, and its write stays when the transaction is undone. Do not queue writes that belong to the transaction.

What runs in `outsideTransaction` is not part of the transaction and is not undone. Do not use it to silence the error for a write that belongs to the transaction. On
MongoDB, do not await in the callback an outside write of an entity that the transaction has written: each waits for the other.

### Entities locked by a server of 4.x

A transaction never uses an entity that is locked by a push (`_PhenylMeta.locked`): it is retried, and fails with "Cannot use an entity locked by a push" after its time limit. Pushes of this
version take no lock where there are transactions, so only a server of 4.x can hold one. If it crashed, the lock stays: see [Locks of 4.x](#locks-of-4x).

### External APIs

Calls to external APIs are **not** undone, and inside `fn` they are repeated by a retry. Call them outside, and make the command resumable: store its
progress, so that running it again continues where it stopped, and send an idempotency key, so that a repeated call has no second effect.

```ts
// 1. Record the intent. A re-run finds it and goes on.
const payment = await entityClient.transaction((tx) => findOrCreatePayment(tx, orderId));
if (payment.status !== "done") {
  // 2. The same key for every run of this payment: charged once.
  const charge = await paymentApi.charge({ amount: payment.amount, idempotencyKey: payment.id });
  // 3. Record the result, with everything that depends on it.
  await entityClient.transaction((tx) => completePayment(tx, payment.id, charge.id));
}
```
