# ADR-0022: Push without a lock that a crash can leave behind

- Status: Implemented (5.0.0)
- Date: 2026-12-22 (revised the same day after a review: what remains without transactions, whose clock an expiry uses, and how a push is undone)
- Related: ADR-0009, ADR-0012, ADR-0020, ADR-0021; defect D11 (`current-architecture.md`)

## Context

Up to 4.x, `PhenylEntityClient#push` writes a lock into the entity (`_PhenylMeta.locked`), writes its operations one by one, and removes the lock. On a failure it
restores the entity it had read (`replaceOne`) and removes the lock. If the process dies in between, the lock stays for good: every later push of the entity fails after its
back-off, every transaction that uses the entity through `tx` fails after its time limit (ADR-0021), and reads and `updateById` go on, on an entity that may be half pushed.

Wanted: recovery without a person, that never corrupts data. The danger is taking the lock from a push that is only slow, and that then goes on
writing. Priorities: data integrity > maintainability > compatibility > performance.

### What a crash leaves (4.x)

| The process stops | Stored | Can the server repair it from what is stored? |
| --- | --- | --- |
| before the lock is written | nothing | nothing to repair |
| after the lock, before the first operation (also for `n` = 1) | lock | not distinguishable from the next row in general |
| after `k` of `n` operations | lock, `k` operations, `k` versions (with `opId` if the client sent ids) | with operation ids, `k` is known; without, ambiguous |
| after all operations, before the unlock | lock, complete push | same |
| push deduplicated as a whole, before the unlock | lock only | same |
| in the rollback, after `replaceOne`, before the unlock | lock, original entity | looks like the second row; harmless |

The lock holds `timestamp`, `clientHeadVersionId` and `ops`. It lacks the version of the entity when it was locked and which versions belong to the push (an `updateById` is allowed during the lock, and equal
operations look alike), the entity before the push (operations have no inverse), and an owner.

### Four ways to lose data without any crash

Found by probes, on memory-db and MongoDB. An error or a concurrent write is enough:

1. **The rollback erases acknowledged `updateById`s** made during the push (`replaceOne` with the old entity), also when the push is merely refused by `validatePushCommand`. On memory-db it even resurrects a deleted entity.
2. **A push of one operation whose read-back fails** has already released the lock. Its rollback erases whatever was acknowledged since, other pushes included, and it reports `notApplied`.
3. **A lost answer locks for good.** If the lock is written but its answer is lost, the push waits for its own lock, fails, and leaves it.
4. **Clients diverge silently.** The result has the operations up to the *lock* but the latest `versionId`. An `updateById` made during the push, or (MongoDB) any write between the write and its
   read-back, is in neither, and later pulls do not send it. With 7 clients that push **and call `updateById`** on one entity on MongoDB, 1–3 of them ended up different from the server in each of 4 runs. Pushes alone also diverge, but only
   through the read-back, which is rarer.

And taking a lock from a slow push corrupts: resumed, it interleaves its operations with those of others, or its rollback erases them.

## Options

| | Safe against a slow push | Half-done state visible | After a crash | Needs |
| --- | --- | --- | --- | --- |
| (a) expiry + fencing on every write | yes, if *every* write compares, the undoing included | yes | half a push stays, others wait for the expiry | an owner id in the lock |
| (b) heartbeat / lease alone | no | yes | like (a) | timers |
| (c) one atomic document update, compare-and-set | yes | no | nothing to recover | one operation: nothing. Several: see below |
| (d) database transaction | yes | no | the database drops it | a DbClient with transactions |
| (e) repair command only | only if a person checks | yes | a person | nothing |

**(c) for one operation** is possible on every DbClient without a new stored field: the version list identifies the state, so the write has the filter
`{ "_PhenylMeta.versions.<n-1>.id": head, "_PhenylMeta.versions.<n>": { $exists: false }, "_PhenylMeta.locked": { $exists: false } }`. It also holds at the limit of 100 versions, where index 99 changes with each write.

**(c) for several operations** fails on the operations:

- *Merging all of them* (`mergeUpdateOperations`) loses their order: `[$inc a 1, $set a 5]` and `[$set a 5, $inc a 1]` give the same operators, and MongoDB refuses two operators on one path.
- *Merging only those with disjoint paths* is correct, but another path through the code, and does not remove the need for one of the others: two `$inc` of one counter, the ordinary result of two commits, are not disjoint.
- *Computing the result in the server with sp2* changes what is stored. Of 52 cases, 17 differ from MongoDB: `$inc` by 2 on `"1"` stores `"12"` (MongoDB refuses), 9007199254740993 becomes the
  string `"90071992547409932"`, a `Decimal128` a string, a `Double` an `Int32`. It would also overwrite writes that bypass versions.
- *An aggregation-pipeline update* (stages run in order, in one atomic update) has other semantics than the update operators: `$set: { "a.0.b": 1 }` writes a field named `0` into every element of the array `a` instead
  of `b` into the first one, and adding to a missing field gives `null` instead of the number. Every operator would have to be rewritten and proven equal, for MongoDB only.

**(d)** keeps the database's own operators and makes several operations one write.

**(b)** does not help a paused process: it does not renew its lease, and its next write is as unfenced as before.

## Decision

**Remove the lock wherever it can be removed: (c) for one operation, (d) for several. Only where the DbClient has no transactions, several operations are written under a lock, fenced as in (a).** That is a
degraded mode: it is kept so that a standalone MongoDB and simple DbClients go on working, and a replica set (one node is enough) is recommended.

`push` reads the entity, waits while it is locked, validates, plans the deduplication, and then:

| Operations left to apply | DbClient | How |
| --- | --- | --- |
| 0 (all deduplicated), or refused | any | no write at all |
| 1 | any | one `updateAndGet` with the filter above |
| 2 or more | with transactions | one `attemptTransaction`; the first write has the filter above |
| 2 or more | without | the fenced lock |

- If the filter does not match, someone else wrote: read, validate, plan and try again, for as long as a push waits for a lock (about 3.5 s), then `notApplied` with the message `Cannot acquire lock`. A refusal of an entity that looks unchanged is tried three times
  (DbClients refuse an invalid operation and a filter that does not match alike).
- **No rollback of a write whose result is unknown.** After an error, `push` reads the entity: if the id of its last version is there, the push succeeded. Otherwise it is `notApplied` if the DbClient says so, else `unknown`.
  `@phenylene/mongodb` marks the errors whose code proves that the update was refused (an invalid operation, a failed validation, a duplicate key), so these stay `notApplied`. It is a list of what is certain, not of what is not: a mongos that lost the answer of a shard, a time limit and a server that steps down answer with errors too.
- **`notApplied` is about the request.** A resend that skips operations which an earlier request had applied, and then fails, is `notApplied` although those are stored (as ADR-0012 has it: the error of a resend does not settle an earlier unknown result). The client keeps the commits and their ids, and the next push is deduplicated again.
  `unknown` instead would block the entity after a restart, when the client has no proof yet that the server deduplicates, also after a mere timeout under contention.
- **The result is computed from what was read and written.** `versionId` is the push's own last version, and nothing lies between the returned operations and it. `updateAndGet` of `@phenylene/mongodb` is now one
  `findOneAndUpdate` instead of an update and a read.
- `wrapExecution` wraps the call of `push` as a whole, once. `validatePushCommand` runs again on each retry. `push` on `tx` shares the validation, the plan and the versions.
- `DbTransactionOutcome` gets the status `unsupported`, so that `push` can tell a database without transactions from one that cannot be reached: it never falls back because of a lost connection. (The proposal had a second optional member
  of `DbClient` for it. As ADR-0021 has not been released either, its contract could be changed instead.) `transaction` still refuses such a database: there is no silent non-atomic fallback *of a transaction*.

### The degraded mode

- The lock gets an `id`. It is written together with the first operation and removed together with the last one, and every write in between has the filter `locked.id = mine`.
- **Undoing.** If an operation fails, the push restores the top-level fields that it wrote, takes its versions out, and unlocks, all in one update. Unlike `replaceOne`, this keeps every other field, whoever wrote it. It is done only if
  it is certain that nobody else wrote *those* fields since the push read them: each write of the push, the undoing included, compares their values (which also finds writes that bypass versions), and the operations of other versions written meanwhile are examined.
  (The restored values have passed through the driver, as with `replaceOne` in 4.x: a `Double` or `Long` that is a small whole number comes back as an `Int32`.)
  Versions of others that stay get a new id: a client that pulled one of them has also pulled the operations that were taken out, and so gets the whole entity at its next pull.
- **Expiry.** A push that finds a lock whose push has written nothing for 60 s (`pushLockExpiryMsec`) removes it. What was applied stays.

**What remains without transactions**, stated plainly:

1. *Other clients see the operations of a push one by one.*
2. *A crash leaves the first `k` operations stored*, as ordinary versions, until the client resends. With operation ids the resend applies exactly the rest.
3. *A failed push may leave its first operations stored, without any crash or expiry.* If an operation fails after someone else wrote one of the same top-level fields, the push cannot be undone without undoing that write too. It answers `unknown`, so the client looks at what is stored.
   But a resend skips the operations that are applied and fails again at the same one (`notApplied`): nobody completes or removes them but the application.
4. *A push that is slower than the expiry between two of its writes is cut in half.* It erases nothing, stops at its next write, and answers `unknown`; it is then as in 2.
5. *A resend after more than 100 versions of others is refused*, since the ids of the first operations are no longer stored (ADR-0012); the first operations stay. If the client has pulled before (its base is then a later version), or sends no ids, they are applied twice.

Rejected improvements of 3: validating more before the first write (only the database knows whether it accepts an operation; sp2 decides differently, see above), trying the operations on a copy of the entity (visible to queries, and unique indexes refuse it), and
restoring anyway (it is defect 1 again).

**Whose clock?** The safety of the data does not depend on it, since a push whose lock was taken stops. But the wholeness of the push does: a server whose clock is ahead by more than the expiry would cut healthy pushes of others in half. So no clock of a server is used. The push
sets `locked.renewedAt` with `$currentDate` at each write; whoever finds the lock sets `locked.checkedAt` the same way and compares the two. Both are of the clock of the database, and a database without transactions is normally a single server.
Judging by how long the observer has seen the same lock was considered: it needs no shared clock, but memory between two pushes in one process, which short-lived processes (serverless functions) do not have; there, a lock would never expire. As the time is renewed at each write, the
expiry must exceed the longest pause *between two writes* of a push, not the longest push, and no clock skew between servers. Less than 1,000 ms is refused, for `releasePushLocks` too. A lock without readable times is left to `releasePushLocks`.

### Recovery

- **With transactions** nothing is half done, before or after a crash. MongoDB drops the transaction of a killed process, but only after `transactionLifetimeLimitSeconds` (measured with 20 s: 29.5 s; so 60–90 s with the default of 60). Until then, a push of several operations fails as `notApplied` after
  its 3.5 s, and a push of one operation and an ordinary `updateById` **wait inside MongoDB, beyond the 3.5 s**; a client with `requestTimeoutMs` gets `unknown`, and resends. Reads are not affected. The window is the few milliseconds between the first write and the commit. This is accepted.
- **The client of a crashed push** gets no answer (`NetworkFailed`, or a timeout), and its next push resends with the same operation ids. Without ids, a resend may apply `k` operations twice, as before (H7).
- **Locks without an id (4.x)** are never removed automatically: their owner does not compare. Once, after every 4.x server has been stopped:

  ```ts
  await entityClient.releasePushLocks({ entityName: "order" }); // → { released: ["..."], skipped: [{ id: "...", retryAfterMsec: 42000 }] }
  ```

  It removes the locks of the entities `entityName` that are older than `olderThanMsec` (60 s), and nothing else, and scans the collection. Younger ones are returned as `skipped`: right after the last 4.x server has been stopped, a lock may be too young, so it is repeated until none is left. The age of a lock without an id is known only by the `timestamp` of the server that took it; that of a lock with an id is
  judged as above, by the clock of the database.

## Compatibility

- **Stored format**: versions are unchanged. `locked` gets the optional `id`, `renewedAt` and `checkedAt`, only in the degraded mode. No migration.
- **4.x servers side by side** during an upgrade: an old server's lock makes a new push wait, by the filter; in a transaction, taking the lock is a write conflict. An old server needs `locked` to be absent, so it waits for a fenced one. Tested with one of each kind pushing at the same time. The defects of the old
  servers stay until they are gone: the late rollback of defect 2 and the rollback of defect 1 can still erase what a new server has acknowledged through `updateById`, or (2) through a push. No new server can prevent that.
- **Going back to 4.x**: a fenced lock left by a crashed new server is then permanent, as any lock is for 4.x. Run `releasePushLocks` before going back, or remove it by hand.
- **The wire** is unchanged, D12 included (the golden tests pass as they were).
- **DbClients**: `filter` of `updateById` / `updateAndGet` must be evaluated atomically with the update, and support equality and `$exists` on dotted paths with an array index. `updateAndGet` must return the entity as its update left it. Errors that are certain not to have written anything should be marked. An unmarked error of
  an unknown kind is now `unknown`, where it was `notApplied` "after the rollback". Which calls `push` makes, and how often it calls `validatePushCommand`, is not API.
- **Pushes of very many operations** have a limit that 4.x did not have: a transaction that takes longer than `transactionLifetimeLimitSeconds` (60) can never commit. The time grows faster than the number of operations: 3,000 took 1–3 s and 10,000 took 9 s (MongoDB 8.3) to 24 s (6.0),
  and the limit is at roughly 20,000–35,000 operations in 60 seconds on the machines measured, fewer on a slower one. Such a push fails as `notApplied` (`Cannot acquire lock`, with the database's error as the reason). The client keeps the commits and sends all commits of an entity in one push, so
  the next push is the same or larger: **the entity stays stuck** until the server's limit is raised. Accepted for 5.0.0, without a cap and without falling back to the lock, which would give up that a push is applied as a whole. Follow-up: the client splits large pushes (`roadmap.md`).
  Without transactions there is no such limit, but from 1,000 operations a push takes 1.7–3 times as long as in 4.x, since each write also compares the fields.
  Below that, a transaction is faster than writes under a lock (100 operations: median 23–54 ms instead of 155–218 ms), but one of hundreds of updates now and then stalls (300 operations on 50 kB: up to 3 s; once 7 s for 1,000).
- `collMod` waits for a running push.
- `transaction` still retries when an entity is locked: a 4.x server may hold the lock, and would undo the transaction's write. The check can go when 4.x is no longer supported side by side.

## Rejected as well

- **Storing the entity in the lock** so that anybody can roll back: doubles the document (16 MB limit), and takes away versions that others have pulled.
- **Letting any server complete the push from the lock**: it would race with the client's resend, and an operation that fails halfway still has to be undone.
- **Only (a) for everything**: one path for all databases, but the degraded mode for everybody.
- **Refusing several operations without transactions**: removes the lock altogether, but makes a replica set mandatory.

## Tests

`modules/memory-db/test/push-scenarios.ts`, run on memory-db and MongoDB, each with and without transactions, and on a standalone MongoDB: a foreign write at every write of a push, a lock taken from it before every write, every single answer lost, a crash before and after every write followed by a resend, a paused push, a 4.x server
(`legacy-push.ts`) at the same time (without faults), and random concurrency with seeded faults (a longer run, once: 240 runs of 5 clients with 40 writes each, over all of these databases, without a lost, doubled or diverging write). The crash of a server in a transaction is simulated with `killAllSessions`; a real `SIGKILL` was tried once by hand (the entity was free after 28.6 s with a limit of 20 s, and the resend applied each operation once).
Not tested: a failover of a multi-node replica set, a sharded cluster, a network partition.
