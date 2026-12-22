# ADR-0022: Push without a lock that a crash can leave behind

- Status: Proposed
- Date: 2026-12-22
- Related: ADR-0009, ADR-0012, ADR-0020, ADR-0021; defect D11 (`current-architecture.md`)

## Context

`PhenylEntityClient#push` writes a lock into the entity (`_PhenylMeta.locked`), writes its operations one by one, and removes the lock. On a failure it
restores the entity it had read (`replaceOne`) and removes the lock. If the process dies in between, the lock stays for good:

- every later push of the entity fails after its back-off (3.0–3.8 s);
- every transaction that reads or writes the entity through `tx` fails after its time limit (ADR-0021);
- reads and `updateById` go on, on an entity that may be half pushed.

Wanted: recovery without a person, that never corrupts data. The danger is taking the lock from a push that is only slow, and that then goes on
writing. Priorities: data integrity > maintainability > compatibility > performance.

### What a crash leaves today

A push of `n` operations (memory-db and MongoDB 8.3 behave alike; each row was produced by stopping the push at that point):

| The process stops | Stored | Can the server tell and repair it from what is stored? |
| --- | --- | --- |
| before the lock is written | nothing | nothing to repair |
| after the lock, before the first operation (also for `n` = 1) | lock | not distinguishable from the next row in general (below) |
| after `k` of `n` operations | lock, `k` operations, `k` versions (with `opId` if the client sent ids) | with operation ids: `k` is known. Without: ambiguous |
| after all operations, before the unlock | lock, complete push | same |
| push deduplicated as a whole, before the unlock | lock only | same |
| in the rollback, after `replaceOne`, before the unlock | lock, original entity | looks like the second row; harmless |

The lock holds `timestamp`, `clientHeadVersionId` and `ops`. What is missing:

- **The version of the entity when it was locked, and which versions belong to the push.** The client's base is not it. An `updateById` is allowed during the lock,
  and equal operations (`$inc`) look alike. In a probe, 1 of 2 operations was applied and the last two stored versions matched both of them.
  With ids, `k` can be read from `versions[].opId`, but only the versions tell, since the lock does not store the ids.
- **The entity before the push.** Operations have no inverse, so rolling back is impossible once the process is gone. It would need a copy of the whole
  entity in the lock.
- **An owner.** Nobody, including the push itself, can tell whose lock it is.

### Other defects of the lock, found by the probes

These need no crash of the process, only an error or a concurrent write. All were reproduced on both databases unless noted:

1. **Taking a lock from a slow push corrupts.** Resumed after its lock had been removed and another push acknowledged, it either interleaves its operations with the
   others (`a X Y b`), or, if one fails, its rollback **erases the acknowledged push** and reports `notApplied`. So a timeout alone is not an option, and the
   manual repair of the README is safe only if no push is running, as it says.
2. **The rollback erases acknowledged `updateById`s** made during the push (`replaceOne` with the old entity). On memory-db it also resurrects a deleted entity.
3. **A push of one operation whose read-back fails** (on MongoDB `updateAndGet` is an update and then a read) has already released the lock. The
   rollback then erases whatever was acknowledged since, and the push reports `notApplied`.
4. **Clients diverge silently.** The result returns the operations up to the *lock* but the latest `versionId`. An `updateById` made during the push, or
   (MongoDB) a push between the write and its read-back, is in neither, and later pulls do not send it. With 7 clients writing one entity on MongoDB, without any
   fault, 1–3 of them ended up different from the server in each of 4 runs.
5. **A lost answer locks for good without a crash.** If the lock is written but its answer is lost, the push waits for its own lock, fails, and leaves it.

## Options

| | Safe against a slow push | Half-done state visible | After a crash | Needs |
| --- | --- | --- | --- | --- |
| (a) expiry + fencing on every write | yes, if *every* write compares, the rollback included | yes | half a push stays, others wait for the expiry | an owner id in the lock |
| (b) heartbeat / lease | no | yes | like (a) | timers, more writes |
| (c) one atomic document update, compare-and-set | yes | no | nothing to recover | one operation: nothing. Several: see below |
| (d) DB transaction | yes | no | the database drops it | a DbClient with transactions |
| (e) repair command only | only if a person checks | yes | a person | nothing |

**(a)** is correct with the `filter` that `updateById` / `updateAndGet` already have: once the lock is replaced, the slow push's next write matches nothing, and it stops. Clocks do
not matter for safety; a wrong expiry only interrupts a push. But the interrupted push stays half done, and the intermediate states stay visible.

**(b)** does not solve the problem: a paused process does not renew its lease, and its next write is as unfenced as before. With fencing added, it is (a) with
more parts, and only shortens the wait. Rejected.

**(c) for one operation** is possible on every DbClient without a new stored field. The version list already identifies the state, so the write carries
`{ "_PhenylMeta.versions.<n-1>.id": head, "_PhenylMeta.versions.<n>": { $exists: false }, "_PhenylMeta.locked": { $exists: false } }`. Both clients accept this
filter (dots, not brackets: MongoDB gets the filter as it is), also at the limit of 100 versions, where index 99 changes with each write. Any number of versions can be added in one `$push`, so ids,
deduplication, the limit of 100 and D12's intermediate `prevVersionId` are no obstacle.

**(c) for several operations** is blocked by the operations themselves:

- *Merging them* (`mergeUpdateOperations`) loses their order: `[$inc a 1, $set a 5]` and `[$set a 5, $inc a 1]` give the same operators, and MongoDB refuses two operators on one path.
- *Computing the result in the server with sp2* and writing it changes what is stored. Of 52 cases, 17 differ from MongoDB. The worst turn an error or a correct number into
  garbage: `$inc` by 2 on `"1"` stores `"12"` (MongoDB refuses), a 64-bit integer 9007199254740993 becomes the string `"90071992547409932"` and a `Decimal128` a string
  (MongoDB adds correctly), and a `Double` next to a changed field becomes an `Int32`. `$unset`, `$addToSet`, `$min`, `$pop`, and `$set` through `null` differ too.
  It would also overwrite writes that bypass versions. That puts integrity below what we have.

**(d)** keeps the database's own operators and makes several operations one write. `push` on `tx` (ADR-0021) already works this way without a lock. It is not available on a
standalone MongoDB or on a DbClient without `attemptTransaction`, and using it for one operation would add cost for nothing.

`wrapExecution` stands in the way of none of these: it wraps the call of `push` as a whole, and runs once, however often `push` retries inside. `validatePushCommand`
gets the entity as read and runs again on each retry, so it must have no side effect (it may already see any state today).

## Decision (proposed)

**Remove the lock wherever it can be removed: (c) for one operation, (d) for several. Where the DbClient has no transactions, keep a lock for several operations
only, fenced as in (a).** One-operation pushes, the most frequent case, and every push on a MongoDB replica set or memory-db can then never leave a lock.

`push` reads the entity, waits while it is locked, validates and plans the deduplication as today, and then:

| Operations left to apply | DbClient | How |
| --- | --- | --- |
| 0 (all deduplicated), or refused | any | no write at all |
| 1 | any | one `updateAndGet` with the filter above |
| 2 or more | with transactions | one `attemptTransaction`; the first write has the filter above |
| 2 or more | without | the fenced lock |

If the filter does not match, someone else wrote: read, validate, plan and try again, with a short back-off, for as long as a push waits for the lock today (about 3.5 s),
then fail with the present message and `notApplied`. A mismatch with an entity that looks unchanged is retried too (a fenced push may have been rolled back in between), a
bounded number of times, since DbClients report an invalid operation in the same way.

**No rollback of a write whose result is unknown.** After an error, `push` reads the entity: if the id of its last version is there, the push succeeded. Otherwise it is
`notApplied` if the DbClient says so, else `unknown`. `@phenylene/mongodb` marks a statement that the server answered with an error (`markWriteResult`), so
an invalid operation stays `notApplied`. This removes defects 3 and 5.

**The result is computed from what was read and written**, not from the read-back: `versionId` is the push's own last version, and the filter guarantees that nothing lies between the returned
operations and it. This removes defect 4. If others wrote between the operations of a fenced push, the whole entity is returned (`hasEntity: 1`).

**The fenced lock** differs from the present one as follows:

- `locked.id`, a unique id, is added. It is written together with the first operation, and removed together with the last.
- Every write, the rollback and the unlock included, has the filter `locked.id = mine`. The rollback restores and unlocks in **one** `updateById`, whose filter also requires that the latest version is still
  the one it read **and that no later one exists**. (The first prototype left out the second half: an `updateById` between the rollback's read and its write was erased, which 1 of 12 random runs caught.) If anybody else
  wrote meanwhile, it does not roll back: it keeps everything, unlocks, and answers `unknown`.
- What the fence guarantees is that a push whose lock was taken erases nothing and stops. It does not make the push atomic: such a push stays half done until it is resent, and the rest then
  lands after what others wrote (`a b X Y c`). This removes defect 2 and the loss in defect 1, but not the interleaving, which only (c) and (d) prevent.
- A push that finds a lock **with an id** older than 60 s (in either direction, so that a clock running ahead does not hold it) removes it with a filter on that id.

**DbClient** gets one optional member, `supportsTransactions?(): Promise<boolean>`, since `attemptTransaction` may exist while the server is a standalone one. Without it, the presence of
`attemptTransaction` decides. If asking fails (no connection), the push fails as `notApplied`; it does not fall back.

ADR-0021's rule that there is never a silent non-atomic fallback is about `transaction`, and stays. The checks of `tx` for locks stay too: old servers may hold one.

### Recovery policy

- **With transactions**: nothing is half done. Readers never see a part of a push. An uncommitted transaction of a killed process is dropped by MongoDB, not at once: with
  `transactionLifetimeLimitSeconds` set to 20, a write of that entity waited 29.5 s after a `SIGKILL`, so expect 60–90 s with the default of 60. Until then, a push of several operations fails as `notApplied` after its 3.5 s,
  while a push of one operation and an ordinary `updateById` **wait inside MongoDB, beyond the 3.5 s**: a client with `requestTimeoutMs` gets `unknown`, and resends as below. A stale lock does not
  block `updateById` today, so this is new for ordinary pushes. Reads are not affected. The window is the few milliseconds between the first write and the commit, and `transaction` has it already.
- **Fenced lock**: the applied operations are **kept**, and the lock removed. Neither completing nor rolling back is right for the server: other clients may have pulled the versions already (rolling back would
  take away the version they stand on); completing would race with the client's resend. Each applied operation is an ordinary version. Before recovery, readers see the first `k` operations, as today.
- **The client of the crashed push** gets no answer: `NetworkFailed` or a timeout. With operation ids, its next push resends them, and the deduplication applies exactly the missing ones. In
  the probes this completed the push after a crash at every step, also from a lock left by the present version. Without ids it is as today (H7): a resend may apply `k` operations twice.
- **A slow push whose lock was removed** stops at its next write and answers `unknown`. The client pulls or resends as above.
- **Locks without an id** (4.x, and 5.0.0 if it ships first) are never removed automatically: their owner does not compare, so it is the case of defect 1. New method:

  ```ts
  // Once, after every server of the older version has been stopped:
  await entityClient.releasePushLocks({ entityName: "order", olderThanMsec: 60_000 }); // → { released: string[] }
  ```

  It compares the lock's `timestamp`, removes only the lock, and scans the collection. It replaces steps 2–3 of the README. This is the only step left to a person, once per upgrade.

## Compatibility

- **Stored format**: versions are unchanged. `locked` gains the optional `id`, in the fallback only; 5.0.0 ignores it. No migration.
- **Old and new servers side by side**: safe for what they did before. An old server's lock makes a new push wait, by the filter; in a transaction, taking the lock is a write conflict. An
  old server's lock needs `locked` to be absent, so it waits for a fenced one, and what a new server writes in one step is complete before or after its lock. Runs with one server of each kind lost and duplicated nothing.
  Pushes of old servers keep their defects until they are gone. Rolling back is safe for the same reasons.
- **The wire**: unchanged in shape, D12 included. The *text* of `NotFound` for a push to a missing entity changes (`get` instead of `updateAndGet`) unless it is kept on purpose; the golden test pins it.
- **Third-party DbClients**: compile unchanged. `filter` of `updateById` / `updateAndGet` must be applied atomically with the update, and support equality and `$exists` on a path with an array index. The type (`SimpleFindOperation`)
  always allowed it, but `push` used only `$exists` on one field. One that does not would fail every push, so the requirement must be documented before this ships (see below). An unmarked error of an unknown kind is now `unknown` where it
  was `notApplied` "after the rollback".
- **Limits of a transaction**: a push that takes longer than 60 s can never commit. 5,000 operations took 5.6 s, so this is far away, but today there is no such limit. A schema change (`collMod`)
  waits for a running push.
- **Speed** (single-node replica set, ms per push, present → proposed): 1 operation 4.6 → 3.3; 2: 6.9 → 4.4; 10: 17 → 10; 1,000: 1,509 → 652. Standalone: 2.7 → 2.2; 2.9 → 3.2; 7.6 → 9.5; 416 → 661.

**Release: 5.0.0 does not need to wait for the implementation, but should state the `filter` requirement above in the documentation of `DbClient`.** Then this can ship as a minor (5.1.0): the only format change
is an optional field that 5.0.0 ignores, the wire and the required interfaces do not change, and the two versions can run side by side. If 5.0.0 is published without that sentence, the minor needs an opt-in instead (a
capability of the DbClient, without which `push` keeps the present path), or it is a major. Waiting would gain one thing: no published `@phenylene` version would ever write a lock without an id, so only locks of 4.x would need `releasePushLocks`. The defects above
exist in 4.x as well; none is a regression of 5.0.0.

## Evidence

A prototype of the three write paths ran in a copy of the repository, on memory-db and on MongoDB 8.3.17 as a replica set (one node) and as a standalone server. Not in it:
`releasePushLocks`, the retry when the filter does not match an entity that looks unchanged (it answers `notApplied`), the expiry of timestamps in the future, and the unlock after a refused rollback (it
leaves that to the expiry).

- **Existing tests.** Unchanged and passing: all deduplication, stored-operation and transaction tests of both databases, `rest-api`, and `redux` with its random comparison against 4.2.0. Failing by design: 8 tests of
  `memory-db/test/push-lock.test.ts` and 3 of `client/test/write-result.test.ts`, which inject errors into the sequence lock – operations – unlock – `replaceOne`, or count its trials;
  the golden message above (3 front ends); and the setup of one test in `mongodb/test/merge-ops.test.ts`, which times out on `collMod` while a push of 10,000 operations from an earlier test is still running (it passes alone).
- **A crash before and after each write**, then a resend with the same ids: every operation applied exactly once, no lock left, in all three modes. On the replica set with
  `transactionLifetimeLimitSeconds` set to 2, so that the abandoned transaction ended within about 3 s.
- **A paused push resumed after another push**: nothing of the other push lost, in all three modes. In a transaction, neither is interleaved; with the fenced lock, the paused push stopped, answered `unknown`, and was completed by its
  resend.
- **7 concurrent clients** (pushes of 1–3 operations and `updateById`) with random crashes, lost answers, pauses, and a lock expiry shorter than the pauses (which stands for clock skew): 60 runs on the standalone server after the
  correction of the rollback, 12 on the replica set (transactions limited to 2 s), 6 on memory-db. No acknowledged write lost, none doubled, nothing present that was reported `notApplied`, no client diverged, no lock left. Half
  pushes only with the fenced lock, each reported `unknown` or never answered.

Not tested: a failover of a real multi-node replica set, a sharded cluster, a network partition.

## Test plan

- The probes above become tests, run on memory-db, a MongoDB replica set, and a DbClient without transactions (memory-db without `attemptTransaction`; a standalone MongoDB needs a second server in the test script).
- A stop before and after each write, for 1 and 3 operations, all-deduplicated and rolled back; then another push, a transaction, and a resend with and without ids.
- A push paused before each write, recovery, another push, resume; both when the resumed push goes on and when it fails.
- Lock timestamps far in the past and in the future; expiry shorter than the push.
- A foreign write between any two steps of a push, its rollback included (the read and the write of the rollback are two steps).
- Entities with 0 (no `_PhenylMeta`), 99, 100 and more versions; a fenced rollback when the 100-version limit has removed the head.
- Lost answers of each write, `supportsTransactions` included; an unknown commit that was, and was not, applied.
- Random concurrency with convergence of all clients, with a fixed seed; the same with one server of the present version (its `push` kept as a test fixture).
- A process killed inside a transaction (`SIGKILL`), with a short `transactionLifetimeLimitSeconds`.
- `releasePushLocks`: only old locks, not one that was taken again meanwhile.

## Size and steps

About 450 lines added and 200 removed in `src` (the prototype: +388 / −186), 800–1,000 lines of tests, and documentation. Medium; the risk is in the tests for errors, not in the amount of code.

1. `compareAndSet` for one operation, transactions for several, results computed from what was written, `supportsTransactions`, error marks in `@phenylene/mongodb`. The present lock remains for the rest. Useful alone.
2. The fenced lock in place of the present one.
3. `releasePushLocks`, README, `migration.md`, D11, ADR-0009 (relation to the lock) and ADR-0021 (stale locks).

## Questions for the maintainer

1. **5.0.0 first, with the `filter` requirement documented, and this as 5.1.0?** Proposed: yes. Otherwise: opt-in by the DbClient, or wait.
2. **Keep pushes of several operations on databases without transactions?** Proposed: yes, with the fenced lock. The alternative is to refuse them, which removes the lock altogether (about 130 lines, and the part where the prototype had a data-loss bug) but makes a replica set mandatory: a
   breaking change, and then a reason to decide *before* 5.0.0.
3. **Is it acceptable that after a crash inside a transaction, all writes of that entity (`updateById` too) wait for up to about 90 s**, instead of pushes failing for good? Lowering `transactionLifetimeLimitSeconds` shortens it, for the whole server.
4. **Is one manual step per upgrade (`releasePushLocks`) acceptable?** The alternative is an option by which the operator declares that no older server runs, and old locks are then removed when met.
5. **Expiry of the fenced lock**: 60 s, configurable?

## Alternatives rejected

- **Storing the entity in the lock** so that anybody can roll back: doubles the document (16 MB limit), and rolls back versions that others have already pulled.
- **Letting any server complete the push from the lock** (each step a compare-and-set on a counter): safe, but the server would have to store the ids too, and an operation that fails halfway still needs the rollback.
- **Only (a) for everything**: the smallest change and one path for all databases, but half pushes stay visible and stay behind after a crash, although most deployments can avoid them.
