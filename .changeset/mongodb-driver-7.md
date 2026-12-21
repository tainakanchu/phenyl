---
"@phenylene/mongodb": major
---

Upgrade the MongoDB Node.js driver from 4.x to `^7.10.1` and require Node.js `>=20.19.0`.

- `connect()` options, `MongoDbConnection#collection` and `watch()` use the driver 7 types; `collection` is typed `Collection<PhenylMongoDocument>`.
- Connection options removed from the driver (`keepAlive`, `sslValidate`, `sslCA` and the other `ssl*` options, `useNewUrlParser`, `useUnifiedTopology`) make `connect()` reject with `MongoParseError`. Connection strings accept only lowercase `true` / `false` and no repeated options.
- `bson` is no longer a dependency; pass `ObjectId` from `mongodb` (bson 7).
- MONGODB-AWS authentication needs `@aws-sdk/credential-providers`.
- Fixed: `sort` by `id` now sorts by `_id`, and bracket paths in `sort` (`items[0].n`) are converted to dot notation; both used to leave the results unsorted.

Deploy this version before upgrading an Atlas cluster to MongoDB 8.0. See "`@phenylene/mongodb`: MongoDB ドライバの更新" in the migration guide (`docs/migration.md` in the repository) and ADR-0013.
