# Migration guide

The approach for migrating incrementally from the current Phenyl (v4.x, using `@phenyl/redux`).
**There are three breaking changes to the API and data formats, all in HTTP**: the HTTP status code in Phase 5 (success of insertOne / insertMulti goes from 200 → 201, D35; see "Phase 5" below),
rejecting with 400 requests whose query string values are not strings (repeated keys, etc.) (D45; see "Rejecting non-string query string values" below),
and rejecting with 400 updates / pushes on a `StandardUserDefinition` user Entity that write the password other than with `$set` (D48; see "Password encryption fixes" below). This is to be released as a major version (5.0.0).
In addition, the runtime requirements of the distributed artifacts change (ES2022 output, `engines.node >=20`; see "Distributed artifacts changed by the toolchain overhaul" below).
The shape of the distributed artifacts also changes (an ES modules build is added and every package has `exports`; the range of deep imports and the default import from Node.js ESM change; see "Both ES modules and CommonJS output" below).
In `@phenylene/mongodb`, the major version of the MongoDB Node.js driver goes from 4 → 7, and the exposed driver types and the runtime requirement (`engines.node >=20.19.0`) change (see "`@phenylene/mongodb`: MongoDB driver update" below).
Because of a security fix in `@phenylene/standards`, the storage location of the password for a (nested) `passwordPropName` containing `.` changes, and updates / pushes that write the password other than with `$set` are rejected with 400. The VersionDiff of `updateMulti` on a user Entity no longer includes the operation. Existing data may need to be checked and repaired (see "Password encryption fixes" below).

From 5.0.0, the packages will be published under the npm `@phenylene` scope (a rename from `@phenyl/*`; see "Package renames (npm scope)" below).

## Package renames (npm scope) (ADR-0019)

From 5.0.0, all packages will be published under the npm `@phenylene` scope, because the npm org of the `@phenyl` scope belongs to the upstream maintainers
and this repository cannot publish to it. Names keep their suffix as is (`@phenyl/<name>` → `@phenylene/<name>`).
The exception is the sync engine that does not use Redux, which was never published under `@phenyl`; it becomes `@phenylene/sync-client`
(to distinguish it from names of transports such as `http-client` / `websocket-client`).

| Old (up to 4.x) | New (from 5.0.0) | Notes |
|---|---|---|
| `@phenyl/api-explorer` | `@phenylene/api-explorer` | |
| `@phenyl/central-state` | `@phenylene/central-state` | |
| `@phenyl/express` | `@phenylene/express` | |
| `@phenyl/http-client` | `@phenylene/http-client` | |
| `@phenyl/http-rules` | `@phenylene/http-rules` | |
| `@phenyl/http-server` | `@phenylene/http-server` | |
| `@phenyl/interfaces` | `@phenylene/interfaces` | |
| `@phenyl/lambda-adapter` | `@phenylene/lambda-adapter` | |
| `@phenyl/memory-db` | `@phenylene/memory-db` | |
| `@phenyl/mongodb` | `@phenylene/mongodb` | |
| `@phenyl/redux` | `@phenylene/redux` | |
| `@phenyl/rest-api` | `@phenylene/rest-api` | |
| `@phenyl/standards` | `@phenylene/standards` | |
| `@phenyl/state` | `@phenylene/state` | |
| `@phenyl/utils` | `@phenylene/utils` | |
| `@phenyl/websocket-client` | `@phenylene/websocket-client` | |
| `@phenyl/websocket-server` | `@phenylene/websocket-server` | |
| (Unpublished. Name during development: `@phenyl/client`) | `@phenylene/sync-client` | New package. Subpath: `@phenylene/sync-client/in-memory` |
| (Unpublished. Name during development: `@phenyl/sync-core`) | `@phenylene/sync-core` | New package |
| (Unpublished. Name during development: `@phenyl/react`) | `@phenylene/react` | New package |
| (Unpublished. Name during development: `@phenyl/devtools`) | `@phenylene/devtools` | New package. Subpaths: `@phenylene/devtools/react` / `@phenylene/devtools/web` |
| `@phenyl/api-explorer-client` | (unchanged) | Frozen (see "Distributed artifacts changed by the toolchain overhaul" below). `@phenylene/api-explorer` depends on the already-published `@phenyl/api-explorer-client`, pinned to 4.2.0 |

- Migration: replace the package names in the `package.json` dependencies and in import / require, and install all packages at the same version.
  Do not mix `@phenyl/*` and `@phenylene/*` (`@phenylene/redux` and the others depend only on `@phenylene/*`, and are loaded as separate from the `@phenyl/*` types and classes).
  **Do not install both `@phenyl/*` (4.x) and `@phenylene/*` (5.x) in one app; migrate all packages at once.** For example, if you put `@phenyl/redux` and
  `@phenylene/redux` in the same store, both middlewares / reducers handle the same `phenyl/*` actions and the default storeKey `"phenyl"`,
  and the classes and the React context are each loaded twice.
  If you included `node_modules/@phenyl/*` in the files transformed by Babel / Metro, change it to `node_modules/@phenylene/*`.
- The version continues from 4.x as 5.0.0. The `@phenyl/*` packages on npm are not updated from this repository (their last version stays at 4.x).
- Runtime identifiers do not change. The storage format (`_PhenylMeta`), the HTTP / WebSocket wire, the Redux action types (`phenyl/...`)
  and the error `type` stay as before; it can communicate with 4.x servers and clients, and reads existing data as is.
- The `Symbol.for` keys (`"@phenyl/utils/markedServerErrorJSON/error"` in `@phenylene/utils`, and
  `"phenyl.reduxConnection"` / `"phenyl.reduxConnectRegistry"` / `"phenyl.reduxConnectAmbiguous"` in `@phenylene/redux`) were added in 5.0.0 and do not exist in 4.x.
  The strings are kept as they are after the scope change (because the CommonJS and ES modules copies of 5.x use the same keys).

## Policy

1. The data formats (LocalState, the HTTP protocol, MongoDB's `_PhenylMeta`) do not change until Phase 5. Changes to HTTP responses are limited to the table in "Phase 5" and the table in "Rejecting non-string query string values" (D45) (the storage format does not change).
2. The public API only gets additions. Removals and renames get a deprecation period.
3. Behavior changes are documented as "bug fixes" in `synchronization.md` and in the release notes (changesets and each package's `CHANGELOG.md` generated from them; `docs/release.md`).

## Distributed artifacts changed by the toolchain overhaul (ADR-0006)

The meaning of the public API and types does not change. What changes is the distributed JavaScript and the runtime requirements. **Because classes change from ES5 function-based classes to native classes, this is a breaking change for some users (table below). The next release is to be a major version.**

| Item | Old | New | Impact on users |
|---|---|---|---|
| Output JS | ES5 + CommonJS | **ES2022** + CommonJS and ES modules (see "Both ES modules and CommonJS output" below) | Environments that cannot run ES2022 (old browsers, old React Native / Hermes setups, etc.) need transpilation in the app. Include `node_modules/@phenylene/*` in the files transformed by Babel / Metro |
| Classes | Output as ES5 functions | **native `class`** | If an app that extends `StandardUserDefinition` / `PhenylRestApiClient` etc. is compiled with an ES5 target (TS `target: es5` or Babel's class transform), it fails with `Class constructor X cannot be invoked without 'new'`. Use an ES2015-or-later target for the app, or run `@phenylene/*` through the same transform as the app (it works if the base class also becomes an ES5 function) |
| `engines.node` | Not specified | **`>=20`** | Node 18 and earlier are not supported |
| Type definitions (`.d.ts`) | Generated with TS 4.3 | Generated with TS 7 | The content is the same (only notation such as `declare type` → `type`). `/// <reference types="node" />` is no longer emitted, so if you use the types of `http-server` etc., the consumer needs `@types/node` (it was effectively needed before too) |
| `@phenyl/api-explorer-client` | Built from source | **Frozen** (because of an unbuildable CRA; the already-published 4.2.0 is used as is) | `@phenylene/api-explorer` works as before (it serves 4.2.0's `build/index.html`) |

Class fields are emitted with `useDefineForClassFields: false`, keeping the same initialization order as the ES5 output.

## Both ES modules and CommonJS output (ADR-0018)

Every package has `exports`; `require` loads the CommonJS build (`lib/`) as before, and `import` (Node.js ES modules and bundlers) loads
the ES modules build (`lib/esm/`). Types are read from the declarations for each format. `main` / `types` do not change, so in environments that do not read `exports`
(TypeScript `moduleResolution: node10`, Metro with package exports disabled) resolution is the same as before.

| Item | Old | New | Impact on users |
|---|---|---|---|
| `exports` | Only `client` / `devtools` | **Every package** (`import` / `require` / a final `default` = CommonJS) | Packages that had no `exports` keep deep imports of `lib/*` (e.g. `@phenylene/redux/lib/middleware`). What is loaded is the CommonJS build (even with `import`). Other paths inside the package can no longer be resolved (`src/` etc. were never distributed). `require("@phenylene/x/lib")` as a directory can no longer be resolved either (use `@phenylene/x`). Because it is a pattern, `@phenylene/x/lib/esm/...` also resolves, but these are internal files of the ESM build and not public API. `pkgDir` from `@phenylene/api-explorer/lib/utils` can still be used (re-exported from `lib/package-dir.cjs`). Deep imports are not public API, so move anything that can be imported from the index to it |
| Default import from Node.js ESM (`http-client` / `http-server` / `rest-api` / `websocket-client` / `api-explorer`) | The `module.exports` object (the class on `.default`) | **The class itself** | Code that extracted it as `(await import("@phenylene/http-client")).default.default` or `X.default` drops the `.default`. Usage via CommonJS and bundlers does not change |
| `module` field | The CommonJS file | The ES modules build | Bundlers that read `module` rather than `exports` use the ES modules build |
| `client` / `react` / `redux` | CommonJS | The ES modules entry re-exports the CommonJS build | Even if `import` and `require` are mixed, there is only one engine, React context and set of error classes (`UnreadablePersistedStateError` etc.). Tree-shaking does not work even when loaded as ES modules |
| Other packages | CommonJS | A separately compiled ES modules build | Mixing `require` and `import` in the same process gives two copies. They hold no state, so behavior does not change, but `instanceof` checks on classes (e.g. `PhenylSessionClient`) may fail. Do not mix them. Note that `client` / `react` / `redux` load the CommonJS builds of their dependencies (`utils` / `sync-core` / `http-rules` / `interfaces`), while packages distributed as ESM (`http-client` / `websocket-client` / `devtools` etc.) load the ESM builds. An ESM app that `import`s both loads these dependencies twice, and the bundle gets larger (they hold no state, and the values passed between them work across the copies, so behavior does not change. ADR-0018) |
| `"sideEffects"` | `false` only in `devtools` | `false` in every package | Bundlers can drop unused modules |
| `types` / `browser` of `websocket-client` | Paths that do not exist (D15) | `lib/index.d.ts`, and `websocket.browser.js` of both outputs | TypeScript gets the types. The browser bundle uses the global `WebSocket` |

`@phenylene/sync-client/in-memory` of `client` and `@phenylene/devtools/react` / `@phenylene/devtools/web` of `devtools` can be used as before
(the root shims are also kept).

## `@phenylene/mongodb`: MongoDB driver update (ADR-0013)

The storage format (handling of `_id`, `_PhenylMeta`) and the behavior as a DbClient do not change (the same tests pass on MongoDB 6.0 / 7.0 / 8.0 / 8.3). What changes is the dependencies and the driver types that `@phenylene/mongodb` exposes.

| Item | Old | New | Impact on users |
|---|---|---|---|
| `mongodb` (driver) | `^4.0.0` (4.17.2) | **`^7.10.1`** | `MongoClientOptions` of `connect()`, `Collection` of `MongoDbConnection#collection` and `ChangeStream` of `watch()` become driver 7 types. **Removed options are not ignored: `connect()` rejects with `MongoParseError` (the app crashes on startup; in JS or with `as any` there is no type warning either)**: from 6.22, `keepAlive`, `sslValidate`, `sslCA` / `sslCert` / `sslKey` / `sslPass` / `sslCRL` (in both options and the connection string); from 7.10, `useNewUrlParser`, `useUnifiedTopology` (only a warning in 6.22). Before deploying, grep the options passed to `connect()` and the connection strings, and remove or replace them (the table of behavior at each stage, grep examples and replacements are in ADR-0013 "Connection option behaviour at each stage"). If the app itself also depends on `mongodb`, align it to 7.x |
| `bson` | `^4.4.0` | **Not a dependency** (`ObjectId` uses the driver's re-export) | If the app passes a `bson` `ObjectId` to `@phenylene/mongodb`, use bson 7.x (the same major as the driver). Importing it from `mongodb` is the safe way |
| `@types/mongodb` | `^4.0.0` (devDependency, an empty stub) | Removed | None |
| Type of `MongoDbConnection#collection` | `Collection` (= `Collection<Document>`) | `Collection<PhenylMongoDocument>` (`_id?: string \| ObjectId`) | Filtering by a string `_id` is not a type error |
| `engines.node` (`@phenylene/mongodb` only) | `>=20` | **`>=20.19.0`** (requirement of driver 7) | Node 20.0–20.18 are not supported |
| Connection string (from driver 6) | Booleans accepted `1` / `yes` / `TRUE` etc. (`1` / `yes` with a warning), and a repeated option took the first value | Booleans are only lowercase `true` / `false` (`?retryWrites=1` and `?retryWrites=TRUE` are `MongoParseError`). Duplicate options (`?w=majority&w=1`, `?appName=a&appName=b`) are `MongoInvalidArgumentError`. In both cases `connect()` rejects when the `MongoClient` is created, and the app fails on startup. `?keepAliveInitialDelay=1000` fails to connect after waiting until the server selection timeout (30 seconds by default) (pass it as a number in options) | Check the production and staging connection strings (the `mongodb+srv://...?retryWrites=true&w=majority` issued by Atlas is fine as is) |
| `id` in `sort` of `find` / `findOne` (bug fix; unrelated to the driver) | `id` was not converted to the stored `_id`, so it sorted by a nonexistent field = **no sorting** (natural order) | Sorts by `_id` (`{ id: -1 }` is descending id. Key order = priority is kept) | If you used `sort: { id: ... }`, the order of results and the range obtained with `skip` / `limit` change. If ObjectId ids and string ids are mixed, MongoDB's type order applies (strings before ObjectId) |
| A bracket-notation path (`items[0].n` etc.) in `sort` of `find` / `findOne` (bug fix; unrelated to the driver) | Unlike `where`, it was not converted to dot notation, giving **no sorting** (natural order) | Converted to `items.0.n` and sorted | If you used a bracket-notation `sort`, the order of results and the range obtained with `skip` / `limit` change |
| MONGODB-AWS authentication | Credentials could be passed in the URI / options | `@aws-sdk/credential-providers` is required; credentials are obtained from the AWS SDK | Only if you use Atlas's AWS IAM authentication. Add `@aws-sdk/credential-providers` and reduce the URI to just `?authMechanism=MONGODB-AWS` |

**Deploy driver 6.9 or later (this update) before upgrading Atlas to 8.0.** 7.10 supports MongoDB 6.0 / 7.0 / 8.0, so after deploying you can upgrade Atlas one major at a time. For each stage if you stop partway (5.9 / 6.22 / 7.10), see ADR-0013.

## Behavior changes in Phase 1 (bug fixes)

The `@phenylene/redux` middleware now uses `@phenylene/sync-core`, and the following behaviors change.
Most of them previously caused data loss, double application, or permanent divergence from the server. The action format, the shape of LocalState and the HTTP protocol do not change.
For details and the tests they are based on, see `synchronization.md` (§4, §7).

### Changes in synchronization results

| Case | Old behavior | New behavior |
|---|---|---|
| After a commit made during a push, the server returned the whole Entity | Operations committed later are lost | Operations committed later remain as unconfirmed |
| On pull, the server returned the whole Entity | All unconfirmed commits are lost | Unconfirmed commits are reapplied on the new origin |
| Applying a `patch` (VersionDiff) | Only the versionId advances and the operation is not applied (cannot be recovered by later pulls) | Applied only if it has an operation and prevVersionId matches. Otherwise ignored (the versionId does not advance) |
| `patch` to an Entity that is not followed | reject | Resolves as a no-op |
| The versionId had advanced by a pull etc. after the push was sent (stale) | Double application to the origin | Removes the confirmed commits and leaves the origin unchanged. Pulls within the same dispatch before resolving |
| Order of reflection after a stale push | — | The pull is done first, and the commit removal and the pull result are reflected in a single assign (operations do not temporarily disappear from view). The push's tag remains in `network.requests` during the pull too. If the pull fails, only the commit removal is reflected and the error is recorded with the push's tag (head does not have that operation until the next successful pull) |
| Old pull response (the versionId advanced after sending) | The versionId rolls back | Not applied |
| A commit during the sending of a pushAndCommit | That commit is lost | Kept |

### Serialization of requests (timing changes)

| Case | Old behavior | New behavior |
|---|---|---|
| push / commitAndPush / pushAndCommit / repush / pull / delete to the same Entity | Sent concurrently | Serialized (starts after the previous request and its follow-up pull finish). Requests for different Entities stay concurrent |
| Tag of a waiting request | Put in `network.requests` at dispatch | Put in when execution starts (only commitAndPush at dispatch) |
| `until` of `push` | Counted against the commits at dispatch | Counted against the commits when execution starts |
| A commit already sent by a preceding request | May be sent again | Not sent (no request is made if there is nothing to send) |
| A request that never gets a response | Does not affect other requests | **Head-of-line blocking**: all subsequent requests for that Entity wait. The middleware has no timeout, so make the client (Transport) time out |
| An operation that was unfollowed / logged out while waiting | — | Resolves without a request. The resolved value is the original action for `push`, and `phenyl/assign` for the others (inconsistent, but kept as is) |

### Lineage (generation) rules

| Case | Old behavior | New behavior |
|---|---|---|
| A response after `follow` / `followAll` / `setSession` / `login` (with a user. From Phase 6, the user's Entity being sent is not replaced, so it is excluded) / `unfollow` / a successful `delete` / `logout` / `phenyl/reset` occurred while a push was being sent | Applied to the new state (may mistake a new commit with the same content as confirmed and remove it; the Entity of a logged-out user comes back, etc.) | Discarded. No commit confirmation or removal, no origin update and no follow-up pull; only the tag is removed |
| The push fails after the above | Records error / `isOnline: false` / unreachedCommits (an entry for a nonexistent Entity remains) | Records nothing (only the tag is removed) |
| A pull response after the above | May be applied | Discarded |
| A delete fails after logout / re-follow | Records the error | Does not record it |
| `phenyl/replace` | — | Does not change the generation (so that confirmations are not lost when restoring brings back the same commits) |

### unreachedCommits / repush

| Case | Old behavior | New behavior |
|---|---|---|
| Successful `unfollow` / `delete` | The entry remains | That Entity's entries are removed (`$pull` is added to the assign payload only if there are any) |
| An entry whose Entity does not exist on repush | Rejects at the first entry, never reaching the later entries | Removes that entry and continues with the rest |
| An entry with no commits to send on repush | Sends a push with `operations: []` | Removed without sending |

### Other

| Case | Old behavior | New behavior |
|---|---|---|
| `pushAndCommit` to an Entity that is not followed | Rejects, and the tag remains in `network.requests` | Rejects (the tag does not remain) |

### What to check in applications

- If you have code that relies on "the versionId advanced" after receiving a `patch`, review it (the old behavior was incorrect). If needed, pull after the patch.
- Dispatches such as push / pull may start and resolve later than before (serialization, the pull after a stale push). If you use `network.requests` to display "sending", note that waiting requests are not included (except commitAndPush).
- In environments without a client timeout, a single unanswered request stops synchronization of the same Entity. Set a timeout on the Transport.
- If you re-`follow` the same Entity while sending, the result of that send is not reflected in LocalState (it has been applied on the server). Treat the refetched data as authoritative.
- The shape of LocalState does not change, so state persisted with redux-persist etc. can be loaded as is (Phase 2 adds the optional `commitIds`, but states without it can also be loaded).

## Phase 2: extracting the sync engine (no behavior changes)

- The synchronization logic that the `@phenylene/redux` middleware had was moved to `SyncEngine` in the new package `@phenylene/sync-client`
  (`architecture.md` §3). The dispatch return values, the action format, the LocalState format and the timing do not change.
- The public API of `@phenylene/redux` (the exports of `index.ts`) does not change. `LocalStateUpdater` / `LocalStateFinder` are now
  re-exports from `@phenylene/sync-client`, and `@phenylene/redux` depends on `@phenylene/sync-client`.
- Note on deep imports: `@phenylene/redux/lib/keyed-queue`, `lib/sync-core-adapter` and `lib/utils` are gone
  (internal modules. `lib/local-state-updater`, `lib/local-state-finder` and `lib/middleware` remain).
- Note on deep imports (`MiddlewareHandler` from `@phenylene/redux/lib/middleware`): `MiddlewareHandler` is not exported from the index,
  so you are affected only if you deep-import and use it.
  - The return type of each method was widened to `Promise<AnyAction>` (the values are as before).
  - The private members (`pushNow`, `runPush`, `generations` etc.) moved to `SyncEngine` and are not on the handler.
  - Internal writes no longer go through the handler's `assignToState` / `resetState` / `sessionId` (the engine dispatches directly to `next`).
    Overrides or spies in subclasses can only observe calls made directly from the application.
- `createInitialState` moved to `@phenylene/sync-client`, and `@phenylene/redux` re-exports it (the `@phenylene/redux` export and imports from `lib/reducer` can be used as before).
- `@phenylene/sync-core` and `fast-deep-equal` are no longer runtime dependencies of `@phenylene/redux` (they are used via `@phenylene/sync-client`).
- New API: `createClient` / `createLocalStore` in `@phenylene/sync-client` (a front-end that does not use Redux; it uses the same `SyncEngine`).
  For usage see `modules/client/README.md`; for the design, `architecture.md` §4–§5 and ADR-0008.

## Phase 2: client-internal operation IDs (ADR-0007)

LocalState gets **additions-only** changes. The format of the wire (`PushCommand`) and Redux actions does not change.

| Item | Change |
|---|---|
| `LocalEntityInfo.commitIds?: string[]` | IDs generated by the client for each commit (same length and order as `commits`). Added by commit / commitAndPush and removed when a push is confirmed. Absent right after follow (if commits is empty, absent and `[]` are treated the same) |
| `UnreachedCommit.commitIds?: string[]` | IDs of the commits that did not arrive due to NetworkFailed. `commitCount` remains for compatibility (the number of those IDs) |
| `createOperationId` of `createClient` / `SyncEngine` / `createRedux` / `createMiddleware` | The ID generator function (by default `crypto.randomUUID()`; if unavailable, `crypto.getRandomValues()`; if that is also unavailable, time + counter + `Math.random()`) |

- **State persisted by an old version (without `commitIds`) can be read as is.** The engine fills in IDs starting with `"legacy-"` for commits without an ID
  (when sending a push / repush, and persisted at commit), and comparisons involving legacy IDs are done by deep equal as before. unreachedCommits entries without `commitIds` are handled by count as before.
- **Downgrading from new → old**: the old version ignores `commitIds` but changes `commits` while leaving them in place. If the length changes, the new version
  reassigns legacy IDs. In that case, unreachedCommits entries with IDs cannot find their commits by ID, so they are sent from the start by count (`commitCount`)
  (an entry is never dropped without being sent. Because it is count-based, as with the old behavior, commits that did not fail may be sent).
  A change that breaks the alignment while keeping the length (committing after the old version's `LocalStateUpdater.revert`, etc.) cannot be detected by length.
  If it contradicts a push being sent or confirmed IDs (the same ID is attached to a different operation), the IDs of that state are not trusted and deep equal is used again, but if no contradiction is observed,
  an ID may remain pointing to a different commit. To bring a downgraded state back to the new version, either empty the commits with a push before going back, or remove `commitIds`.
- **The output of `LocalStateUpdater.commit` / `revert` (public API) gains a `commitIds` key** (an additions-only change. The existing keys and values do not change).
  With `P` = `"entities.<entityName>.<id>"`, it is one of the following depending on whether that Entity's `commitIds` are consistent (present and the same length as `commits`, including `[]`):
  - If consistent (an Entity committed by the engine, etc.):
    - `commit`: `"P.commitIds": "legacy-<random>"` is added to `$push`
      (`{ $push: { "P.commits": op, "P.commitIds": "legacy-…" }, $set: { "P.head": … } }`). The ID is newly generated on each call
      (the output differs every time even for the same input. It is generated with the default generator function, not the `createOperationId` option).
    - `revert`: `"P.commitIds": [...]` (the array with the ID at the same position as the removed commit removed) is added to `$set`
      (`{ $set: { "P.commits": …, "P.head": …, "P.commitIds": … } }`).
  - If absent or of a different length (an Entity that has not been committed right after follow, state written by an old version, etc.):
    `$unset: { "P.commitIds": "" }` is added (alongside `$push` / `$set` for `commit`, and `$set` for `revert`).
  Consistent IDs stay consistent, and inconsistent IDs are not kept (previously, `revert` → `commit` restored only the length and left misaligned IDs. ID review N1(a)).
  The ID from `commit` is a legacy ID (starting with `"legacy-"`), used neither for confirmation nor for the "different operation" check, and matched by deep equal as before
  (it is not put in the confirmed ID registry either, so that commit itself may be resent after F1. The same as before IDs were introduced).
  The IDs of other commits are kept, so even if you commit / revert with the public API after the write of a push response did not land (F1), confirmed commits are
  removed by ID and not resent (ID-F1. Previously `$unset` dropped the IDs, causing a resend and double application).
  Commits whose IDs were dropped become targets of the legacy ID filling above and are matched by deep equal as before. The output of other functions does not change
  (`follow` / `followAll` / `setSession` / `synchronize` replace the whole Entity info, so `commitIds` does not remain. `rebase` / `patch` do not change commits).
  Tests and code that compare operations for exact equality need to be adjusted for this added key.
- If the app changes commits directly with `phenyl/assign` / `phenyl/replace` etc., update `commitIds` accordingly or remove it.
  A change that breaks the alignment while keeping the length cannot be detected by length, but if a sent or confirmed operation with a matching ID differs from the commit's operation
  (not equal by any of reference equality, deep equal, or deep equal between JSON copies), the IDs of that state are not trusted and nothing is confirmed by ID
  (it falls back to matching by deep equal. A commit that was not sent is never discarded as confirmed).
- A JSON copy of LocalState (redux-persist etc., `phenyl/replace` with `JSON.parse(JSON.stringify(state))`) can be used with the IDs kept.
  Even if operations containing `undefined` values or Dates change through a JSON copy, they are treated as operations with the same ID (confirmed commits are not resent).
- Rewriting or undoing the commits of an Entity while its push is being sent is not supported (double application and loss can occur. The same as before IDs were introduced.
  docs/synchronization.md §7).
- Behavior changes:

| Case | Old behavior | New behavior |
|---|---|---|
| Re-following during a send, committing an operation with the same content, and then an old response being passed to sync-core | Could be mistaken for confirmed (the engine discarded it by the lineage rules) | Not mistaken, because the IDs differ (the lineage rules are kept too) |
| `phenyl/reset` → `phenyl/replace(saved state)` while a push is being sent (N3) | The restored commits are resent in the next push and applied twice | Removed without sending, then pulled (applied only once on the server) |
| A push after the write of a push response did not land (F1) | The remaining commits are resent and applied twice | Commits committed by the engine (with trusted IDs) are removed without sending and then pulled (as long as the remaining commits have those IDs. Engine operations, the public `LocalStateUpdater.commit` / `revert`, and JSON copies keep the IDs). Commits with legacy IDs (commits added with the public `LocalStateUpdater.commit`, state written by an old version), cases where the app rewrote commits / `commitIds` and the IDs were dropped, and after an app restart, are resent as before |
| Re-follow (follow / followAll / the user of setSession / login) | unreachedCommits remain, and repush sends unrelated commits | That Entity's entries are removed (`$pull` is added to the payload only if there are any). From Phase 6, setSession / login does not remove them if the user's Entity has commits (when the user's Entity has commits, ADR-0014 "session": the commits are kept, and while sending etc. neither the info nor the lineage changes) |
| unreachedCommits after two consecutive failures | Entries of the same shape `[{commitCount: 1}, {commitCount: 1}]` (both disappear on the first repush) | A separate entry per commit (different `commitIds`). A repush removes only its own entry |
| repush after a partial push (`until`) | Sends `commitCount` commits from the start (may send commits that did not fail) | Sends only the commits that have the entry's IDs (the prefix up to its last commit) |

- The confirmed ID registry (the N3 / F1 fixes above) is in memory only and becomes empty when the app restarts (double application across restarts is handled in Phase 6, like H7).
  It is kept per Entity, and the IDs of the push being added and the IDs remaining in that Entity's commits are not evicted. The number of Entities is up to 1000 by default,
  and the Entity with the oldest record is forgotten first (Entities being added and Entities with commits are not forgotten).
- A malformed push response (`hasEntity: 1` without `entity`, etc.) is treated as unknown whether it was applied (an `InvalidData` error is recorded with the tag, and the commits are kept).
  If you implement your own `SyncTransport.push`, resolve means "the server applied it" (reject if it did not apply it).
- If the tag was already gone when writing the push response (it was replaced with `phenyl/replace` while sending), an exception during the write is recorded in `state.error` with the tag
  (previously the push rejected as if the write had landed). Because it is not known whether it landed, the `message` starts with `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`
  (exported from `@phenylene/sync-client` and `@phenylene/redux/middleware`), followed by the message of the writer's exception. The push itself has already been applied on the server, so
  do not re-commit because of this error (if unconfirmed commits remain, `push`). Across a logout / reset, the push rejects as before.
- The "Push succeeded, but the follow-up pull failed" error recorded when the removal pull fails is cleared when a push with the same tag for the same Entity is applied (previously it remained).

### Notes for releasing

- `@phenylene/redux` depends on `@phenylene/sync-client` (`@phenylene/sync-client` depends on `@phenylene/sync-core`). In 5.0.0,
  all packages, including `@phenylene/sync-client` / `@phenylene/sync-core` which are published for the first time, are published together as 5.0.0 (all of `@phenylene/*`
  are new packages on npm. ADR-0019). All packages are in one Changesets `fixed` group, so
  `pnpm release` always publishes all packages with the same version (ADR-0017, `docs/release.md`).
- Before publishing, run `pnpm clean` and then build (`pnpm release` does this). `tsc` does not delete the output corresponding to deleted sources,
  so otherwise the old `keyed-queue.js`, `utils.js` and `sync-core-adapter.js` would remain in `modules/redux/lib` and be published.

## Phase 2: request timeouts and "unknown" results (ADR-0009)

The opt-in `requestTimeoutMs` (`createClient` / `SyncEngine` / `createRedux`) was added. If not specified, no timer is used.
However, the following changes alter the behavior **even on the default path (without `requestTimeoutMs`)**.

| Case | Old behavior | New behavior |
|---|---|---|
| The same Entity is re-followed while a delete is being sent, and then the delete succeeds in time | Unfollows on the success response (losing the commits made after re-following) | **Does not unfollow** (unfollows only if the lineage is the same as when it was sent. The same lineage rules as for push responses). As a result, an Entity already deleted on the server remains followed (a ghost). It remains until the app unfollows it, and the next push / pull fails with `NotFound`. If you re-follow after a delete, check whether it exists on the server, or unfollow on `NotFound` |
| A push in time (push / commitAndPush / pushAndCommit / repush) failed with an error that the server marked with `detail.writeResult: "unknown"` (on a new server: a write whose answer was lost, a push that stopped halfway on a database without transactions, a throw after execution) | Records the error, and the commits can be pushed again (applied twice if the server had applied it) | **Unknown result**: records an error with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` (`InvalidData`; `isPushResultUnknownError`), keeps the commits, but rejects pushes of that Entity (a rejected push also records an error with the same prefix). Not put in `unreachedCommits`. The operation of a pushAndCommit is not committed. Checks immediately with a pull, and if the versionId at sending is returned, unblocks and treats it as a failure. If that does not resolve it, it is resolved by a later pull, `resolveUnknown`, or re-following (if the client was behind when sending, a pull cannot resolve it, and `resolveUnknown` or re-following is needed). The app does not re-commit |
| A push in time failed with an unmarked `InternalServer` (old server) | Same as above | Likewise checked with a pull as an unknown result (if the versionId is still the one at sending, it is treated as a failure and can be pushed again. If the client was behind, it cannot be checked, and `resolveUnknown` or re-following is needed) |
| A push in time failed with an `InternalServer` marked `"notApplied"` (on a new server: a push that the database refused, a `TypeError` in authorize, etc.) | Records the error and can be pushed again | Unchanged (a failure; can be pushed again) |
| A delete in time failed with the `"unknown"` mark or an unmarked `InternalServer` | Records the error | Recorded as an unknown delete result (`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`), and pushes of that Entity are rejected. Checked with a pull (on `NotFound`, unfollowed as deleted; if the Entity exists, unblocked as a failure regardless of the versionId) |
| A malformed push response | Records an error (`InvalidData`), but the commits could be pushed again | Blocked as an unknown result and checked with a pull |
| (With `requestTimeoutMs`) the late response of a timed-out push / delete is a server error that does not indicate the result | Treated as the result being known, and unblocked | Stays unknown (the block remains). Then checked with a pull |
| Clearing the unknown-result error | Decided only by the last tag of the record that blocked first (with multiple records, rejection errors could remain) | Decided by the tag of the latest unknown-result error per Entity, and cleared when nothing blocks that Entity any more. Also decided after the response of a push handled in time, after unblocking by a pull, and after follow / followAll (e.g. after a delete of an id that is not followed times out, following it and pushing successfully clears the delete's unknown-result error) |
| A delete of an id that is not followed times out, and the late response is a client-side failure | Not recorded | Records an unknown-result error (the same as a failure in time) |
| Server (`@phenylene/rest-api` / `@phenylene/central-state`): the error of a failed request | No mark | Adds `detail.writeResult` (`"notApplied"` / `"unknown"`) (type and message are unchanged. ADR-0009 "Server markers and InternalServer"). A push of which it is not known whether it was written is `InternalServer` with `"unknown"` (see "Push without a permanent lock"). If `wrapExecution` failed without calling the execution, `"notApplied"`. For methods other than push / delete, a `"notApplied"` mark on an execution error is not trusted (`"unknown"`). If a push's `wrapExecution` called the execution of another method (`updateById` etc.), the mark of that call is not trusted either |
| Server (`@phenylene/rest-api`): payload of an error response | The thrown error instance (`PhenylRestApiDirectClient` rethrew the same instance) | A marked plain object in wire format (`markedServerErrorJSON`). The thrown error is not marked (`createServerError` sets `ok` / `at` / `type` / `toJSON` as before). What the direct client (`ServerLogic.restApiClient`, `createDirectClient`) throws is a marked copy of the same class as the original error (`instanceof` holds) with its own properties (`code` etc.) (not the same instance. `errorOfResponsePayload`). Limitations of the copy: `stack` keeps the original value as is. Methods and getters that touch `#private` fields throw on the copy, and `Error.isError` / `util.types.isNativeError` are false. Host errors with internal slots such as `DOMException` cannot be copied, so an `Error` created from the payload is thrown. Over HTTP, as before, an `Error` created from the payload |
| Server (`@phenylene/rest-api`): the `wrapExecution` of a push / delete failed without waiting for the execution (the execution is still running) | Returns an error response immediately | **Does not respond until the execution finishes** (answering before it finishes would let the checking pull arrive before the write, causing double application). A `wrapExecution` that implements a timeout cannot make the response earlier with that timeout. Other methods (reads, writes such as updateById / insertOne, custom query / command) answer immediately as before (writes with `"unknown"`) |
| Server (`@phenylene/rest-api`): `versionDiffPublisher.publishVersionDiff` threw (or rejected) after the request was executed | Keeps the type of the thrown error (a plain `Error` becomes `BadRequest`; the client reads it as "not applied", resends it and applies it twice) | The request succeeds (the failure is logged) |
| Server: lock contention with a DbClient that returns `NotFound` on a filter mismatch (former memory-db / mongodb, custom DbClients) | The contending push fails immediately with `NotFound` | Checks existence with `dbClient.get`, and if it exists, retries as lock contention |

Combined with a new server, the behavior changes on the default path are limited to cases where the server marked `"unknown"` (and malformed responses).
Checking with a pull can resolve only when the versionId the client based the push on was the server's latest (when the versionId at sending is returned).
If the client was behind (another client had written first), it cannot be checked, and it can be resolved only by `resolveUnknown` or re-following.
With a DbClient configured to send reads to secondaries (mongodb's `readPreference: "secondary"` etc.), the checking pull may return stale data and
judge an applied push as "not applied" (double application). Use checking pulls with a configuration that reads from the primary.
An unmarked `InternalServer` from an old server is checked with a pull (if the versionId has moved due to another client's write, it stays unknown; the safe side).
The meaning of `isServerError` does not change. The record of blocks is only in the process's memory and is cleared when the app restarts.

Additional APIs (existing return values do not change):

- `@phenylene/sync-client`: `pushWithOutcome` / `commitAndPushWithOutcome` / `pushAndCommitWithOutcome` / `deleteWithOutcome` / `loginWithOutcome`
  (`OperationOutcome`: `confirmed` / `failed` / `unknown` / `nothing`. `modules/client/README.md`). `SyncEngine.trackOutcome` / `takeOutcome`.
  The dispatch return value of `@phenylene/redux` is an action as before.
- `@phenylene/sync-client`: `resolveUnknown({ entityName, id }, "retry" | "discard")` (an explicit exit from an unknown result), `isNotAppliedError` / `writeResultOf`.
- `@phenylene/redux`: a new action type `phenyl/resolveUnknown` (`ActionCreator#resolveUnknown`. Additions only at runtime. `ResolveUnknownAction` was
  added to the `ActionWithTypeMap` / `GeneralAction` unions of `@phenylene/interfaces`. At the type level, app code that switches exhaustively on the action type
  (checking exhaustiveness with `never`) may fail type checking until it handles this type).
- `@phenylene/utils`: `markWriteResult` / `markedServerErrorJSON` / `writeResultOf`.
- `@phenylene/react`: `usePush(name, id)` / `useDelete(name, id)` / `useResolveUnknown(name, id)` (also included in the return value of `createPhenylHooks`). Requires the same release of `@phenylene/sync-client`
  (published with the same version through the Changesets `fixed` group).
- Distributed artifacts: so that `@phenylene/sync-client/in-memory` can also be resolved by resolution that does not read package exports (TypeScript `moduleResolution: node`, Metro without package exports),
  `in-memory.js` / `in-memory.d.ts` were added directly under the package. The `./test/*` export, which pointed to files that are not published, was removed.

## Phase 3: a client that keeps its state in a Redux store (additions only)

Added to `@phenylene/redux`: `createReduxPhenylClient(store, { storeKey })` / `createRedux(...).connect(store)` (ADR-0011),
`ActionCreator.patch`, `MiddlewareHandler.trackOutcome` / `takeOutcome`; and `createEntityHandles` to `@phenylene/sync-client`.
The existing action format, dispatch return values, LocalState and reducer do not change. The phenyl middleware responds to the internal action `phenyl/@@connect`
(it does not pass it to `next`), but this action is dispatched only when a client is created. For usage see "Incremental migration from Redux" below.

## Phase 4: React Hooks (`@phenylene/react`)

A new package. The behavior of existing packages does not change. For usage see `modules/react/README.md`; for the design, `architecture.md` §6 and ADR-0010.

### New usage (`createClient`)

```tsx
const client = createClient<TypeMap>({ transport })
export const { PhenylProvider, useEntity, useQuery } = createPhenylHooks<TypeMap, PhenylClient<TypeMap>>()
// useEntity('user', id) etc. under <PhenylProvider client={client}>
```

### Incremental migration from Redux

Migrate screen by screen while keeping the Redux store as the state holder and using Hooks alongside it (`createReduxPhenylClient` from Phase 3, ADR-0011).
The existing actions, reducer and LocalState do not change, so the app works in the middle of each step.

1. **Create a Redux-backed client and add `PhenylProvider`.** The middleware and reducer stay as they are.

   ```tsx
   import { createRedux, ReduxPhenylClient } from "@phenylene/redux";
   import { createPhenylHooks } from "@phenylene/react";

   const phenylRedux = createRedux<TypeMap>({ client: httpClient }); // storeKey defaults to "phenyl"
   const store = createStore(
     combineReducers({ phenyl: phenylRedux.reducer, ...otherReducers }),
     applyMiddleware(thunk, phenylRedux.middleware)
   );
   const client = phenylRedux.connect(store); // = createReduxPhenylClient<TypeMap>(store, { storeKey: "phenyl" })
   export const { PhenylProvider, useEntity, useQuery, usePush, useSyncStatus } =
     createPhenylHooks<TypeMap, ReduxPhenylClient<TypeMap>>();

   <Provider store={store}>
     <PhenylProvider client={client}>
       <App />
     </PhenylProvider>
   </Provider>;
   ```

   - `client.getState()` is `store.getState().phenyl`, and Hooks operations are `store.dispatch`ed as the existing actions (`phenyl/commit` / `phenyl/push` / ...).
     Middlewares before the phenyl middleware (logger etc.) receive `phenyl/commit` / `phenyl/push`, and middlewares after it, reducers and DevTools receive
     `phenyl/assign`, just as when dispatched directly. The synchronization logic is only the one engine of the middleware.
   - Components using Hooks do not re-render on actions for reducers other than phenyl.
   - The phenyl middleware must be applied before `connect` (it throws otherwise). Middlewares placed before the middleware see
     the internal action `phenyl/@@connect` (`CONNECT_ACTION_TYPE`) once when the client is created. To exclude it in a logger, filter by this type.
   - Middlewares before the phenyl middleware must pass `phenyl/@@connect` to `next` synchronously (if there is a middleware that calls `next` after an `await`,
     `connect` throws, indicating the cause). `connect` works even if a middleware discards the return value of `next`.
   - Completion of Hooks operations and the outcome of `usePush` / `useDelete` assume that middlewares before the phenyl middleware pass the action as is to `next`
     and return its return value (redux-thunk / redux-saga / redux-logger do). If a middleware discards the return value, the operation
     resolves before completion and the outcome becomes `nothing`. An enhancer that wraps `dispatch` outside `applyMiddleware` must also return the return value of the inner `dispatch`.

2. **Replace `connect` / react-redux's `useSelector` with Hooks screen by screen.**

   | Before | After |
   | --- | --- |
   | `useSelector(s => LocalStateFinder.getHeadEntity(s.phenyl, { entityName, id }))` | `useEntity(entityName, id).data` |
   | `dispatch(actions.commit({ entityName, id, operation }))` | `useEntity(entityName, id).commit(operation)` |
   | `dispatch(actions.push({ entityName, id }))` | `usePush(entityName, id)` (with outcome) or `entity.push()` |
   | `dispatch(actions.follow(...))` / `actions.pull(...)` when a screen is shown | `useQuery(c => fetchAndFollow(c, id), [id])` |
   | Reading `state.phenyl.error` / `network.requests` | `useSyncStatus(entityName, id)` |
   | `dispatch(actions.resolveUnknown(...))` | `useResolveUnknown(entityName, id)` |

   During the migration you may use both on the same screen (there is only one state, in the Redux store, so `connect`ed components and `useEntity` see the same values).
   Redux state other than phenyl (UI state etc.) can stay on react-redux.

3. **Once no Redux code reads the phenyl state any more, remove Redux.** Replace `phenylRedux.connect(store)` with `createClient` +
   `createLocalStore`, and change the Hooks type to `PhenylClient<TypeMap>`. Code using Hooks needs no changes (the API is the same).

   ```tsx
   import { createClient, createLocalStore } from "@phenylene/sync-client";

   const persisted = await loadPersistedLocalState(); // state.phenyl saved with redux-persist etc.
   const store = createLocalStore<TypeMap>(persisted);
   const client = createClient<TypeMap>({ transport: httpClient, store });
   store.subscribe(() => savePersistedLocalState(store.getState())); // if you keep persisting
   ```

   - The LocalState format is the same (ADR-0008), so the saved `state.phenyl` can be passed as is as `initial` of `createLocalStore(initial)`.
   - Where you dispatched `phenyl/reset`, use `client.reset()`; for `phenyl/patch` (WebSocket), use `subscribeVersionDiffs(source, client)`.
   - Client operations resolve with `undefined` (the action returned by dispatch is not returned). Where you used the returned action, decide with `*WithOutcome` or LocalState.

Notes:

- Have only one engine writing to one LocalState (do not use the Redux middleware and `createClient` on the same state at the same time).
  In steps 1–2 use only the Redux-backed client, and after step 3 only `createClient`.
- In StrictMode (during development), `useQuery` runs twice on mount. Make the fetching something that can be repeated (pull / follow).
- `requests` / `error` of `useSyncStatus` are values for the whole client (not per Entity). When `mustNotRecommit` is `true`
  (`errorKind` is `"followUpPull"` / `"pushResultWriteUnknown"` / `"pushResultUnknown"`), the push has been applied on the server (or it is unknown whether it was applied), so do not re-commit.
  There is a single `state.error`, overwritten by later errors, so `mustNotRecommit` being `false` does not necessarily mean you may re-commit (failed commits remain, so push again).
- push / delete / login do not reject even on failure (they record in `state.error`).
  The `success` of `useCommand((c) => c.entity(...).push())` does not mean the push succeeded. Use `usePush(name, id)` / `useDelete(name, id)`
  (`state.status` is `confirmed` / `failed` / `unknown` / `nothing`).

## Phase 5: server (bug fixes that change HTTP responses)

Among the bug fixes in the server (`@phenylene/rest-api` / `@phenylene/central-state` / `@phenylene/http-rules`), those that change the content of HTTP responses.
The shape (keys) of success responses does not change. Status codes change for **success of insertOne / insertMulti (200 → 201, D35)** and for D7 when something other than an object is thrown (500 → 400).
The error `type` does not change except for the latter of D7. The current HTTP responses are
pinned by `modules/express/test/wire-protocol.golden.test.ts` (`compatibility.md` §4), and the changes in the table below appear as changes to that test's expected values.

> **Breaking wire change (D35): to be released as a major version.** The success response of `POST /api/<entity>/insertOne` and `/insertMulti` becomes
> **201 Created** (insertAndGet / insertAndGetMulti were already 201). `PhenylHttpClient` (`decodeResponse` reads only the body),
> `@phenylene/redux` and `@phenylene/sync-client` do not look at the status and are not affected. Third-party code, proxies and monitoring that call over HTTP directly without `PhenylHttpClient`
> and judge success by `status === 200` (checking `fetch`'s `ok` or `2xx` is fine) will break, so fix them
> to treat `201` as success too.

| Case | Old behavior | New behavior | Impact on users |
|---|---|---|---|
| **Success status of insertOne / insertMulti (D35)** | 200 (because `getStatusCode` looked at the nonexistent type `"insert"`) | **201**. All four insert methods are aligned on 201. The two express middlewares, `@phenylene/http-server` and `@phenylene/lambda-adapter` all use `getStatusCode`, so they are the same | The body does not change. If you call HTTP directly and judge by `status === 200`, treat 201 as success too (the note above) |
| Error message of a request whose `validate` threw (D7) | Always `"Validation Failed. undefined"` (a `mesage` typo). It rewrote the `message` of the thrown Error. Throwing a non-object such as a string caused a `TypeError` and responded with `InternalServer` (500) | `"Validation Failed. " + String(message of the thrown value)` (`String(value)` for values without a message and for non-objects). The thrown Error is not rewritten (rethrowing the same instance does not stack the prefix). Throwing a non-object also gives `BadRequest` (400) | If you branched on the message string `"Validation Failed. undefined"`, review it. `type`, status, `detail` (including `writeResult`) and `stack` are as before. The thrown Error is responded as an object that has it as its prototype and has the prefixed `message`: as with authorize / execute errors, fields emitted by its own `toJSON` are included in the HTTP response, and the error thrown by the direct client has the original class (`instanceof`) and its own properties (`code` etc.) |
| `entity` of a push response with `hasEntity: 1` (D9. Not reached with the default `validatePushCommand`; only when a custom validation function is passed) | Includes the server-internal `_PhenylMeta` (versions, JSON strings of ops) | Excludes `_PhenylMeta`, like other responses | The client makes this `entity` its origin, so previously `_PhenylMeta` got into LocalState. Fix code that read it on the assumption that it is gone |
| The op of the version saved by a single-operation push, and `operations` of the pull / push responses that return it (D36) | Saves an op merged with the push's lock release `$unset: {"_PhenylMeta.locked": ""}`, and subsequent `pull` (`pulled: 1`) / push (`hasEntity: 0`) return that op as is | Saves only the pushed operation (the lock is released in the same write). Versions saved by the server before the fix (up to the latest 100 per Entity remain) are also returned with `"_PhenylMeta.locked"` removed from `$unset` when read (if `$unset` becomes empty, the whole `$unset` is removed) | The client does not have `_PhenylMeta` in its origin, so there was no actual harm before either (confirmed: sp2's `$unset` does nothing for a nonexistent path). Op strings already saved in the DB are not rewritten (the storage format does not change). The `masterOperations` passed to a custom `validatePushCommand` are likewise stripped. Also, the saved op becomes **exactly** the pushed operation (previously the op normalized by `mergeUpdateOperations`. E.g. `{title: "x"}` was saved and returned as `{$set: {title: "x"}}`, but now stays `{title: "x"}`. The same as multi-op pushes and `updateById`). Consumers of operations must also handle the form without operators (sp2's `update` handles it) |

### Decided not to change in Phase 5 (wire unchanged)

| Case | Behavior (pinned by golden tests) | Reason |
|---|---|---|
| `prevVersionId` of a multi-operation push (response and VersionDiff. D12) | Not the version before the push, but the (intermediate) version just before the last operation | Fixing it would trigger the bug in v4.2.0 `@phenyl/redux`'s `patch` (D4: when `prevVersionId` matches, it advances only the versionId without applying the operation) for multi-op pushes too, and old clients' origins would drift. The push's VersionDiff has no operation, so even with the correct value subscribers cannot apply the diff. To be handled in Phase 6 together with the change of one push to one version (which changes the meaning of saved data) → considered in Phase 6 and decided to keep as is (`roadmap.md`) |
| logout with an unknown or deleted sessionId | 200 `{ok: 1}` (the former docs said 400, but the implementation has always been 200) | Treated as intended behavior for an idempotent logout (logout of an expired session does not fail). The docs were aligned with the implementation. If there is no `sessionId` (null), 400 as before |

## Phase 6: operation IDs on the wire and server-side deduplication (ADR-0012; additions only)

Both the wire and the storage format get **additions only**. The request, response and storage format of pushes that do not send `operationIds` (old clients, v4.2.0 `@phenyl/redux`, `operationIdDedup: "off"`)
do not change (the existing cases of the golden tests are unchanged).

| Item | Change |
|---|---|
| `PushCommand.operationIds?: string[]` (wire, added) | IDs of the same length as `operations` (1–128 characters, unique within the command). If invalid, `BadRequest` (`"notApplied"`). Old servers ignore it |
| `PushCommandResult.appliedOperationIds?` / `duplicateOperationIds?` (wire, added) | Added only by servers that received `operationIds`. The response of a push that skipped something (deduplicated) is `hasEntity: 1` (the whole Entity) |
| Deduplication rejection (wire, a new error) | Known IDs are not a prefix, are out of order, the same ID with a different operation, or (after versions are truncated) a base outside the window: `BadRequest` 400, `detail.writeResult: "unknown"`. Nothing is applied |
| VersionDiff of a push that was entirely duplicates | Not delivered (the request that applied that version already delivered it) |
| `_PhenylMeta.versions[].opId?: string` (storage format, added) | The ID of an operation pushed with `operationIds`. Old servers do not read this field (they read only `id` / `op`), so data written by a new server still works when going back to an old server (in that case the IDs are not used) |
| Client default (`@phenylene/sync-client` / `@phenylene/redux`) | `operationIdDedup: "auto"`: sends `operationIds` if every commit being sent has a trusted ID and the default Web Crypto generator is used. Does not send them if `createOperationId` is specified (send them with `"on"`). `"off"` behaves as before |
| Pushes with an unknown result (ADR-0009) | A push sent after confirming from a response that the server deduplicates is resolved by the next push resending from the same base with the same IDs (previously pushes were rejected until `resolveUnknown` or re-following). Pushes sent before the proof, after the versionId moved, to old servers, or to servers in recording mode behave as before |
| `respondWithOperationIds?: boolean` of `PhenylRestApi` (server setting, added) | Default `true`. `false` (recording mode) records IDs and deduplicates, but does not put IDs in push responses (clients do not resend pushes with an unknown result). Used during rolling deploys (below) |
| Operation IDs from the `Math.random` fallback | Get a `weak-` prefix (appearing in LocalState's `commitIds`). Not sent with `"auto"` |
| H7 (repush after a lost response) and resends after a restart | Applied only once with a new server (previously applied twice) |
| A push after `resolveUnknown(..., "retry")` | Deduplicated with a new server (previously an operation that accepted double application) |

What to check in applications:

- If you use a custom `createOperationId` and want to use deduplication, make sure the IDs do not collide across clients either (UUIDs etc.) before setting `operationIdDedup: "on"`.
- If you push with `versionId: null` using a lenient custom `validatePushCommand`, pushes with IDs are rejected with `"unknown"` for Entities with more than 100 versions. Use `"off"` or send a base (ADR-0012 "Limitations").
- Updating the server first and the clients afterwards is the recommended order. The reverse (clients first) is also safe: old servers ignore the IDs, and clients have no proof so they do not resend.
  A push that got an unknown result from an old server is not resent even if the server is later updated and a proof is obtained (pushes sent before the proof are not resent. ADR-0012).
- **For a rolling deploy of a multi-node server** (from a version before ADR-0012): first update all nodes with `respondWithOperationIds: false` (recording mode),
  confirm that no old nodes remain, and then switch to `true` (the default). If old and new nodes are mixed with the default, a resend from a client that got a proof from a new node
  may reach an old node and be applied twice. Roll back in the reverse order (back to `false`, then to the old version). For a single node or a full replacement at once, the default is fine.
- **When rolling the server back to a version before ADR-0012** (even a single node): restart the clients (reload the app) or recreate them with `operationIdDedup: "off"`.
  The proof that a client holds in memory is revoked only when a successful response to a push that sent IDs has no IDs, so pushes that got an unknown result before then are resent to the old version
  and may be applied twice (ADR-0012 "Rolling back to a version before ADR-0012").
- A deduplication rejection (`BadRequest`, `"unknown"`) persists even if you resend the same sequence of IDs. The exits are re-following the Entity (discarding the commits), or
  a client recreated with `operationIdDedup: "off"` (accepting double application). If it remains in an unknown result, `resolveUnknown(..., "discard")` also works (ADR-0012).

## Phase 6: persisting LocalState and recovering after a restart (ADR-0014; additions only)

The existing APIs, the LocalState format and actions do not change. Added APIs:

| Added | Description |
|---|---|
| `toPersistedState(state, { session })` / `restoreLocalState(snapshot)` (`@phenylene/sync-client`) | A versioned snapshot (`{ format: 1, state }`) and validated restoring. Restoring also reads a whole LocalState (as saved with redux-persist etc. before) |
| `createPersistence({ adapter, store, session, throttleMs, onError })` / `PersistenceAdapter` / `createInMemoryPersistenceAdapter` | Saves with throttling. The app provides the adapter (examples in the README) |
| `createPersistedClient(...)` / `UnreadablePersistedStateError` / `PersistedCommitsDroppedError` | load → restore → client → start saving. Snapshots that cannot be read or whose commits were discarded are rejected by default (not overwritten) |
| `client.resume()` / `resumePendingPushes(client)` / `ClientOptions.resumeOnOnline` | Pushes every Entity that has commits. `ReduxPhenylClient` also has `resume()` |

Migration if you save and restore the whole LocalState:

```ts
// Before
const store = createLocalStore<TypeMap>(await loadPersistedLocalState());
store.subscribe(() => savePersistedLocalState(store.getState()));
await client.repush();

// After (a saved whole LocalState can also be read as is)
const { client, persistence, report } = await createPersistedClient<TypeMap>({
  transport,
  persistence: { adapter, session: true }, // state explicitly whether to save the session (ADR-0014 "session")
});
if (report.status === "repaired") handleRestoreIssues(report); // the discarded parts (may include Entity contents and the session id)
await client.resume(); // unlike repush, also sends commits that were in flight when the process ended
```

- The restored state does not keep the previous process's `network.requests` and `error` (previously tags remained and the sync status stayed "sending").
  `isOnline` starts as `true`, so call `offline()` if offline.
- `resume` after a restart (and the former `repush`) is applied only once with a deduplicating server (ADR-0012) (but only within ADR-0012's window (the latest 100 versions). A resend from a base outside the window is rejected, and pushing again after a pull may apply it twice. ADR-0014). With an old server, a push that the server had applied while it was being sent may be applied twice (H7; unchanged).
- Redux: pass `{ phenyl: restoreLocalState(raw, { session }).state }` as the preloaded state (also check `report`; if you do not save the session, `session: false`). `phenyl/replace` is a merge, so except right after startup, use it after `phenyl/reset`.
  An example of a redux-persist transform is in ADR-0014 "Redux".

## Phase 6: conflict classification and notification (ADR-0015; additions only)

The wire protocol, the LocalState format, actions, `state.error` and outcomes do not change (no new actions are dispatched either). Added APIs:

| Added | Description |
|---|---|
| `changedPaths` / `pathsOverlap` / `overlappingPaths` / `removeOwnOperations` / `classifyRebase` (`@phenylene/sync-core`) | Pure functions for the changed paths of update operations and their overlap |
| `client.onSyncEvent(listener)` | Receives events (`samePath` / `rebased` / `deleted` / `unauthorized` / `invalid` / `unknown`) right after the write |
| `client.getConflicts(entityName?, id?)` / `subscribeConflicts` / `dismissConflict` | Current conflicts (memory only; not persisted) |
| `client.keepLocal` / `discardLocal` / `retryPush` | Resolution helpers (combinations of existing operations; the app calls them explicitly) |
| `classifySyncFailure` / `summarizeSyncError` / `resolutionsOf` (`@phenylene/sync-client`) | Classification of failures (also usable on the `error` of an outcome) |
| `ClientOptions.onSyncListenerError` / `SyncEngineOptions.onSyncListenerError` / `createRedux({ onSyncListenerError })` | Where listener exceptions are reported (default `console.error`) |
| `useConflicts(entityName?, id?)` (`@phenylene/react`, also in `createPhenylHooks`) | Subscribing to conflicts |

`ReduxPhenylClient` has the same methods too (it reads the events of the middleware's engine). When connected to the middleware of an old version (4.x, `@phenyl/redux`),
no events arrive and conflicts are always empty.

- The existing branches (the `state.error` predicates, `errorKind` of `useSyncStatus`, `*WithOutcome`) can be used as they are. Move screens that want to show reasons per Entity
  to `useConflicts`.
- `samePath` is a notification and does not change data. The order in which the server received them (a push is applied after others' operations) is the result as is.

## Phase 6: DevTools (ADR-0016; additions only)

The wire protocol, LocalState, actions, `state.error`, outcomes and the timing of synchronization do not change. If you do not use it, nothing changes.

| Added | Description |
|---|---|
| `client.onDevtoolsEvent(listener)` / `client.getDevtoolsSnapshot()` (`PhenylClient`, `ReduxPhenylClient`) | The engine's observed events, and a copy of the in-memory records (unknown-result blocks, pushes being sent, deduplication proofs) |
| `SyncEngine.onDevtoolsEvent` / `getDevtoolsSnapshot` | Same as above (when using the engine directly) |
| `Persistence.onDevtoolsEvent` (the return value of `createPersistence`; optional in the interface) | Start and result of saving and deleting |
| `@phenylene/devtools` (new package) | `createSyncRecorder` / `connectReduxDevtools`, `usePhenylDevtools` in `@phenylene/devtools/react`, `PhenylDevtoolsPanel` in `@phenylene/devtools/web` |

- With a Redux-backed client connected to the middleware of an old version (4.x, `@phenyl/redux`), no events arrive and the snapshot is empty (the recorder works as is).
- Custom `Persistence` implementations need no changes (`onDevtoolsEvent` is optional; without it, saving events are simply not recorded).
- Data is sent to Redux DevTools read-only (time travel cannot be used). In environments without the extension it does nothing (we recommend not calling it in production builds).
- The recorded and sent values do not include the session ID, and Entity bodies are included only with `includeData: true`.

## Local transactions (ADR-0020; additions only)

The wire protocol, the LocalState format, the persisted format, `state.error`, outcomes and the behavior of every existing call do not change.
If you do not use transactions, nothing changes. Added APIs:

| Added | Description |
|---|---|
| `client.transaction(fn, options?)` (`PhenylClient`, `ReduxPhenylClient`) | Commits recorded with `tx.commit` (on any followed entities) are applied in one write, once `fn` has settled, or none of them. Resolves with `{ value, commits, entities }`. Nothing is pushed |
| `SyncEngine.commitBatch(payload)`, `runTransaction`, `TransactionAbortedError` / `TransactionWriteError` (+ `is*` predicates) and the `Transaction*` types (`@phenylene/sync-client`) | The data-level primitive, the shared implementation, and the errors |
| `phenyl/commitBatch` action, `actions.commitBatch(payload)` (`@phenylene/redux`), `CommitBatchAction` (`@phenylene/interfaces`) | The batch as an action; the middleware writes it as one `phenyl/assign` |
| `useTransaction(fn, options?)` (`@phenylene/react`, also in `createPhenylHooks`) | `useCommand` for a transaction |
| `transaction` developer-tool event (`DevtoolsTransactionEvent`) | One per batch (`applied` / `aborted`); its operations only under `data` |

- Two unions get a new member: `ActionWithTypeMap` / `GeneralAction` (`phenyl/commitBatch`) and `DevtoolsEvent` (`transaction`). Code that switches over them
  exhaustively with a `never` check gets a type error and needs a case (or a default). At run time an unknown action or event is ignored as before.
- `phenyl/commitBatch` needs the middleware of this version. An older middleware passes it to `next`, no reducer handles it, and nothing is committed;
  `ReduxPhenylClient.transaction` detects an older middleware and rejects instead.
- There is no atomicity on the server: after pushing a transaction's entities, one push may be accepted and another rejected (see the `@phenylene/sync-client` README).

## Server-side transactions (ADR-0021; additions only)

A custom command can run reads and writes over several entities as one transaction. If you do not use it, nothing changes: the wire protocol, the stored
format and every existing call are the same, and a standalone MongoDB keeps working (for `push`, see the next section). Added APIs:

| Added | Description |
|---|---|
| `PhenylEntityClient#transaction(fn, { maxRetryTimeMsec? })` (`@phenylene/central-state`, so also the entity clients of `@phenylene/mongodb` and `@phenylene/memory-db`) | The writes that `fn` makes through `tx` are all applied, or none |
| `PhenylEntityClient#outsideTransaction(fn)` | Runs `fn` outside of the running transaction, for shared code first started in a callback |
| `TransactionalEntityClient<M>`, `TransactionalPhenylClients<TM>`, `EntityTransactionOptions`, `DbTransactionOutcome<R>` (`@phenylene/interfaces`) | Types. `createPhenylClients` now returns `TransactionalPhenylClients<TM>`, a subtype of `PhenylClients<TM>` |
| `DbClient#attemptTransaction?` (`@phenylene/interfaces`) | Optional capability of a DbClient. Without it, `transaction` is refused |
| `MongoDbConnection#dbClient?` (`@phenylene/mongodb`) | Optional; the `MongoClient`, needed for transactions |

To move a custom command to it:

1. Run MongoDB as a replica set in every environment, including development and CI (a single node is enough: see the `@phenylene/mongodb` README).
2. Wrap the writes in `entityClient.transaction(async (tx) => { ... })`, and use `tx` instead of `entityClient` inside. `entityClient` is refused there.
3. Replace `Promise.all` over `tx` by awaiting one call after another.
4. Move external API calls and other side effects out of the callback, which may run several times. They are not undone: make them idempotent and the
   command resumable (see the `@phenylene/central-state` README).
5. Encrypt passwords before writing users through `tx`: like a direct call of `entityClient`, it does not apply the encryption of `StandardUserDefinition`.
6. Remove the push locks that crashed 4.x servers left (`releasePushLocks`, next section): a transaction cannot read or write a locked entity.

- `EntityClient` and `DbClient` get no required member, so implementations of them compile as they are. A variable typed as `EntityClient<M>` has no
  `transaction`: type it as `TransactionalEntityClient<M>`.
- A type error is possible only if a subclass of `PhenylEntityClient` already has a `transaction`, `outsideTransaction` or `attemptTransaction` member, a subclass of
  `PhenylSessionClient` a `discardExpired` member (new, protected), a DbClient an unrelated `attemptTransaction`, or a custom `MongoDbConnection` a `dbClient` that is not a `MongoClient`. Rename it.
- Methods overridden in a subclass of `PhenylEntityClient` are not used by `tx`.
- This is not `client.transaction` of ADR-0020, whose commits are still pushed entity by entity.

## Push without a permanent lock (ADR-0022)

In 4.x, a server that crashed during a push left the entity locked for good, and a push that failed could erase writes of others that had been acknowledged. Now a push is one atomic write. The wire protocol and
the stored versions are the same.

| | 4.x | 5.0.0 |
|---|---|---|
| A push of several operations | One write per operation under a lock (`_PhenylMeta.locked`), visible one by one | One database transaction (memory-db, MongoDB replica set). **On a standalone MongoDB or a DbClient without `attemptTransaction`**: still one by one, under a lock that expires. See "Without transactions" in the `@phenylene/central-state` README |
| A push of one operation | Lock, then write | One write, on the condition that the entity has not changed since it was read |
| A push that fails or is refused | Restores the whole entity as it was, which erases what `updateById` wrote meanwhile | Writes nothing (refused), or is undone by the database; without transactions, only its own fields are restored, or, if others wrote them, nothing is and the result is `"unknown"` |
| The answer of a write is lost | Rolled back and reported `"notApplied"`, even if other pushes were acknowledged since; or the entity stays locked | Looks at what is stored: success if it was applied, else `"unknown"` (`InternalServer`; the driver's error is its `cause`). `"notApplied"` only if the error proves that the database refused the write |
| `updateById` during a push | The pushing client never got it (its `versionId` was too new) | In the result, or in the next pull |
| A crash during a push | The entity stays locked, possibly half pushed | Nothing half done. On MongoDB, writes of the entity (`updateById` too) wait for up to about 90 s, until the server drops the transaction (`transactionLifetimeLimitSeconds`) |
| `validatePushCommand` | Called once per push | Called again when others wrote the entity meanwhile. It must have no side effect |
| A push of very many operations | Takes long, and holds the lock | On MongoDB, it must fit into `transactionLifetimeLimitSeconds` (60 s; roughly 20,000–35,000 operations), or it can never be applied: the client sends the same push again, and the entity stays stuck. Raise the limit on the server, and push more often (see the `@phenylene/mongodb` README). On a standalone server, a push takes 1.7–3 times as long as in 4.x from about 1,000 operations |
| Two pushes of an entity at the same time | The second one waits for the lock, 5 trials with back-off | It is tried again at once, for about 3.5 seconds. The message of the failure is the same (`Cannot acquire lock`) |

Upgrade:

1. **Prefer a replica set** (a single node is enough), if you use a standalone MongoDB.
2. 4.x and 5.0.0 servers may run at the same time on the same database. Until the last 4.x server is gone, its pushes keep the defects above, also towards what new servers write.
3. **After every 4.x server has been stopped, for each entity name**, remove the locks that crashed ones have left. Locks younger than 60 seconds are not removed but returned as `skipped`, so repeat it until none is left:

   ```ts
   for (;;) {
     const { released, skipped } = await entityClient.releasePushLocks({ entityName: "order" });
     console.log("released:", released, "still locked:", skipped);
     if (skipped.length === 0) break;
     const msec = Math.max(...skipped.map(({ retryAfterMsec }) => retryAfterMsec));
     await new Promise((resolve) => setTimeout(resolve, msec));
   }
   ```

   Never while a 4.x server is running: a push that is only slow would go on writing without its lock.
4. Going back to 4.x from a database without transactions: stop the servers of 5.0.0 and run the loop of step 3 first. 4.x never removes a lock.

DbClients of your own (`DbClient` in `@phenylene/interfaces`):

- `filter` of `updateById` and `updateAndGet` must be evaluated in the same atomic step as the update, and support equality (`{ $eq: value }`, or the value itself) and `{ $exists: boolean }` on dotted paths, **also with an array index**
  (`{ "_PhenylMeta.versions.3.id": "...", "_PhenylMeta.versions.4": { $exists: false } }`). In 4.x, `push` used only `$exists` on `_PhenylMeta.locked`. With a DbClient that does not support it, pushes fail or are not safe.
- `updateAndGet` should return the entity as its own update left it, not as a later read finds it. That of `@phenylene/mongodb` now does.
- Without transactions, `$currentDate` must set the time of the database (locks expire by it).
- Mark an error after which nothing is written with `markWriteResult(error, "notApplied")` (`@phenylene/utils`). Errors of type `NotFound` / `BadRequest` count as such. After any other one, a push reports `"unknown"` where 4.x rolled back and reported a failure.
- Which methods of the DbClient `push` calls, how often and in which order, is not part of the API; nor is the number of calls of `validatePushCommand`. Tests or wrappers that rely on it (e.g. that count `updateAndGet`, or expect `replaceOne`) must be changed.

Added APIs: `PhenylEntityClient#releasePushLocks({ entityName, olderThanMsec? })` (also in `TransactionalEntityClient`; types `ReleasePushLocksCommand`, `ReleasePushLocksResult`), and the option `pushLockExpiryMsec`.

## Small bug fixes and stricter public types (D39–D43)

The following bug fixes change runtime behavior. The public type changes (below) may cause compile errors in loosely typed consumer code.

| Case | Old behavior | New behavior | Impact on users |
|---|---|---|---|
| `notMatch` of `switchByRequestMethod` (`@phenylene/utils`) (D39) | `notMatch(reqData.payload)` for an unknown method | `notMatch(reqData)`, as the type (`RequestDataHandlers.notMatch(reqData)`) says | If you implemented `notMatch` and read the payload, read `reqData.payload` |
| `delete` in `@phenylene/mongodb` with an empty-string, null or undefined id (D41) | `TypeError` without `where`; deletes by `where` if present | An empty-string id is deleted as an id (0 if there is no match). If the id is null / undefined, nothing is deleted and 0 is returned | Calls that put an empty string or null in id to make it delete by `where` no longer delete anything (do not include the `id` key) |
| A `delete` command that has both `id` and `where` (D44. memory-db / mongodb) | mongodb: deletes 1 by id if the id is not an empty string; memory-db: deletes by `where` | Both implementations delete by id if the `id` key is present (`where` is ignored). Delete by `where` only when there is no `id` key | If you passed both with memory-db, it becomes a deletion by id |
| `delete` in memory-db with an id containing `.` / `[n]` (D44) | Interpreted as a path and deleted the value at that position (`"a.name"` deleted the field `name` of Entity `a`) | Deletes only when the `id` of the object at the position where insertOne saved it matches the specified id | Values that are not Entities are no longer deleted by deletion by id. However, if a nested object of another Entity has the same `id` (e.g. `delete({id:"a.child"})` against `{id:"a", child:{id:"a.child"}}`), it is deleted (previously deleted unconditionally). How ids containing `.` are stored is itself not fixed |
| Count of `delete` by id in `@phenylene/memory-db` (D42) | 1 regardless of whether the Entity existed | The number deleted (0 if none). The same for `DeleteCommandResult.n` (`n` of the REST `delete` response) | It becomes the same value as mongodb. Review tests etc. that assumed `n === 1` with memory-db |

Type-only changes (the emitted JavaScript does not change): among the `any`s in the public declarations, those on the side where consumers pass values were changed to `unknown` or concrete types.

- `@phenylene/utils`: the arguments of `assertValid*` / `assertNonEmptyString` / `assertStringOrNull` are `unknown` (any value can be passed as before).
- `@phenylene/sync-client`: `ResumeTarget` (`getState(): LocalStateOf<GeneralTypeMap>`, `entityName: string` of `pushWithOutcome`), `VersionDiffTarget` (`patch(versionDiff: VersionDiff)`, `entityName: string` of `pull`), `ConflictResolutionTarget` (`entity: ResponseEntityOf<TM, EntityNameOf<TM>>` of `follow`). `PhenylClient`, `SyncEngine` and `ReduxPhenylClient` can be passed as before (`modules/react/type-test/client-helper-targets.ts`). **Example that may cause a compile error**: code that calls `follow` on a value of type `ConflictResolutionTarget<TM>` with an `entity` that does not satisfy the Entity type (e.g. an object missing a required property) gets TS2741 (previously `any`). Code that read the return value of `getState()` from variables of these types as `any` now gets a type.
- `@phenylene/devtools`: `RecordableClient.getState(): unknown`, `sanitizeState(state: unknown, ...)`, and the listener argument of `ReduxDevtoolsConnectionLike.subscribe` is `unknown`. **Example that may cause a compile error**: code that reads like `client.getState().entities` from a variable of type `RecordableClient` gets TS2571 (property access on `unknown`). Give it a type before reading (`LocalStateOf<TM>` etc.).

## Rejecting non-string query string values (D45; breaking wire change)

`EncodedHttpRequest.qsParams` is a type that allows only string values, but each server passed the query parsed by the HTTP framework as is.
Repeated keys (`?sessionId=a&sessionId=b`) become arrays in express (qs) and Node's querystring, and express's bracketed keys (`?d[x]=1`) become objects,
and these reached `decodeRequest` and `PhenylRestApi` (express silenced the type mismatch with `@ts-expect-error`).
In 5.0.0, a query with even one non-string value is rejected with **400 `BadRequest`**. The error body has the same shape as other decode failures (`{type:"error", payload:{ok:0, at:"server", type:"BadRequest", message, stack}}`, without `writeResult`), and nothing is executed or written.
The check is unified in `toQueryStringParams` of `@phenylene/http-rules`, called by `decodeRequest` and `ServerLogic#handleRequest`. The current responses are pinned by golden tests (`compatibility.md` §4).

| Case | Old behavior | New behavior | Impact on users |
|---|---|---|---|
| Repeated `sessionId` (the two express middlewares, `@phenylene/http-server`) | Reaches `PhenylRestApi` as an array and gives 400 (`"RequestData.sessionId must be null or string."`, `writeResult: "notApplied"`) | 400 `BadRequest` (fails the query check; without `writeResult`) | The status is the same. The message and `detail` change |
| Repeated `d` (same as above) | The values are joined with `,`, `JSON.parse` fails, and 500 `InternalServer` | 400 `BadRequest` | Review monitoring and retries that assumed 500 |
| Repeating a key Phenyl does not read (`?x=1&x=2`; same as above) | Ignored and processed normally | 400 `BadRequest` | Calls that add a custom query parameter repeatedly (including by proxies and tracking tags) must use only one |
| express's bracketed keys (`?d[x]=1`, `?sessionId[a]=1`, and also `?x[]=1` / `?filter[a]=1` for keys Phenyl does not read. Even without repetition) | An object (an array for `x[]`) arrives; `d` fails `JSON.parse` and gives 500, `sessionId` gives 400 (`PhenylRestApi`'s validation). Keys Phenyl does not read are ignored and processed normally, e.g. 200 | 400 `BadRequest` (even with only one key) | With the two express middlewares, calls that add custom bracketed query parameters (filters, tracking tags etc.) start failing. Use names without brackets or do not add them. In `@phenylene/http-server` and `@phenylene/lambda-adapter`, bracketed keys are not nested and are ignored as before as string keys named `"d[x]"` |
| Repeated keys in `@phenylene/lambda-adapter` (API Gateway REST API proxy integration) | Silently used only the **last value** of `queryStringParameters` | For each key, takes the values from `multiValueQueryStringParameters` if present there (otherwise, or if null or empty, the value of `queryStringParameters`), and repetition gives 400 `BadRequest` | This adapter reads events in payload format 1.0 (REST API, or HTTP API with `payloadFormatVersion` 1.0). Format 2.0 has no `httpMethod` / `path` and joins repeated keys into a single string with `,` (there is no `multiValueQueryStringParameters`), so it cannot be handled, as before |
| Paths other than `/api/` via `ServerLogic` (`/explorer` of `createPhenylMiddleware`, `customRequestHandler`) | Arrays and objects reach `customRequestHandler` | The same 400 `BadRequest` JSON response. `customRequestHandler` is not called | The `qsParams` received by `customRequestHandler` contain only string values, as the type says |

The query sent by `PhenylHttpClient` has only the single key `d`, so `PhenylHttpClient`, `@phenylene/redux` and `@phenylene/sync-client` are not affected.

Type changes:

- `@phenylene/http-rules`: added `toQueryStringParams(qsParams: unknown): QueryStringParams | undefined` (throws a BadRequest `ServerError` on non-string values) and `UncheckedHttpRequest` (an `EncodedHttpRequest` with `qsParams: unknown`). The argument of `ServerLogic#handleRequest` is `UncheckedHttpRequest` (an `EncodedHttpRequest` can be passed as is). **Example that may cause a compile error**: code that assigns a value of type `Parameters<ServerLogic["handleRequest"]>[0]` to `EncodedHttpRequest` gets TS2322 because `qsParams` became `unknown`. `handleRequest` no longer mutates the request object it receives (previously it overwrote the `path` of API requests with the value after `modifyPath`). `customRequestHandler` receives a shallow copy of the received request (`qsParams` checked; `headers` etc. are the same objects).
- `@phenylene/lambda-adapter`: `LambdaEvent.queryStringParameters` is `QueryStringParams | null` (API Gateway sends `null` when there is no query), and `multiValueQueryStringParameters?: { [key: string]: string[] } | null` was added. **Example that may cause a compile error**: code that reads `event.queryStringParameters.d` without a null check gets TS18047.

## Password encryption fixes (D46–D48; security fix)

`StandardUserDefinition` (`@phenylene/standards`) encrypts the password in requests (the value at the `passwordPropName` position) before saving, and removes it from responses.
Through the following paths, **plaintext passwords could be saved**, or included in responses and deliveries.

- With a (nested) `passwordPropName` containing `.` or `[n]` (e.g. `"auth.password"`), the encrypted value was written to a different key with the `.` escaped, and the plaintext remained at the path (D46).
- `push` operations were not encrypted. Even with the default `"password"`, the plaintext was saved in the Entity and the change history (`_PhenylMeta.versions`), and returned in `pull` responses (D47).
- The VersionDiff of `updateMulti` delivered the operation before encryption to subscribers (D47).
- The password could be written with keys that memory-db and MongoDB interpret differently (`".password"` etc.) or with operators other than `$set` (D48).

After the fix, the password can be written only with `$set` (and `$append` with an object, and operations without operators), and only with the password's path or a parent path of it as the key. Any other way of writing it is rejected with **400 `BadRequest`**, and nothing is written.

| Case | Old behavior | New behavior |
|---|---|---|
| `{auth: {password: "..."}}` in an insert (`insertOne` / `insertAndGet` / `insertMulti` / `insertAndGetMulti`) (`passwordPropName: "auth.password"`) | The plaintext remains at `auth.password`, and the hash is saved under a top-level key named `"auth.password"` | The value of `auth.password` is replaced with the hash. No new key is created |
| `$set: {"auth.password": "..."}` in an update | Saved in plaintext without encryption | Encrypted and saved |
| `$set: {auth: {password: "..."}}` in an update (the parent object; the same for `$append` with an object) | An `"auth.password"` key is added to the operation (with memory-db the hash ends up saved, but MongoDB fails with `Updating the path 'auth.password' would create a conflict at 'auth'`) | Encrypts `password` inside the value of `auth` |
| An escaped name (`"auth\\.password"`, a property whose name contains `.`) | The plaintext remains in the `"auth.password"` property, and the hash is saved under a key `"auth."` | The value of the `"auth.password"` property is replaced with the hash |
| A path containing an array (`"accounts[0].password"`) | The array `accounts` becomes an object, and the plaintext also remains | Stays an array, and the value of that element is replaced |
| Login | Fails because it compares the value at the path (plaintext) with the hash | Compares with the value at the path (the hash). `credentials` use the `passwordPropName` string as the key as before (`{email, "auth.password": "..."}`) |
| Removal from responses | The value at the path (plaintext) is removed, but the hash under the added key is included in responses | The value at the path (the hash) is removed |
| An update operation without operators (`{password: "..."}`; sp2 applies it as the operand of `$set`. **Including the default `"password"`**) | Saved in plaintext without encryption | Encrypted, like `$set` |
| In an update operation without operators, a value under a key that is not the password's path (`{x: {password: "..."}}`; what is saved is `x.password`) | Encrypted `x.password` (a value that is not the password) | Not encrypted (saved as is) |
| `push` operations (**including the default `"password"`**) | Saved in plaintext without encryption. Also recorded in plaintext in the change history and returned by `pull` | Encrypted before applying and recording, like update. A push containing an operation that is rejected is rejected as a whole (nothing is applied) |
| `operations` in `pull` responses and in responses to a `push` from an old versionId | Operations that set the password are returned with the hash (in records from before the fix, the plaintext) | Returned with the password removed, like Entities (`$set: {password}` becomes `$set: {}`) |
| VersionDiff of `updateMulti` on a user Entity (`versionDiffPublisher`) | Delivered including the request's operation (plaintext before encryption) | Delivered without the operation (the same as the VersionDiff of push / updateById. Subscribers pull if needed) |
| Keys interpreted differently by memory-db and MongoDB (`".password"`, `".auth.password"`, `"auth..password"`, `"password."`, the positional `"accounts.$[].password"`, `$append: {a: {"b.c": ...}}` (against `"a.b.c"`), etc.) | May be saved in plaintext at a non-password position in memory-db and at the password position in MongoDB | 400 `BadRequest` |
| Writes other than `$set` to the password position (or its parent): `$inc` / `$min` / `$max` / `$mul` / `$bit` / `$currentDate` / `$push` / `$addToSet`, `$append` with a non-object value, `$set` below the password (`"password.x"`) | Encrypted the value and passed it to the operator (`$inc` saved a value like `"Henc(1)"`), or applied it as is | 400 `BadRequest` |
| `$pull` / `$pullAll` / `$pop` on an array that is a parent of the password (`$pop: {accounts: -1}` against `accounts[0].password`, etc.) | Applied, and another element (an unencrypted value) shifts into the password position | 400 `BadRequest` |
| Names with leading zeros that MongoDB reads as indexes (`$set: {"accounts.00.password": ...}`, `$set: {"accounts.00": {password: ...}}` against `accounts[0].password`) | In MongoDB, saved in plaintext in element 0 | 400 `BadRequest` (in memory-db they are not indexes, so the interpretations differ) |
| `$unset` pointing below the password (`"password."`, `"password[0]"`, `"accounts.0.password."`) | In memory-db the hash becomes an object of characters, and arrays become objects | 400 `BadRequest` |
| `$rename` from or to the password position (or its parent) | Encrypted the new name (`{$rename: {password: "x"}}` moves the hash to a field named after the hash of `x`). `{$rename: {tmp: "password"}}` moves an unencrypted value to the password position | 400 `BadRequest` (names are not encrypted) |

`$unset` pointing to the password or its parent is applied as before (those pointing below the password are rejected as in the table above). `$pull` / `$pullAll` / `$pop` on the password itself are also applied as is (the value is not encrypted).

**Handling of rejected requests**: 400 `BadRequest` (`writeResult: "notApplied"`). The message tells you to set the password with `$set`, using its path or a parent path as the key. Send a password change as an update (or push) that `$set`s only the password.
If you `commitAndPush` an operation that is rejected with `@phenylene/redux`, the commit stays locally, and every later push of that Entity is sent starting from that commit and keeps failing (BadRequest in `state.error`). Re-`follow`ing the Entity (with the server's value) discards the commit. `pushAndCommit` commits only when the push succeeds, so a rejected operation does not remain (`redux/test/integration/password-push.test.ts`). For password changes, use operations of the form above.

**Impact on synchronization** (encryption of pushes and removal from the operations in responses):

- Encryption of pushes happens on the server, before applying and recording in the change history. The client keeps the operation it committed (plaintext) applied to its local Entity (the server does not return it). This is the same as sending plaintext with updateById. versionId, `appliedOperationIds` / `duplicateOperationIds` and `writeResult` do not change.
- A resend of a push with `operationIds` is treated as a duplicate because it is encrypted to the same operation (the encryption function must be deterministic. Login matches by equality of the encrypted values, so this has always been a precondition).
- Resends across the update: if a push that a server before the update recorded in plaintext is resent to a server after the update, the recorded operation (plaintext) and the resent operation (encrypted) do not match. `planDeduplicatedPush` rejects it with "the operation id ... was applied with another operation" (BadRequest, `writeResult: "unknown"`; it is not applied twice. Based on reading the code).
- Operations received through other clients' pushes and pulls do not include the password, so the password is not in that client's Entity (the same as Entity responses). `modules/redux/test/integration/password-push.test.ts` confirms that two clients keep matching in versionId and in every field except the password.

### Checking and repairing existing data

Entities written before the fix may still contain the following.

- With a nested `passwordPropName`, the **plaintext password** at the path position (e.g. `auth.password`), and the hash under a top-level key named with the path string as is (e.g. `"auth.password"`). With an escaped name, it is under a different key such as `"auth."`. With a path containing an array, a field that changed from an array to an object.
- Regardless of `passwordPropName`, in Entities whose password was set with `push` or an update operation without operators, the plaintext at the path position (it cannot be distinguished from a hash by the value alone).

The fixed code reads and writes only the path position, so these are not fixed automatically (login compares against the plaintext and fails, and the hash under the added key keeps being included in responses).

Entities with a nested `passwordPropName` can be repaired with a script that uses the same encryption function as the application (`encrypt`; the default is power-crypt).
In MongoDB, field names containing `.` cannot be specified with the dot notation of `$set` / `$unset`, so use an update with an aggregation pipeline (`$getField` / `$unsetField`, MongoDB 5.0 or later).
The following example (Node.js MongoDB driver, `passwordPropName` is `"auth.password"`) was confirmed to work on MongoDB 8.3. Take a backup and check the targets before running it.

```js
const passwordPropName = "auth.password";
const path = ["auth", "password"];
const removeFlatKey = {
  $replaceWith: { $unsetField: { field: passwordPropName, input: "$$ROOT" } },
};
// The records that have the flat key "auth.password".
const withFlatKey = {
  $expr: { $ne: [{ $type: { $getField: passwordPropName } }, "missing"] },
};
for await (const doc of collection.find(withFlatKey)) {
  const hash = doc[passwordPropName];
  const atPath = path.reduce((v, name) => (v == null ? undefined : v[name]), doc);
  const update =
    // Both exist, and the value at the path is the password of the hash
    // (or the hash itself): keep the hash at the path.
    atPath !== undefined && (atPath === hash || encrypt(atPath) === hash)
      ? [{ $set: { [passwordPropName]: { $literal: hash } } }, removeFlatKey]
      : // Anything else: remove both, and have the password set again.
        [{ $unset: passwordPropName }, removeFlatKey];
  await collection.updateOne({ _id: doc._id }, update);
}
```

`"auth.password"` in the pipeline's `$set` / `$unset` refers to the nested path (`password` inside `auth`), while `"auth.password"` in `$getField` / `$unsetField` refers to a top-level field whose name contains `.`. `$literal` is there so that a hash starting with `$` is not interpreted as a field reference.

Notes:

- **Entities whose password changed after the hash**: if the password was changed before the fix with `$set: {"auth.password": ...}` etc., the plaintext of the new password is saved at the path position, and the hash of the old password remains under the top-level key. In this case the value at the path does not match the old hash, so the example above removes both (it does not revive the old password). Whether the value at the path may be encrypted as the new password cannot be decided from the value alone (it might be a hash), so ask for the password to be reset.
- **Entities that have only the top-level key** (where the value at the path was deleted): moving the hash back to the path would revive a deleted password. The example above only removes the key, and there is still no password (a reset is needed).
- **Entities that have only the value at the path** (where plaintext was saved by push or an operation without operators; including the default `"password"`) are not covered by the example above. If operations that set the password remain in the change history (`op` of `_PhenylMeta.versions`), they can be used to identify the targets (the history keeps up to the latest 100). For values that cannot be identified as plaintext, ask for the password to be reset.
- Plaintext may also remain in the change history (`op` of `_PhenylMeta.versions`), backups, logs, replicas, and the destinations of VersionDiff deliveries, so handle them according to your operational policy. If you delete the change history, clients that synchronize from an earlier versionId refetch the whole Entity.

Whether users need to be informed of the impact is up to each operator.

### What does not change, and limitations

- Names containing an escaped `.` cannot be used with MongoDB (sp2's `convertToDotNotationString` does not undo the escape, so the login `where` does not match the position where it was inserted).
- If an insert value includes a key named with the path string (`{"auth.password": "..."}`), it is not the password position, so it is neither encrypted nor removed (it is saved as a normal field).
- The encryption function must be deterministic (a precondition for login and push deduplication).
- The type of the password value is not checked. Truthy non-string values (numbers, arrays, objects) are passed to `encrypt` as before (the default power-crypt hashes them). Falsy values such as the empty string, `0` and `null` are saved as is without encryption. To accept only strings, check it in the Definition's `validate`.

## Future migrations (plans)

- Phase 3: replace the internals with the sync engine while keeping `createRedux` (= `createPhenylRedux`).
- Phase 3–4: make it possible to use the new React Hooks alongside while keeping the Redux store as the state holder (✅ Hooks in Phase 4, the Redux-backed client in Phase 3. See "Incremental migration from Redux" above).
  Migrate from `connect` / `useSelector` to `useEntity` screen by screen, and finally remove Redux.
- Phase 6: ✅ a new protocol including operation IDs (see "Phase 6" above, ADR-0012). It takes effect once both the server and the client support it (optional fields).
