# ADR-0020: Local transactions (batched commits with all-or-nothing local application)

- Status: Implemented (local transactions); Proposed (server-side atomic push, follow-up)
- Date: 2026-12-21
- Related: ADR-0002 (pure sync core), ADR-0007 (operation IDs in LocalState), ADR-0008 (the engine writes sp2 operations),
  ADR-0009 (unknown push results), ADR-0011 (Redux-backed client), ADR-0012 (operation IDs on the wire, deduplication),
  ADR-0014 (persistence), ADR-0015 (conflicts), ADR-0016 (devtools)

## Context

Applications often change several entities (or one entity several times) for one user action: e.g. move an item from one
list to another, or update an order and its lines. Today each `commit` is its own write:

- each `commit` is one `writer.apply` (one `phenyl/assign` in Redux, one `LocalStore` notification), so N commits notify
  subscribers N times. React batches synchronous updates in event handlers, but a `useSyncExternalStore` subscriber outside
  React, a Redux subscriber, the persistence saver (ADR-0014) and Redux DevTools all see the N-1 intermediate states;
- when the third of three commits fails (the entity is not followed, or sp2 throws on the operation), the first two are
  already applied. The application has to undo them by hand (`LocalStateUpdater.revert` is unsafe while a push is in
  flight, `docs/synchronization.md`).

The maintainers asked for a client-side "transaction": a **local batch with rollback**. Several commits, possibly on several
entities, are applied to the LocalState together (one state update, one notification), or not at all. No server or wire
change. A server-side atomic push (the server applies all the entities' commits or none) is a possible follow-up and is
designed, but not decided, in the last section.

What the code gives us (read for this ADR):

- `SyncEngine.commit` is `writer.apply([commitWithId(state, payload, id)])`: a `$push` of the operation and its id
  (`commitIds`, ADR-0007) and a `$set` of `head`, computed from the state read in the same synchronous stretch (the engine's
  rule: no await between reading the state and the write). `commit` is not queued: it is allowed while a push of the
  entity is in flight or blocked as unknown (ADR-0009); sync-core keeps the sent prefix (`sent`, `inFlight.commitCount`)
  apart from commits appended later.
- `writer.apply(ops)` is one `update(state, ...ops)` (sp2 applies the operations in order) both in `createLocalStore` and in
  the Redux reducer (`phenyl/assign`, ADR-0008). `createLocalStore` notifies once per `apply`.
- `Lineages` (lineage.ts): a generation per entity (renewed by follow / unfollow / delete / session user replacement) and
  an epoch (renewed by logout / reset). `generationOf` is `"<epoch>:<generation>"`.
- The persistence saver (ADR-0014) subscribes to the store and saves `toPersistedState(getState())`, throttled; every
  save is the whole durable state of one moment.
- Redux: every write of the engine is a `phenyl/assign`; the Redux-backed client reaches the middleware's engine only
  through the connection (ADR-0011), whose members are optional so that older middleware copies are detected.

## Decision

### 1. API

#### `@phenylene/sync-client`

```ts
const result = await client.transaction((tx) => {
  const from = tx.get("list", "a");            // the in-transaction view (head + this transaction's commits)
  tx.commit({ entityName: "list", id: "a", operation: { $pull: { items: { $eq: itemId } } } });
  tx.commit({ entityName: "list", id: "b", operation: { $push: { items: itemId } } });
  return from?.items.length;                   // the callback's value
});
result.value;     // what the callback returned
result.commits;   // [{ entityName, id, operationId }, ...] in commit order
result.entities;  // the distinct entities committed to, in first-commit order (e.g. to push them)
```

- `transaction<R>(fn: (tx: Transaction<TM>) => R | PromiseLike<R>, options?: TransactionOptions): Promise<TransactionResult<TM, R>>`.
  A callback, not a builder: the callback can read the in-transaction view between commits and decide what to commit
  next (a builder that only collects payloads is the same as the data-level primitive below, which Redux exposes as an
  action). Sync and async callbacks are both accepted (see §2 for what an await inside the callback means). A
  synchronous callback is applied before `transaction` returns, as `commit` is applied before it returns.
- `tx.commit(payload)` takes the same `CommitActionPayload` as `client.commit`, with `entityName` checked against the
  TypeMap, and returns the operation id of the commit (ADR-0007). It is validated on the spot against the
  in-transaction view: an entity that is not followed, or an sp2 operation that throws, throws from `tx.commit` and
  records nothing (the callback may catch it and go on).
- `tx.get(entityName, id)` returns the in-transaction head (`ResponseEntityOf<TM, EN> | undefined`): the entity's current
  head with this transaction's commits applied. It reads the store at each call: it does not freeze a snapshot.
- `tx` is closed once the callback has settled: `tx.commit` / `tx.get` then throw (a `tx` leaked to a timer cannot add
  commits to a transaction that has already been applied or abandoned). They also throw `TransactionAbortedError`
  (`"lineage"`) as soon as the lineage guard of §3 fails, rather than an unrelated error (e.g. "No entity found" after a
  reset).
- `TransactionOptions = { push?: "none" }`. Only `"none"` (the default: nothing is pushed) is accepted now. The option is
  reserved for the follow-up: `"perEntity"` (push each entity after the batch, as `resume` does) and `"atomic"` (the
  server-side atomic push below). Any other value rejects with a `RangeError` before the callback runs, so adding values
  later is not a behaviour change for valid calls.
- **No nesting.** `tx` has no `transaction` method. A `client.transaction` called inside a callback is another,
  independent transaction (applied when its own callback ends, possibly before the outer one); `client.commit` inside a
  callback is an ordinary commit, applied immediately. Flattening would need to know which transaction is "current",
  which JavaScript cannot tell across awaits (no async context), so it is not attempted; rejecting nested calls has the
  same problem. Documented instead.
- An empty transaction (no commit) writes nothing and resolves with empty `commits`. An empty `commitBatch` writes
  nothing either (the Redux middleware passes the action on to `next`, so no empty `phenyl/assign` is dispatched).

#### Data-level primitive: `SyncEngine.commitBatch`

`client.transaction` is sugar over one engine operation that takes the batch as data (Operations as Data):

```ts
engine.commitBatch({
  commits: [{ entityName, id, operation, operationId? }, ...],
  lineage?: { session: number; entities: { entityName; id; generation }[] },
}): Promise<W>
```

It plans and writes the batch in one synchronous stretch (§4). `lineage` is the guard of §3: the transaction captured the
session (epoch) when it started and the generation of each entity when it first touched it. Without `lineage` (an
application dispatching the Redux action itself), only the state at the time of the call is checked, which is
sufficient because nothing was computed earlier.

#### `@phenylene/redux`

- A new request action `phenyl/commitBatch` (`CommitBatchAction`, `actions.commitBatch(payload)`), whose payload is the
  `commitBatch` payload above: strings, numbers and sp2 operations only, so it is serializable and visible to middleware
  before phenyl and Redux DevTools like the other request actions. The middleware handles it with `engine.commitBatch`,
  whose single write is **one existing `phenyl/assign`** with all the operations. The reducer is unchanged and no new
  write action exists: reducers, redux-persist and everything after the middleware see one `phenyl/assign`.
- `ReduxPhenylClient.transaction(fn, options)`: the same API as `PhenylClient.transaction` (one implementation,
  `runTransaction` of `@phenylene/sync-client`, shared by both clients). The callback's view reads the Redux state. The
  lineage marks and operation ids come from the middleware's engine through a new **optional** connection member
  (`transactions`: `createOperationId`, `session`, `lineageOf`).
- With a middleware of an older `@phenylene/redux` (no `transactions` member) `transaction` rejects before the callback
  runs: an older middleware would pass `phenyl/commitBatch` to `next`, where no reducer handles it, so the batch would be
  silently dropped. An application dispatching `phenyl/commitBatch` itself to an older middleware gets that silent drop;
  this is documented.

#### `@phenylene/react`

- `useTransaction(fn, options?)` returns `[run, state]` exactly like `useCommand`: `run(...args)` runs
  `client.transaction((tx) => fn(tx, ...args), options)` and resolves with `CommandResult<TransactionResult<R>>`
  (never rejects). The client type parameter `C` of the hooks is used: `PhenylReactClient` is **not** widened (a client
  without `transaction` still satisfies it; `useTransaction` on such a client resolves `{ ok: false }`).
- `createPhenylHooks` adds `useTransaction` typed with the TypeMap.

### 2. Semantics

- **When.** The batch is applied **exactly once, when the callback has settled** (returned, or its promise fulfilled).
  Nothing is written before. The commits recorded by `tx.commit` are *intents* (entity, operation, operation id); the
  sp2 operations written to the LocalState are planned again from the state at the end, so an await inside the callback
  never writes a `head` computed before it (a pull or VersionDiff applied meanwhile stays underneath: the result is the
  same as N `commit` calls made at the end of the callback).
- **No isolation.** The recorded operations are replayed as they are. An operation the callback derived from a value it
  read before an await (e.g. a `$set` of `tx.get(...).n + 1`) overwrites whatever changed that value meanwhile (a pull
  bringing another client's `+100`), exactly as a plain `commit` computed from a stale read does. Derive operations with
  commutative operators (`$inc`, `$push`, ...), or keep the callback synchronous, or check the state again after the
  transaction has settled.
- **Failure** (nothing is applied, the state keeps its reference, no listener is called, nothing is persisted):
  - the callback throws or its promise rejects: `transaction` rejects with that error (when it rethrows the lineage
    abort thrown by `tx`, with that `TransactionAbortedError`);
  - a commit fails validation at the end (the entity was unfollowed meanwhile, or sp2 now throws on the operation):
    rejects with `TransactionAbortedError` (`reason: "invalid"`);
  - the lineage guard fails (§3): rejects with `TransactionAbortedError` (`reason: "lineage"`);
  - the writer throws (§4): rejects with `TransactionWriteError`, whose `applied` tells whether the write landed.
- **Push.** Not automatic. A transaction is a batch of `commit`s, and `commit` never pushes. The application pushes the
  `result.entities` (`client.push` per entity, or `resume()`), or keeps working offline. The reserved `push` option is the
  place for an automatic push later.
- **Equivalence (the test oracle).** A transaction that succeeds leaves the LocalState deep-equal to the N `commit` calls
  made at the time it is applied, with the same operation ids, in one write and one notification. Everything the engine
  does with commits afterwards (push, pull, rebase, conflicts) is unchanged, because the result *is* N ordinary commits.

### 3. Interaction with network operations on the same entities

- **Push in flight.** Allowed, as for `commit`: the commits are appended after the commits being sent. The push's `sent`
  prefix and `inFlight.commitCount` are untouched; sync-core removes the sent ones by id when the response arrives and
  keeps the transaction's commits, rebased on the new origin. Not queued: a transaction never waits for the network.
- **Operation ids.** One per commit, generated by the engine's `createOperationId` when `tx.commit` is called (returned
  to the caller, listed in `result.commits`), validated at the end (unique in the batch, not already among the entity's
  `commitIds`, and not among the ids the server is known to have applied, the engine's confirmed-ids registry: such an
  id would make the next push drop the commit as confirmed, or a deduplicating server skip it). The ids are ordinary trusted ids: they are sent with pushes and deduplicated as any other (ADR-0012).
- **Lineage / epoch.** The transaction captures the session (epoch) when it starts and `generationOf` of each entity the
  first time `tx.commit` or `tx.get` touches it. At the end, a different epoch (logout or reset meanwhile) or a different
  generation of a touched entity (followed again, unfollowed, deleted, user replaced by setSession / login) aborts the
  whole transaction (`reason: "lineage"`): its commits were based on a LocalState that no longer exists, and applying
  them to the new one could, for example, commit a previous user's changes into the next user's session.
- **Unknown push blocks (ADR-0009).** Not a reason to abort: `commit` is allowed on a blocked entity, and so is a
  transaction. The block keeps refusing pushes of the entity, exactly as for ordinary commits.
- **Conflicts (ADR-0015).** Untouched. A transaction neither creates nor clears conflicts; the conflicts of an entity
  are about its pushes and pulls, which the transaction does not change.

### 4. State-level atomicity, persistence, devtools

- **One write.** `commitBatch` plans every commit against a scratch state (`update(scratch, op)` after each: two commits
  on the same entity each see the head left by the previous one) and then calls `writer.apply(allOps)` **once**:
  `createLocalStore` notifies once, Redux dispatches one `phenyl/assign`, and `update(state, ...ops)` applies the same
  operations in the same order as the scratch planning did. If planning fails, `writer.apply` is not called.
- **Writer exceptions.** A Redux subscriber that throws makes `dispatch` throw after the reducer ran (the engine's
  existing rule, `SyncEngine` comment). The transaction tells the two cases apart by the write's own effect: whether
  the batch's operation ids are in the entities' `commitIds` afterwards. It rejects with `TransactionWriteError`
  (`applied`, `cause`, `commits`), so that an application never retries an applied batch by committing it again.
  `createLocalStore` never throws for its listeners.
- **Persistence.** Unchanged. A snapshot is `toPersistedState(getState())` of one moment, and the state never holds a
  half-applied batch, so no snapshot can hold one: a crash before the save keeps the previous snapshot (no commit of
  the batch), after it the new one (all of them). The save itself is atomic only as far as the storage adapter's
  `save` is (ADR-0014; unchanged).
- **Devtools.** One new event `{ type: "transaction", phase: "applied" | "aborted", commits, reason?, error?, data? }`
  per `commitBatch` (the operations only under `data`, dropped by the recorder unless `includeData`). A batch that
  landed although the writer threw (`TransactionWriteError` with `applied: true`) is reported as `applied`. The callback's own
  errors happen outside the engine and emit nothing (no batch reached the engine).

### 5. What is NOT covered

- **No atomicity on the server.** Pushes stay per entity, on the per-entity queue. After a transaction's entities are
  pushed, one entity may be accepted and another rejected (unauthorized, invalid, conflicting, timed out). The
  application sees what it sees for any push: the push outcome (`pushWithOutcome`, `usePush`), `state.error`, the
  conflicts (`samePath`, `unauthorized`, `invalid`, `unknown`, ADR-0015), and the server's `writeResult` marks
  (`notApplied` / `unknown`, ADR-0009). The transaction's commits on the rejected entity stay local, as any rejected
  commit does, and the resolutions of ADR-0015 apply (`discardLocal`, `keepLocal`, `retryPush`).
- **No "local rollback" helper** to remove a transaction's still-unpushed commits after the fact. Decided against for
  now: removing commits from the middle of an entity's list while a push of it is in flight, or after a push of unknown
  result, is the unsafe `revert` case (`docs/synchronization.md`); a helper that is safe only when nothing has been sent
  would refuse in exactly the cases where an application would want it; and the entity-level exit already exists
  (`discardLocal`, which takes the server's state). An application that wants to undo its own change commits the
  inverse operation. It can be added later from `result.commits` (the ids identify the commits) without changing this
  API.
- No isolation from other writers: commits made by other code while an async callback awaits are not seen as
  conflicts; they are simply before the transaction's commits.
- No nesting (§1), no automatic push (§2), and the transaction does not survive a restart while its callback runs (nothing
  was written yet).

### 6. Compatibility

Additions only. New: `PhenylClient.transaction`, `SyncEngine.commitBatch` (with `transactionSession` / `lineageOf`, the
marks a transaction captures), `runTransaction`, the transaction types (`Transaction`, `TransactionResult`,
`TransactionOptions`, `TransactionCommit`, `TransactionTarget`, `TransactionSupport`) and errors
(`TransactionAbortedError`, `TransactionWriteError`, `isTransactionAbortedError`, `isTransactionWriteError`) of
`@phenylene/sync-client`; `CommitBatchAction` in `@phenylene/interfaces`; `phenyl/commitBatch`,
`actions.commitBatch`, `ReduxPhenylClient.transaction` and the optional `transactions` connection member of
`@phenylene/redux`; `useTransaction` and the `PhenylTransactionClient` type of `@phenylene/react`; the `transaction` devtools event (recorded
without its operations unless `includeData`, and described in the web panel). No existing call changes
behaviour, the LocalState format and the persisted format are unchanged, and the wire is unchanged.

Two unions widen: `ActionWithTypeMap` / `GeneralAction` (a new action type) and `DevtoolsEvent` (a new event type). Code
that switches over them exhaustively (`never` checks) gets a type error; at run time an unknown action or event is
ignored as before. This is the same kind of addition as `phenyl/resolveUnknown` (ADR-0009) and the devtools events
(ADR-0016), and is listed in `migration.md`.

### 7. Test plan

- **Unit (sync-client):** one write and one notification for N commits on several entities and on the same entity;
  callback throw / reject, failing `tx.commit` (caught and not caught), end-of-callback validation failure, and lineage
  aborts leave the same state reference and notify nobody; closed `tx`; empty transaction; operation ids returned,
  unique and present in `commitIds`; reserved `push` values; nested transactions are independent.
- **Property-based (fast-check, real in-memory server with controlled delivery):** random interleavings of
  transactions (sync and async, held open across other events) with plain commits, pushes in flight, pull responses,
  deliveries in any order, follow again, unfollow, logout (held in flight, then answered) and reset. Oracle: after each
  successful transaction, its single write (one notification) equals the N-commit result computed with `commit` on the
  state just before it; a transaction whose epoch or touched generation changed never applies and rejects with the
  lineage abort; one whose lineage did not change applies; at the end, after delivering everything and pushing, each
  entity's local state equals the server's, and in runs without lineage changes the server holds every committed
  operation exactly once (operation ids are not sent, so a double send would show). VersionDiffs are not in this
  generator: a transaction's commits are ordinary commits once written, and their VersionDiff transitions are covered
  by sync-core's property tests.
- **Redux parity:** the same scenarios through the Redux-backed client end in the same normalized state; exactly one
  `phenyl/assign` is dispatched per transaction; an older middleware (no `transactions`) rejects.
- **React:** a component subscribed to two entities renders once for a transaction over both, and its selector never
  sees an intermediate state; a control of two plain commits shows the intermediate state to the store's subscribers
  (React itself may batch the two renders, so the control asserts the intermediate value, not a render count).
- **Persistence:** the saver sees one change per transaction; a "crash" (snapshot taken) at every listener call never
  observes part of a batch.
- **Devtools:** one `transaction` event per batch, `aborted` with its reason, operations only under `data`.
- **Types:** `tx.commit` rejects an entity name outside the TypeMap; `tx.get` returns the TypeMap's entity type;
  `result.value` has the callback's type.

## Server-side atomic push of a transaction (follow-up; proposed, not implemented)

> ADR-0021 has since added transactions to `DbClient` (as `attemptTransaction`, instead of the `withTransaction` sketched below) and
> `push` on them. The per-entity step and the retries of this section can use it.

This section designs, for a later decision, a push of a transaction's commits that the server applies for **all** of
its entities or for **none**. Nothing here is implemented; the local API above reserves `push: "atomic"` for it.

### Wire shape (additions only)

- A new request method `pushBatch` (HTTP: `POST /api/pushBatch`), payload
  `{ pushes: PushCommand[] }`: one `PushCommand` per entity (`entityName`, `id`, `versionId` = the base, `operations`,
  `operationIds` per ADR-0012), at most one per entity, plus the existing `sessionId`.
- Result `{ results: PushCommandResult[] }` in the same order (each exactly what `push` returns today, including
  `appliedOperationIds` / `duplicateOperationIds`).
- Errors: one error for the whole batch, marked `writeResult: "notApplied"` (nothing written) or `"unknown"`, with the
  failing entity in `detail` (`{ entityName, id }`) when one entity caused it.
- Old servers: `assertValidRequestData` throws "Invalid method name." for an unknown method, and `PhenylRestApi` answers
  it as `notApplied` (verified in `utils/src/request-assertion.ts` / `rest-api/src/phenyl-rest-api.ts`). Over HTTP an
  unknown path fails earlier, in `http-rules`' `decodeRequest` ("Could not decode the given POST request"), which
  `ServerLogic` and the express front end answer with `createServerError(error)`: a plain `Error`, so `BadRequest`,
  **without** a `writeResult` mark (verified in `http-rules/src/server-logic.ts`, `express/src/index.ts`,
  `utils/src/create-error.ts`). The client already classifies an unmarked server error other than `InternalServer` as
  not applied, so this is safe, but it cannot be told from a real `BadRequest`, and a proxy or another front end may
  answer an unknown path with a 404 page or a 5xx (`InternalServer`, classified `unknown`, which would block every entity
  of the batch). So the client must not infer support from the answer: support is declared (an explicit option, or a
  capability the server reports), and `pushBatch` is sent only to a server known to have it.

### Server implementation

- **Executor.** `pushBatch` is split into per-entity `push` request data for `authorize`, `normalize` and `validate`
  of each entity's definition (so `standards`' password encryption of push operations, D46–D48, and every
  application hook run per entity as today). Any refusal refuses the whole batch (`notApplied`) before anything is
  written. A definition that wraps `execution` (or otherwise replaces how its push is run) would be skipped by a
  batched write, which could break what the wrapper guarantees (auditing, side writes, extra checks): a batch that
  contains such an entity is **refused** (`notApplied`, a recognizable "not batchable" error), not run without it.
- **Size cap.** A batch has at most a fixed number of entities and of operations in total (configurable, e.g. 100
  entities / 1,000 operations), refused as `notApplied` beyond it, and the client refuses a larger atomic push
  before sending. MongoDB transactions are bounded in time (`transactionLifetimeLimitSeconds`, 60 s by default) and
  hold their writes' locks until commit; an unbounded batch would stall the single-entity pushes of the same entities.
- **MongoDB (driver 7).** A `DbClient` may offer an optional capability, e.g. `withTransaction(fn: (db: DbClient) =>
  Promise<T>)`, where the `DbClient` given to `fn` is bound to the driver's `ClientSession`: the session has to be
  threaded through every `DbClient` call the push makes (`updateAndGet`, `updateById`, `replaceOne`, `get`), which today
  have no session parameter, so the binding is the main change of `@phenylene/mongodb`. The capability uses
  `session.withTransaction` with `readConcern: "snapshot"` and **`writeConcern: { w: "majority" }`**: with `w: 1` an
  acknowledged batch can be rolled back by a failover, after the client recorded it as confirmed.
  - `withTransaction` **re-runs its callback** on transient errors (`TransientTransactionError`, write conflicts with
    concurrent pushes). The callback must therefore be idempotent: it re-reads the entities (and their locks) through
    the session on every run, recomputes the versioning and deduplication plans from what it read, and has no side
    effect outside the transaction (no VersionDiff publishing, no in-memory state). The executor's normalization
    (password encryption) runs once, before the callback, on the request data.
  - Locks. Inside a transaction, the `_PhenylMeta.locked` lock of every entity (taken in sorted (entityName, id)
    order, so two batches over overlapping entities cannot deadlock) is taken and released by writes of the same
    transaction: concurrent single-entity pushes that hold it make the batch's filtered update fail (retried with the
    existing backoff, then `notApplied`), and once committed no lock is left. If the commit fails with
    `UnknownTransactionCommitResult` (retried by the driver, then reported), either the whole transaction committed
    (locks set and released together) or none of it did (the locks were never visible), so no lock can be left held;
    the batch is answered `unknown`.
  - Standalone servers have no transactions. `startTransaction` is client-side only (it sends nothing), so it cannot
    detect them: the capability is decided from the server's `hello` response at connection (`setName` present: a
    replica set; `msg: "isdbgrid"`: a mongos) and re-checked when the topology changes; without it, `pushBatch` is
    refused (`notApplied`), never silently degraded. The Nix test setup already starts a single-node replica set
    (`modules/mongodb/test/scripts/init-mongodb.sh`, `--replSet`), but an external `MONGODB_URL` may be a standalone.
- **memory-db.** The equivalent is copy-on-write of the touched entities: the batch works on copies and swaps them in at
  the end, without an await between the swaps; an error before the swap writes nothing.
- **DbClients without the capability.** Today's manual rollback (`rollBack` restores the locked snapshot) is
  all-or-nothing only while the process does not crash between two entities, and a failed rollback can leave locks held
  (there is no stale-lock recovery today). Recommended: refuse `pushBatch` on such DbClients rather than offer a weaker
  guarantee under the same name.
- **Versioning (D12).** Unchanged per entity: each operation is still one version, and the result's `prevVersionId`
  keeps D12's intermediate value. The batch adds no cross-entity version.
- **Deduplication (ADR-0012).** Per entity and independently, on the snapshot read in the transaction, as today
  (`planDeduplicatedPush`): each entity's sub-push skips its already-applied prefix and the batch applies **the rest of
  every entity together, or nothing**. Atomicity is a property of each request's own writes, not of the history: a mix
  of entities reporting duplicates and entities applying their operations is legitimate and is not an error. It arises
  from ADR-0012's window (only the latest 100 versions keep their ids), from `resolveUnknown` on one entity, from
  `resume` pushing per entity after a restart, and from commits appended between two attempts. The server cannot tell
  these apart from anything else, so it reports each entity's `appliedOperationIds` / `duplicateOperationIds` and draws
  no conclusion. A sub-push that cannot be deduplicated (`refuse`) refuses the whole batch with ADR-0012's mark
  (`unknown`: it is no proof that the earlier operations were not applied), writing nothing.
- **Reads are not atomic.** Only the write is. VersionDiffs are published per entity after the commit, and pulls stay per
  entity, so another client can observe one entity of the batch updated and another not yet (a pull of A after the
  commit and of B before it, or VersionDiffs delivered in turn). An application that needs a consistent view of several
  entities must read them together (a query) or tolerate the intermediate view.
- **VersionDiffs** are published per entity after the batch is committed, as for single pushes, never from inside the
  (re-runnable) transaction callback.

### Client side

- **Queue.** The per-entity `KeyedQueue` needs a multi-key acquisition: the batch task starts when every entity's
  queue is free, and holds all of them (keys acquired in sorted order, as on the server). Per-entity operations on those
  entities wait for it.
- **Settling.** A success applies each entity's `PushCommandResult` through the existing sync-core transitions, in one
  write. `notApplied` keeps every entity's commits and records one error; `unknown` (timeout, unknown commit result)
  registers an unknown block on **every** entity of the batch, resolved together (a pull of one entity proves nothing
  about the others; a resend with ids, when the server deduplicates, resolves all of them). A stale result for one
  entity is handled per entity (follow-up pull), since the server applied it.
- **Lineage.** The batch is guarded like a transaction: an epoch change discards the whole response; a generation
  change of one entity discards that entity's part only, as today (the server did apply it).
- **Fallback.** No silent fallback to per-entity pushes: an application that asked for `"atomic"` gets `notApplied`
  (with a recognizable "unsupported" error) and decides itself whether to push per entity.
- **Restart.** The grouping of commits into a batch exists only in memory. After a restart, `resume` pushes per
  entity. Keeping the grouping across restarts needs a new LocalState field (a persisted-format change, ADR-0014),
  which is out of scope for a first version.

Open points to verify when this is implemented (from review):

- The assumption that a concurrent single-entity push fails and retries while a batch transaction holds that entity's lock must be tested against a real replica set: a non-transactional write normally waits for the transaction instead of failing.
- `withTransaction` retries for about 120 seconds in total. That budget must fit the client's request timeout (`requestTimeoutMs`, ADR-0009); otherwise the client can give up and mark the push `unknown` while the server is still retrying. Bound the retries on the server side or align the two.

### Risks and size

- Risks: MongoDB deployments without a replica set (refused, so atomic push is unavailable there); threading a session
  through `DbClient` (every call of the push path, and third-party DbClients); a non-idempotent transaction callback
  re-run by `withTransaction`; lock ordering and contention with single-entity pushes (bounded by the size cap);
  `unknown` now spanning several entities; entities with a wrapped `execution` cannot be batched; readers can still
  observe a batch half-way (reads are per entity); the HTTP and Lambda front ends must route and mark the new method
  correctly; the grouping does not survive a restart.
- Rough size: server (executor split, central-state `pushBatch`, Mongo / memory-db capability, HTTP routing) about
  1,500–2,000 lines with tests; client (multi-key queue, batch settle, unknown blocks across entities, outcomes,
  devtools) about 1,500 lines with tests; docs and migration. Several weeks of review-heavy work; the MongoDB part needs
  the replica-set test matrix (6.0 / 7.0 / 8.0 / 8.3 shells).

## Consequences

- Applications get one-notification, all-or-nothing local writes over several entities with the operations still
  being ordinary commits, so every sync rule (sync-core transitions, ids, dedup, conflicts, persistence) applies unchanged.
- A transaction gives no guarantee about the server. The docs say so wherever transactions are introduced.
- The server-side atomic push remains open; the local API does not need to change to add it.
