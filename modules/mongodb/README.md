# @phenyl/mongodb

MongoDB client.

Requires Node.js `>=20.19.0` (MongoDB Node.js driver 7.x). Tested against MongoDB 6.0 / 7.0 / 8.0 / 8.3.

## usage
See [here](../rest-api/README.md) if you use phenylMongoDbClient on your server.

`connect(url, dbName, options?)`: `options` are the driver's `MongoClientOptions`.

```js
import { PhenylMongoDbClient, connect } from "@phenyl/mongodb"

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

1. Deploy this driver upgrade first, before upgrading the Atlas cluster (MongoDB 8.0 needs driver 6.9 or later).
2. Node.js `>=20.19.0` for driver 7.x. On an older Node.js, stay on the driver 6.22 stage (ADR-0013, stage 2).
3. Check the options passed to `connect()` and the connection strings (production, staging) for removed options.
4. Upgrade Atlas one major version at a time (6.0 → 7.0 → 8.0).
5. Smoke test on a staging cluster before each step.
