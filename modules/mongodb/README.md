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

## Atlas upgrade checklist

Details: [ADR-0013](../../docs/adr/0013-staged-mongodb-driver-upgrade.md) and [migration.md](../../docs/migration.md).

0. Find the current version of the Atlas cluster (the cluster card in the Atlas UI, or `db.version()` in mongosh) and which version reaches end of life (Atlas notification e-mail; 6.0 ended 2025-07-31, 7.0 ends 2027-08-31).
1. Deploy this driver upgrade first, before upgrading the Atlas cluster (MongoDB 8.0 needs driver 6.9 or later).
2. Node.js `>=20.19.0` is required by driver 7.x (this package). Prefer upgrading Node.js. If that is not possible before the cluster has to be upgraded, the driver 6.22 stage (commit `1cb8a8d`, ADR-0013 stage 2) also fully supports MongoDB 8.0 on Node.js `>=16.20.1`, but it is not a release: it lacks later fixes (e.g. sorting by `id` and bracket paths) and the connection-option contract tests.
3. Check the options passed to `connect()` and the connection strings (production, staging) for removed options.
4. Upgrade Atlas one major version at a time (6.0 → 7.0 → 8.0).
5. Smoke test on a staging cluster before each step.
