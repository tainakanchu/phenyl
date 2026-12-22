# @phenylene/mongodb

MongoDB client.

Requires Node.js `>=20.19.0` (MongoDB Node.js driver 7.x). Tested against MongoDB 6.0 / 7.0 / 8.0 / 8.3.

## usage
See [here](../rest-api/README.md) if you use phenylMongoDbClient on your server.

`connect(url, dbName, options?)`: `options` are the driver's `MongoClientOptions`.

```js
import { PhenylMongoDbClient, connect } from "@phenylene/mongodb"

const connection = await connect("mongodb://localhost:27017", "mydb")

const phenylMongoDbClient = new PhenylMongoDbClient(connection)

await phenylMongoDbClient.insertAndGet({ entityName: "user", value: { id: "user" } })
const user = await phenylMongoDbClient.get({ entityName: "user", id: "user" })
```

MongoDB Atlas (use the connection string Atlas shows as is):

```js
const connection = await connect(
  "mongodb+srv://<user>:<password>@cluster0.example.mongodb.net/?retryWrites=true&w=majority",
  "mydb",
  { appName: "my-app" }
)
```

Options removed from the driver (`keepAlive`, `sslValidate`, `sslCA` etc., `useNewUrlParser`, `useUnifiedTopology`), booleans other than `true` / `false` and repeated options in the connection string make `connect()` reject at startup. See [ADR-0013](../../docs/adr/0013-staged-mongodb-driver-upgrade.md).

## Transactions

`createEntityClient(connection).transaction(async (tx) => { ... })` runs reads and writes over several entities as one MongoDB transaction
(read concern `snapshot`, write concern `majority`). See [`@phenylene/central-state`](../central-state/README.md#transactions-over-several-entities-adr-0021)
for an example of a custom command and the rules for the callback, and [ADR-0021](../../docs/adr/0021-server-side-transactions.md).

```js
import { connect, createEntityClient } from "@phenylene/mongodb"

const connection = await connect("mongodb://localhost:27017/?replicaSet=rs0", "mydb")
const entityClient = createEntityClient(connection)

await entityClient.transaction(async (tx) => {
  await tx.updateById({ entityName: "account", id: "a", operation: { $inc: { balance: -10 } } })
  await tx.updateById({ entityName: "account", id: "b", operation: { $inc: { balance: 10 } } })
})
```

**MongoDB transactions need a replica set** (or a sharded cluster), also on development machines and in tests. MongoDB Atlas always is one. On a
standalone server `transaction` rejects before running the callback, and a push of several operations is not atomic: a crash can leave it half done
([what that means](../central-state/README.md#without-transactions)). A single node is enough:

```sh
mongod --dbpath ./data --replSet rs0
# once, in another terminal:
mongosh --eval "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'localhost:27017' }] })"
```

An existing standalone server is converted by restarting it on the same `--dbpath` with `--replSet rs0` and running `rs.initiate(...)` once. The
member's `host` must be reachable from the application under that name (otherwise, add `directConnection=true` to the connection string).

A commit whose answer is lost is sent again for up to 30 seconds. If its result is still unknown, `transaction` rejects with the driver's error,
marked `detail.writeResult: "unknown"`.

A custom `MongoDbConnection` (one not made by `connect()`) needs the optional `dbClient` (the `MongoClient`) for transactions, and for atomic pushes of several operations.

Such a push runs in a transaction too. If its server is killed at that moment, MongoDB keeps other writes of the entity waiting until it drops the transaction, after `transactionLifetimeLimitSeconds` (60 by default; up to about 90 s).
`collMod` and other changes of a collection wait for running pushes. A push of hundreds of operations can occasionally take several seconds.

A push that takes longer than `transactionLifetimeLimitSeconds` cannot be applied, however often it is sent. The default of 60 seconds is enough for roughly 20,000–35,000 operations in 60 seconds on the machines measured, fewer on a slower one
(10,000 took 9–24 s). `@phenylene/sync-client` sends all commits of an entity in one push and keeps them when it fails, so it sends the same push again, and **the entity stays stuck**. The error is `Cannot acquire lock`, with the reason
that the transaction was aborted. What to do:

- Raise the limit on the server: `db.adminCommand({ setParameter: 1, transactionLifetimeLimitSeconds: 300 })`. The stuck push then goes through. After a crash, writes also wait that much longer.
- Push more often, so that commits do not collect. Clients that work offline for long, or commit at each keystroke, are the ones to look at.

On a standalone server there is no such limit, but from about 1,000 operations a push takes 1.7–3 times as long as with 4.x.

## Atlas upgrade checklist

Details: [ADR-0013](../../docs/adr/0013-staged-mongodb-driver-upgrade.md) and [migration.md](../../docs/migration.md).

0. Find the current version of the Atlas cluster (the cluster card in the Atlas UI, or `db.version()` in mongosh) and which version reaches end of life (Atlas notification e-mail; 6.0 ended 2025-07-31, 7.0 ends 2027-08-31).
1. Deploy this driver upgrade first, before upgrading the Atlas cluster (MongoDB 8.0 needs driver 6.9 or later).
2. Node.js `>=20.19.0` is required by driver 7.x (this package). Prefer upgrading Node.js. If that is not possible before the cluster has to be upgraded, the driver 6.22 stage (commit `1cb8a8d`, ADR-0013 stage 2) also fully supports MongoDB 8.0 on Node.js `>=16.20.1`, but it is not a release: it lacks later fixes (e.g. sorting by `id` and bracket paths) and the connection-option contract tests.
3. Check the options passed to `connect()` and the connection strings (production, staging) for removed options.
4. Upgrade Atlas one major version at a time (6.0 → 7.0 → 8.0).
5. Smoke test on a staging cluster before each step.
