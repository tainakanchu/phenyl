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

`tx` has the methods of `EntityClient` (`push` included), plus `getDbClient()` and `createSessionClient()` bound to the transaction.
Helpers that take an `EntityClient` work with `tx`. To type a variable that has `transaction`, use `TransactionalEntityClient<M>`.

Rules for `fn`:

- **It may run several times.** When another write conflicts (or an ordinary push holds the lock of an entity it writes), all is undone and
  `fn` runs again on fresh data. It must have no side effect other than through `tx`: do not send mails, publish or change variables that
  outlive it. No new attempt starts after `maxRetryTimeMsec` (default 10,000; `0` for a single attempt).
- **Await each call of `tx` before the next one.** Parallel calls (`Promise.all`) and calls that are not awaited make the transaction fail.
- **Use `tx`, not the outer `entityClient`**, whose calls would not belong to the transaction. They are refused inside `fn`, and so are nested
  transactions (on Node.js 20.16 or later). What is not checked: the outer `DbClient` and `SessionClient`,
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

The DbClient must support transactions: `@phenylene/memory-db` does, and so does `@phenylene/mongodb` on a replica set
([how to start one](../mongodb/README.md#transactions)). Otherwise `transaction` rejects before calling `fn`; it never runs without atomicity.
A DbClient of your own supports them by implementing the optional `attemptTransaction` (see `DbClient` in `@phenylene/interfaces`).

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
