# ADR-0013: Upgrade the MongoDB Node.js driver from 4.17 to 7.10 in stages

- Status: Accepted
- Date: 2026-12-18

## Context

- `@phenyl/mongodb` depended on `mongodb ^4.0.0` (lock: 4.17.2) and `bson ^4.4.0`.
- MongoDB server major versions have an EOL, and on Atlas clusters must be upgraded in line with the EOL. With the 4.17 driver, the cluster cannot be upgraded to 8.0.
  Atlas end-of-support dates (MongoDB's lifecycle page): 6.0 on 2025-07-31 (already ended), 7.0 on 2027-08-31, 8.0 on 2029-10-31.
- Atlas major upgrades go one major at a time (6.0 → 7.0 → 8.0; no skipping. Atlas documentation "Upgrade Major MongoDB Version for a Cluster").
- Driver / server compatibility table (Compatibility in the MongoDB Node.js Driver documentation; retrieved 2026-12-18). ✓ = all features supported, ⊛ = works but some new features unsupported, – = not tested:

  | Driver | 9.0 | 8.0 | 7.0 | 6.0 | 5.0 | 4.4 | 4.2 |
  |---|---|---|---|---|---|---|---|
  | 7.6 – 7.10 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | – |
  | 7.3 – 7.5 | ⊛ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 6.9 – 7.2 | – | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 5.7 – 6.8 | – | ⊛ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 4.8 – 4.17 | – | – | ⊛ | ✓ | ✓ | ✓ | ✓ |

  So 4.17 partially supports 7.0, and 8.0 is not tested. **Official support for 8.0 starts at driver 6.9.**
- Driver 7.x requires Node.js `>=20.19.0` (6.x requires `>=16.20.1`). Phenyl's published packages have `engines.node >=20` (ADR-0006).
- The tests ran only on mongodb-ce 8.3.17 from the Nix flake (the latest series in nixpkgs 26.11), and had not been checked against 7.0 / 8.0, which Atlas runs.

## Decision

Upgrade the driver **one major per commit**, testing each stage against real 6.0 / 7.0 / 8.0 / 8.3 servers. Users can stop at any stage. The final state is **mongodb 7.10.1 (bson 7.4.0)**.

| Stage | Content | Commit |
|---|---|---|
| 0 | Dev shells for MongoDB 7.0.50 / 8.0.40 in the flake (`.#mongodb-7_0` / `.#mongodb-8_0`; nixpkgs' mongodb-ce overridden with the official binaries), `.#mongodb-8_3` (= default). Characterization tests for driver- and server-dependent behaviour, `test/driver-contract.test.ts` (id round trip, counts, distinguishing NotFound from a filter mismatch, duplicate key 11000, `$slice`, change streams, checking that the running mongod is the dev shell's) | `103d318` |
| 1 | 4.17.2 → **5.9.2**. Removed the direct dependency on `bson` and `@types/mongodb` (an empty stub); `ObjectId` is imported from `mongodb` (no bson separate from the driver's). The type of `MongoDbConnection#collection` becomes `Collection<PhenylMongoDocument>` (`_id?: string \| ObjectId`) | `e0db458` |
| 2 | → **6.22.0** (the lowest stage with official support for 8.0). sp2 update operations cast to `UpdateFilter` | `1cb8a8d` |
| 3 | → **7.10.1**. `engines.node` of `@phenyl/mongodb` set to `>=20.19.0` (other packages stay at `>=20`) | `006c238` |
| 4 | The CI mongodb job becomes a matrix over MongoDB series (Nix store cache per series). How to run each series documented in CONTRIBUTING | `8b87a84` |
| – | A dev shell for MongoDB 6.0.30 (Linux only; there is no macOS arm64 build) and a CI job, because clusters may still be on 6.0 during the migration | `8d1ab66` |

Test results (all 51 tests of `@phenyl/mongodb`; for 6.0, each commit of stages 1–3 was re-run afterwards in a worktree):

| Driver | 6.0.30 | 7.0.50 | 8.0.40 | 8.3.17 | Official 8.0 support |
|---|---|---|---|---|---|
| 4.17.2 | 51/51 | 51/51 | 51/51 | 51/51 | Not tested (–) |
| 5.9.2 | 51/51 | 51/51 | 51/51 | 51/51 | Partial (⊛) |
| 6.22.0 | 51/51 | 51/51 | 51/51 | 51/51 | ✓ |
| 7.10.1 | 51/51 | 51/51 | 51/51 | 51/51 | ✓ (9.0 also ✓) |

The table above records each stage at the time of its commit (51 tests then). Later, an id sort fix and added contract tests brought the count to 65, and 65/65 was confirmed with 7.10.1 on all of 6.0 / 7.0 / 8.0 / 8.3 (the connection-option contract tests are pinned to 7.10's behaviour, so they fail on the commits of earlier stages).

That 4.17 passes the tests on 8.0 / 8.3 means "it worked within the range Phenyl uses", not that it is a supported combination.

### What was checked for each major's changes

- 5.0: removal of the callback API, `Collection.insert/update/remove` etc. Phenyl uses only the Promise API and `insertOne` / `updateOne` etc., so no impact. Filter types are now derived from the collection's schema (`_id` defaults to ObjectId); only types were fixed.
- 6.0: the return value of `findOneAndX` (`includeResultMetadata` defaults to false). Phenyl is implemented with `updateOne` + `find`, so no impact.
  **Connection options deprecated in 5.x (`keepAlive`, `sslValidate`, `ssl*` such as `sslCA`) were removed, and passing them makes `connect()` reject with `MongoParseError`** (they are not ignored; see "Connection option behaviour at each stage" below). Parsing of connection strings also became stricter (booleans only `true` / `false`, no duplicated options).
  **In bson 6, ObjectId has an enumerable own property (`buffer`), so sp2's `normalizeQueryCondition` now wraps an ObjectId id in `{ $eq: ObjectId }`** (previously it was left bare). The matching documents are the same. The unit test expectations were updated, and an `$in` search mixing ObjectId and string ids was added to the characterization tests.
- 7.0: Node.js `>=20.19.0`; MONGODB-AWS authentication requires `@aws-sdk/credential-providers`, and explicit credentials in the URI etc. are not allowed; the default `batchSize` of `getMore` was removed; `useNewUrlParser` / `useUnifiedTopology` were removed (6.22 only warned, but **with 7.10 `connect()` rejects with `MongoParseError`**). No change to Phenyl's code was needed.
- The push lock (`updateAndGet` with a filter), distinguishing NotFound from a filter mismatch (BadRequest), write counts, `$push` + `$slice` on `_PhenylMeta.versions`, and the duplicate-key error code all gave the same characterization test results at every stage and on every series.

### Connection option behaviour at each stage (measured)

Behaviour when removed / deprecated options are passed in the `options` of `connect(url, dbName, options)` or in the connection string.
Checked by installing each driver (4.17.2 / 5.9.2 / 6.22.0 / 7.10.1) in a separate directory and running `new MongoClient(...)` + `connect()` + `ping` against MongoDB 8.0.40 (2026-12-18).
"Exception" means it is thrown when the `MongoClient` is created, and Phenyl's `connect()` rejects (the app fails at startup).
Types (`MongoClientOptions`): `keepAlive` / `sslValidate` / `ssl*` exist up to 5.9 and are gone in 6.x. `useNewUrlParser` / `useUnifiedTopology` are not in the types from 4.17 on. Passing any of them from JS, with `as any`, or via a variable that is not an object literal does not produce a type error. Connection strings are not type-checked.

| Option | 4.17 | 5.9 | 6.22 | 7.10 |
|---|---|---|---|---|
| `keepAlive` (options / URL) | Accepted | Warning | **Exception** `MongoParseError` | **Exception** |
| `sslValidate` (options / URL) | Accepted | Warning | **Exception** | **Exception** |
| `sslCA` / `sslCert` / `sslKey` / `sslCRL` (options) | Accepted (reads the file) | Warning | **Exception** | **Exception** |
| `sslPass` (options) | Warning | Warning | **Exception** | **Exception** |
| `useNewUrlParser` / `useUnifiedTopology` (options / URL) | Accepted | Accepted | Warning | **Exception** |
| `keepAliveInitialDelay` (options) | Accepted | Warning | Accepted | Accepted |
| `keepAliveInitialDelay` (URL) | Accepted | Warning | **Connection failure** (waits until the server selection timeout, then `MongoServerSelectionError`: `"options.keepAliveInitialDelay" property must be of type number`) | Same as left |
| URL booleans `retryWrites=1` / `yes` etc. | Warning (accepted as true) | Warning | **Exception** `MongoParseError` (only `true` / `false`) | **Exception** |
| URL boolean `retryWrites=TRUE` (upper case) | Accepted | Accepted | **Exception** | **Exception** |
| Duplicated URL options `w=majority&w=1`, `retryWrites=true&retryWrites=false`, `appName=a&appName=b` | First value used | Same as left | **Exception** `MongoInvalidArgumentError` (`cannot appear more than once`) | **Exception** |
| `ssl: false`, `tlsInsecure: false` (options), `tls=false`, `retryWrites=true&w=majority` (URL) | Accepted | Accepted | Accepted | Accepted |

"Warning" means it emits `process.emitWarning` (DeprecationWarning) and works.
The cases that throw on 7.10 (`keepAlive`, `sslValidate`, `ssl*`, `useNewUrlParser`, `useUnifiedTopology`, booleans, duplicates) are pinned by the characterization tests in `test/driver-contract.test.ts`.

**Before upgrading the driver, users should check the options they pass to `connect()` / `MongoClient` and the connection strings in environment variables and secrets.** For example:

```sh
grep -rnE "keepAlive|sslValidate|ssl(CA|Cert|Key|Pass|CRL)|useNewUrlParser|useUnifiedTopology" src/ config/
# Connection string (including the production / staging values): split the options one per line and check them
URL="$MONGODB_URL"
OPTS=$(printf '%s' "${URL#*\?}" | tr '&' '\n')
# 1) Removed options (case-insensitive)
printf '%s\n' "$OPTS" | grep -inE '^(keepAlive|keepAliveInitialDelay|sslValidate|useNewUrlParser|useUnifiedTopology)='
# 2) Booleans other than lower-case true / false (True, TRUE, 1, -1, yes, Y, etc.; an exception from 6.22 on)
printf '%s\n' "$OPTS" | grep -iE '=(true|false|-?1|0|[yntf]|yes|no)$' | grep -vE '=(true|false)$'
# 3) Duplicates of the same option (an exception from 6.22 on; keys are case-insensitive; repeated readPreferenceTags are legitimate and excluded)
printf '%s\n' "$OPTS" | cut -d= -f1 | tr 'A-Z' 'a-z' | grep -v '^readpreferencetags$' | sort | uniq -d
```

(`=1` / `=0` in 2) also match numeric options such as `w=1`, so check matching lines by eye. Atlas's default `?retryWrites=true&w=majority&appName=...` matches none of them.)

Replacements: remove `keepAlive` (always enabled); `sslValidate: false` → `tlsAllowInvalidCertificates: true`; `sslCA` → `tlsCAFile`; `sslCert` / `sslKey` → `tlsCertificateKeyFile`; `sslPass` → `tlsCertificateKeyFilePassword`; `sslCRL` → `tlsCRLFile`; remove `useNewUrlParser` / `useUnifiedTopology` (no effect since 4.0); pass `keepAliveInitialDelay` in options (as a number), not in the URL.

### Atlas upgrade procedure (recommended)

0. Check the current Atlas version ("Version" on the cluster card in the Atlas UI, or `db.version()` in `mongosh`). Check which version the deadline applies to (the one reaching EOL) in Atlas's notification email or on the lifecycles page (6.0 reaches EOL on 2025-07-31, 7.0 on 2027-08-31).
1. **Upgrade the driver first and deploy** (at least stage 2 = 6.9 or later; stage 3 = 7.10 recommended). 7.10 supports all of 6.0 / 7.0 / 8.0, so the same deployment keeps working before and after the Atlas upgrade.
2. Then upgrade Atlas one major at a time (from 6.0: 7.0 → 8.0; from 7.0: 8.0). Check on an Atlas staging cluster before each step.
3. **Do not upgrade Atlas to 8.0 while the driver is below 6.9** (8.0 is untested or only partially supported).

## Consequences

- `@phenyl/mongodb` exposes the driver's types: `MongoClientOptions` in `connect()`, `Collection` in `MongoDbConnection#collection`, and `ChangeStream` in `watch()`. A major driver upgrade is a breaking type change for users (`migration.md`). Whether to bump the major version of `@phenyl/mongodb` itself will be decided at release time.
- Only `@phenyl/mongodb` has `engines.node >=20.19.0`.
- It does not hold `bson` directly. Users who pass an `ObjectId` from the `bson` package must use the same major as the driver (7.x).
- CI has 4 jobs: MongoDB 6.0 / 7.0 / 8.0 / 8.3. 6.0 has already ended on Atlas, so it can be removed once users' clusters are on 7.0 or later. The job names changed, so if branch protection has the old name `test (@phenyl/mongodb, Nix)` as a required check, it needs updating.
- For a patch update of a series, rewrite the version and hash in `mongodbSeries` in `flake.nix` with the values from `https://downloads.mongodb.org/full.json` (CONTRIBUTING). The aarch64-linux / aarch64-darwin hashes are converted from the official sha256 and are not built in this repository's CI (x86_64-linux).
