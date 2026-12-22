# Phenyl current architecture (as of v4.2.0)

> **This document is a snapshot taken before Phase 1 started (v4.2.0, commit 3cbcd16). For the changes made in Phase 1, see synchronization.md §7 and migration.md.**

Survey date: 2026-12-17. Target: `/home/user/phenyl` (yarn v1 workspace + turbo + lerna-lite).
No source code was changed. Line numbers are as of the survey.
"LOC" is the total number of lines of `.ts/.tsx` under `modules/<name>/src` (including blank lines and comments); "test LOC" is the same under `test/`.
Test status is the result of running `npx jest --runInBand --silent` in each module on 2026-12-17 (excluding mongodb).

> Note: this document covers only the 18 modules that were tracked by git at the time of the Phase 0 survey.
> `modules/sync-core/` (`@phenylene/sync-core`) is a pure-function package added in Phase 1 (commit 7792073)
> and is out of scope for this document. For its contents, see `modules/sync-core/README.md` and `architecture.md`.

---

## 1. Module list

All modules are `@phenyl/<name>` (`@phenylene/<name>` from 5.0.0; ADR-0019), at version 4.2.0 (only `interfaces` / `rest-api` / `utils` are at 4.1.0).
All output is CommonJS (see §5).

| Module | Responsibility | Main exports | Runtime deps (external) | Internal deps (@phenylene/*, dependencies) | src LOC / test LOC | Test status |
|---|---|---|---|---|---|---|
| interfaces | Type definitions shared by all packages only (no runtime code). The `GeneralTypeMap` family, Request/Response, LocalState, Action, Definition, VersionDiff, etc. | 39 lines of `export *` in `modules/interfaces/src/index.ts` (including a self re-export of `./index`) | sp2 | none | 4443 / 0 (3 type-test files) | Type tests with `tsc -p tsconfig.type-test.json` (checks every file under type-test with the package's strict settings; D37) |
| utils | Error creation, the `PhenylRestApiClient` abstract base class, `PhenylRestApiDirectClient`, request validation, random IDs | `createError/createServerError/createLocalError`, `PhenylRestApiClient`, `createDirectClient`, `PhenylRestApiDirectClient`, `switchByRequestMethod`, `randomString*`, `timeStampWithRandomString`, `visitEntitiesInResponseData`, `assert*` (request-assertion) (`utils/src/index.ts`) | sp2 | interfaces | 1372 / 205 | 14 tests pass |
| state | In-memory entity pool (`PhenylState`) and search/update helpers | `PhenylState`, `PhenylStateFinder`, `PhenylStateUpdater` (`state/src/index.ts`) | sp2 | interfaces | 482 / 286 | 12 tests pass |
| central-state | Server-side `EntityClient` implementation (versioning, push/pull, locking) and `SessionClient` implementation | `PhenylEntityClient`, `PhenylEntityClientOptions`, `PhenylSessionClient` (`central-state/src/index.ts:1-3`). `Versioning` is not exported from index | sp2 | interfaces, utils | 804 / 267 | 22 tests pass |
| memory-db | In-memory implementation of `DbClient` + `createEntityClient`/`createPhenylClients` | `PhenylMemoryDbClient`, `PhenylMemoryDbEntityClient`, `createEntityClient`, `createPhenylClients` | sp2 | central-state, interfaces, state, utils | 426 / 571 | 21 tests pass |
| mongodb | MongoDB implementation of `DbClient` | `PhenylMongoDbClient`, `PhenylMongoDbEntityClient`, `createEntityClient`, `createPhenylClients`, `connect` | mongodb ^4.0.0 (lock: 4.17.2), bson ^4.4.0, sp2 (updated to mongodb ^7.10.1 on 2026-12-18 and the direct dependency on bson removed; ADR-0013) | central-state, interfaces, utils | 498 / 846 | **fail**: `mongod`/`mongosh` are not in the environment, so `pretest` (`test/scripts/init-mongodb.sh`) fails. Caused by the environment, not by the code |
| rest-api | `PhenylRestApi`: authorizes → normalizes → validates → executes RequestData according to the definitions (Definition), and publishes a VersionDiff | **default export** `PhenylRestApi` only (`rest-api/src/index.ts:1-2`) | none | interfaces, utils | 701 / 699 | 39 tests pass |
| http-rules | Conversion between HTTP and domain types (`encodeRequest`/`decodeRequest`/`encodeResponse`/`decodeResponse`), `ServerLogic` | `isApiRequest`, `encodeRequest`, `decodeRequest`, `decodeSessionId`, `encodeResponse`, `decodeResponse`, `getStatusCode`, `ServerLogic` (`http-rules/src/index.ts`) | none | interfaces, utils | 863 / 692 | 46 tests pass |
| http-client | fetch-based `RestApiClient` implementation | **default export** `PhenylHttpClient` (`http-client/src/index.ts:37`) | cross-fetch ^3.2.0 (node-fetch 2.7.0; updated on 2026-12-19 to address a vulnerability) | http-rules, interfaces, utils | 119 / 97 | 5 tests pass |
| http-server | Connects a Node `http`/`https` server to `ServerLogic` | **default export** `PhenylHttpServer` | none | http-rules, interfaces | 139 / 0 | No tests (there is no `test` script at all) |
| express | Express middleware | `PhenylExpressMiddlewareCreator`, `createPhenylApiMiddleware`, `createPhenylMiddleware` | express ^4.17.1, raw-body ^2.4.1 | http-rules, interfaces, utils | 124 / 337 | 11 tests pass |
| lambda-adapter | AWS Lambda handler creation | `createLambdaHandler` (+ Lambda-related types) | none | http-rules, interfaces | 70 / 0 | No tests |
| websocket-server | WebSocket server that delivers VersionDiffs to subscribed clients + direct pub/sub | `PhenylWebSocketServer`, `DirectVersionDiffPubSub` | ws ^7.5.0 | utils (interfaces is a devDependency) | 226 / 0 | No tests |
| websocket-client | Client for the server above (subscribe / request / receiving versionDiffs) | **default export** `PhenylWebSocketClient` | ws ^7.5.0 | utils (interfaces is a devDependency) | 213 / 0 | No tests |
| standards | Standard Definition implementations (password encryption, user authentication) | `StandardEntityDefinition`, `StandardUserDefinition`, `encryptPasswordInRequestData`, `removePasswordFromResponseData`, `createCustomPathModifiers`, `ForeignQueryWrapper` | power-crypt ^0.2.2, sp2 | interfaces, utils | 555 / 378 | 3 tests pass |
| redux | Client-side LocalState + Redux middleware/reducer/ActionCreator | `actions`, `reducer`, `createRedux` (= alias of `createPhenylRedux`), `createInitialState`, `createReducer`, `ActionCreator`, `createMiddleware`, `LocalStateFinder`, `LocalStateUpdater` (`redux/src/index.ts:7-17`) | fast-deep-equal, sp2 (`redux` is only a devDependency; no peerDependency declared) | interfaces, utils | 1657 / 1982 | 67 passed / 1 skipped (`integration.test.ts:95` `it.skip("should be valid session")`) |
| api-explorer | CustomRequestHandler (EJS) that serves a browser UI | `lib/PhenylApiExplorer.js` (default) | ejs | api-explorer-client | 106 / 0 | `test` is `echo no test specified` |
| api-explorer-client | SPA built with React (CRA, react-scripts 4.0.3). Has its own Redux store, separate from LocalState | (build output only; no `main`) | react 17, react-redux 7, react-router-dom 5, semantic-ui-react, redux-thunk, etc. | (all devDependencies: http-client, interfaces, utils) | 1429 / 0 | No `test` script. **Cannot be built on Node 22** (postcss `./lib/tokenize` is not exported). `.tool-versions` is Node 16.20.2 |

Notes:

- `@phenylene/redux` does not declare `redux` as a runtime dependency/peerDependency (devDependency only, `redux/package.json:39`). `middleware.ts:1` imports types only (`Middleware, Dispatch, AnyAction`), so it works, but there is no way to communicate a redux version constraint to users.
- `websocket-client`/`websocket-server` have `@phenylene/interfaces` as a devDependency, but the types of their public API (`.d.ts`) refer to types in interfaces. Users who rely on the types must install interfaces separately.

---

## 2. Dependency graph (internal @phenylene/* dependencies)

Solid line = `dependencies`, dotted line = `devDependencies` (tests/types only). The imports in src match the package.json declarations (confirmed: `grep "from \"@phenylene/..."`).
There are no circular dependencies. `interfaces` is the only root.

```mermaid
graph TD
  interfaces["interfaces<br/>(types only)"]
  utils --> interfaces
  state --> interfaces
  http-rules --> interfaces
  http-rules --> utils
  central-state --> interfaces
  central-state --> utils
  rest-api --> interfaces
  rest-api --> utils
  memory-db --> central-state
  memory-db --> state
  memory-db --> interfaces
  memory-db --> utils
  mongodb --> central-state
  mongodb --> interfaces
  mongodb --> utils
  http-client --> http-rules
  http-client --> interfaces
  http-client --> utils
  http-server --> http-rules
  http-server --> interfaces
  express --> http-rules
  express --> interfaces
  express --> utils
  lambda-adapter --> http-rules
  lambda-adapter --> interfaces
  standards --> interfaces
  standards --> utils
  redux --> interfaces
  redux --> utils
  websocket-server --> utils
  websocket-client --> utils
  api-explorer --> api-explorer-client

  websocket-server -.dev.-> interfaces
  websocket-client -.dev.-> interfaces
  redux -.dev.-> http-client
  redux -.dev.-> http-server
  redux -.dev.-> memory-db
  redux -.dev.-> rest-api
  redux -.dev.-> standards
  http-client -.dev.-> http-server
  http-client -.dev.-> memory-db
  http-client -.dev.-> rest-api
  express -.dev.-> http-client
  express -.dev.-> memory-db
  express -.dev.-> rest-api
  memory-db -.dev.-> rest-api
  mongodb -.dev.-> rest-api
  standards -.dev.-> http-client
  standards -.dev.-> http-server
  standards -.dev.-> memory-db
  standards -.dev.-> rest-api
  api-explorer-client -.dev.-> http-client
  api-explorer-client -.dev.-> interfaces
  api-explorer-client -.dev.-> utils
  api-explorer -.dev.-> http-client
  api-explorer -.dev.-> http-server
  api-explorer -.dev.-> lambda-adapter
  api-explorer -.dev.-> memory-db
  api-explorer -.dev.-> rest-api
  api-explorer -.dev.-> standards
  api-explorer -.dev.-> interfaces
```

Important structural facts:

- `redux` has no runtime dependency on `http-client`/`rest-api` etc. Any client that satisfies `RestApiClient<TM>` (interfaces) is passed as `options.client` (`redux/src/middleware.ts:35-38`).
- `rest-api` does not import `central-state`/`memory-db`. `EntityClient`/`SessionClient` are injected as types from interfaces (`phenyl-rest-api.ts:55-61`).
- `http-server` / `express` / `lambda-adapter` are all thin adapters over `ServerLogic`/`decodeRequest` in `http-rules`.

---

## 3. Request flow

```
[client app]
  Redux dispatch(actions.xxx)                       (@phenylene/redux middleware.ts)
     └─ RestApiClient.push / pull / login ...       (@phenylene/http-client: PhenylHttpClient extends utils.PhenylRestApiClient)
         └─ handleRequestData(reqData)              (http-client/src/index.ts:62-92)
             └─ encodeRequest(reqData)              (@phenylene/http-rules encode-request.ts)  -> EncodedHttpRequest
                 └─ fetch(url + path + qs)          (cross-fetch; on failure createLocalError(e,"NetworkFailed") :81)
==== HTTP ====
[server]
  http-server (PhenylHttpServer.handleIncomingMessage) | express (createPhenylApiMiddleware) | lambda-adapter (createLambdaHandler)
     └─ ServerLogic.handleRequest / decodeRequest      (@phenylene/http-rules server-logic.ts:80. 400 if a query value is not a string: D45)
         ├─ does not start with "/api/" -> customRequestHandler (404 by default, :165-171)
         └─ decodeRequest -> GeneralRequestData -> restApiHandler.handleRequestData
             └─ PhenylRestApi.handleRequestData       (rest-api/src/phenyl-rest-api.ts:84-126)
                 1. assertValidRequestData                        :92
                 2. sessionClient.get(reqData.sessionId)          :93
                 3. getExecutor(method, name)                     :94 (§3.2)
                 4. executor.authorize(reqData, session) -> 401 Unauthorized if false  :98-104
                 5. executor.normalize                            :105
                 6. executor.validate (failure is 400 BadRequest) :107-117
                 7. executor.execute (wrapExecution -> executeOwn) :119
                 8. publishVersionDiff(normalizedReqData, resData) :121
             └─ EntityClient (PhenylEntityClient) -> DbClient (PhenylMemoryDbClient | PhenylMongoDbClient)
     └─ encodeResponse -> JSON + status (get-status-code.ts)
==== HTTP ====
[client] decodeResponse -> if type==="error", PhenylRestApiClient throws createServerError(resData.payload) (utils/phenyl-rest-api-client.ts:98 and elsewhere)
```

### 3.1 Client layer

- `PhenylRestApiClient` (`utils/src/phenyl-rest-api-client.ts`) converts `find/get/push/pull/login/...` into `RequestData` and delegates to the abstract method `handleRequestData`. When the server returns `{type:"error"}`, it throws `createServerError(resData.payload)` (at the end of each method, e.g. `:98,:119,...:485`).
- There are two implementations: `PhenylHttpClient` (over HTTP) and `PhenylRestApiDirectClient` (`utils/src/direct-client.ts`, which calls `PhenylRestApi` directly; used by `ServerLogic.restApiClient` and `PhenylRestApi.createDirectClient()`).
- Requests over WebSocket are sent as `{reqData, tag}` by `PhenylWebSocketClient.handleGeneralGeneralRequestData` (a typo with a duplicated word in the name, `websocket-client/src/index.ts`). However, it does not extend `PhenylRestApiClient` and does not satisfy `RestApiClient` (confirmed).

### 3.2 Wiring of Definitions

`new PhenylRestApi(functionalGroup, { entityClient, sessionClient?, versionDiffPublisher? })` (`phenyl-rest-api.ts:55-74`).

`FunctionalGroup<TM>` (`interfaces/src/functional-group.ts`) is `Partial<{ users, nonUsers, customQueries, customCommands }>`:

| FunctionalGroup key | Definition type | Executor (`rest-api/src/definition-executor.ts`) | Methods called |
|---|---|---|---|
| `users` | `UserDefinition` (`authenticate` required) | `UserDefinitionExecutor` (:194) | login / logout + regular entity operations |
| `nonUsers` | `EntityDefinition` | `EntityDefinitionExecutor` (:84) | find/get/insert*/update*/push/pull/delete |
| `customQueries` | `CustomQueryDefinition` (`execute` required) | `CustomQueryDefinitionExecutor` (:258) | `runCustomQuery` |
| `customCommands` | `CustomCommandDefinition` | `CustomCommandDefinitionExecutor` (:280) | `runCustomCommand` |

- `createDefinitionExecutors` (`phenyl-rest-api.ts:199-243`) builds a Map from name → Executor.
- `getExecutor` (`:135-174`): `login/logout` look only in `users`. `runCustomQuery`/`runCustomCommand` look only in their respective Maps. Everything else searches `entity` → `user` in that order. If nothing is found, 404 `NotFound`. **In other words, an entity name with no registered Definition cannot be accessed at all** (an empty `{}` Definition has to be registered).
- Common lifecycle (`DefinitionExecutor`, `:30-81`): `authorize?` → `normalize?` → `validate?` → `wrapExecution?(reqData, session, executeOwn)`. All are optional. If `authorize` is not defined, the request is **allowed (true)** (:41-44). That is, the default is allow-all.
- `UserDefinition.authenticate(loginCommand, session)` returns `{preSession, user, versionId}` (`interfaces/src/user-definition.ts`). `StandardUserDefinition` (`standards/src/standard-user-definition.ts:30-`) does a `findOne` by account/password, and in `wrapExecution` encrypts the password in the request and removes the password from the response.

### 3.3 Session / authentication

- Carrying the session ID: the client uses the `authorization` header (`encode-request.ts:17-22`). The server prefers `qsParams.sessionId`, then `headers.authorization` (`decode-request.ts:344-353`, `decodeSessionId`).
- `login`: `UserDefinitionExecutor.login` (`definition-executor.ts:224-238`) does `definition.authenticate` → `sessionClient.create(result.preSession)` → `{type:"login", payload:{user, versionId, session}}`.
- `logout`: if `sessionClient.delete(sessionId)` is false, 400 `BadRequest` (`:244-248`). `PhenylSessionClient#delete` returns false only when `sessionId` is null (it does not check existence), so an unknown sessionId gives 200 (idempotent; in Phase 5 this was decided to be the intended behaviour).
- `PhenylSessionClient` (`central-state/src/session-client.ts`) stores sessions in the `DbClient` under the reserved entity name `_PhenylSession`. `get` **swallows every exception and returns undefined** (`:50-53`), and if the session has expired (`expiredAt <= now`) it deletes it asynchronously and returns undefined (`:45-48`). That is, invalid sessions, expired sessions and DB failures are all treated as "not logged in".
- The only input to authorization decisions is `session` (may be undefined). If `authorize(reqData, session)` returns false, 401.

### 3.4 central-state: EntityClient / Versioning

`PhenylEntityClient` (`central-state/src/entity-client.ts:72`) wraps a `DbClient` and attaches `_PhenylMeta`:

- Insert: `Versioning.attachMetaInfoToNewEntity` attaches `_PhenylMeta.versions = [{id: <new ID>, op: ""}]` (`versioning.ts:154-162`).
- Update: `attachMetaInfoToUpdateCommand` merges `$push: {"_PhenylMeta.versions": {$each:[{id, op: JSON.stringify(operation)}], $slice: -100}}` into the original operation (`versioning.ts:167-180`). **Only the latest 100 versions are kept.**
- Reads: remove `_PhenylMeta` with `stripMeta` and return the entity with `versionId` (= the id of the last element of versions) attached.
- `pull(query)` (`:142-152`): `getOperationDiffsByVersion(entity, versionId)` (`versioning.ts:214-240`) returns an array of the JSON.parse'd `op`s after the client's `versionId`. If `versionId == null` / there is no `_PhenylMeta` / it is not found in versions / parsing fails, it returns `null` → the full entity is returned (`createPullQueryResult` `:52-64`: `{entity, versionId}`; for a diff, `{pulled: 1, operations, versionId}`).
- `push(command)` (`:270-348`; **as of 4.x. Replaced in 5.0.0, ADR-0022**: `central-state/src/push.ts`):
  1. `acquireLock` (`:385-408`): sets `_PhenylMeta.locked = {timestamp, clientHeadVersionId, ops}` with `updateAndGet` and `filter: {"_PhenylMeta.locked": {$exists: false}}`. On failure, exponential backoff (in units of 200ms, up to 5 times, `exponentialBackOff` `:49-64`). If all attempts fail, `Error("Operation timed out. Cannot acquire lock...")`.
  2. Computes `masterOperations = getOperationDiffsByVersion(entity, versionId)` and runs `validatePushCommand(command, stripMeta(entity), masterOperations)`. **The default validator `validWhenDiffsFound` throws if `masterOperations == null`** (`:373-383`). → A push whose `versionId` is null/unknown/more than 100 versions old is rejected by default (see §7).
  3. `operations.length === 1`: the operation and the lock release (`$unset _PhenylMeta.locked`) are merged into a single `updateAndGet`.
  4. Multiple: each operation is applied with its own `updateById` (one version each) → finally a separate `updateAndGet` releases the lock only.
  5. On failure: roll back to the original entity with `replaceOne` → release the lock → rethrow (`:325-335`).
  6. Result `createPushCommandResult` (`versioning.ts:101-135`): if there are `localUncommittedOperations = getOperationDiffsByVersion(preEntity, clientVersionId)`, `{hasEntity: 0, operations, prevVersionId, versionId}` (= **server-side diffs the client does not know about**; the ops the client itself pushed are not included); otherwise `{hasEntity: 1, entity: updatedEntity, ...}`.
- The lock's `timestamp` is only written and **never read anywhere** (confirmed: `grep locked modules/*/src`). If the server crashes while holding a lock, there is no expiry mechanism.

### 3.5 Creating and delivering VersionDiffs

Creation: `PhenylRestApi.publishVersionDiff` (`phenyl-rest-api.ts:179-189`) calls `createVersionDiff(reqData, resData)` (`rest-api/src/create-version-diff.ts`) **every time after execute succeeds**.

| method | Created | Condition |
|---|---|---|
| `updateById`, `updateAndGet` | `{entityName, id, versionId, prevVersionId}` (`:80-100`) | Both versionIds are truthy |
| `updateMulti`, `updateAndFetch` | `{entityName, id, operation, versionId, prevVersionId}` per entity (`:102-129`; `operation` is an extra property not in the VersionDiff type, `:121`) | Same as above |
| `push` | `{entityName, id, versionId, prevVersionId}` (`:131-148`) | Same as above |
| Others (insert/delete/pull, etc.) | None | |

The `VersionDiff` type is only `{entityName, id, prevVersionId, versionId}` and **does not carry the content of the operation** (`interfaces/src/versioning.ts:26-31`).

Delivery:

1. If a `versionDiffPublisher?: VersionDiffPublisher` (interfaces `VersionDiffPublisher.publishVersionDiff`) was passed to PhenylRestApi, it is called. The call is synchronous and not awaited (`:121,186-188`).
2. The standard implementation `DirectVersionDiffPubSub` (`websocket-server/src/direct-version-diff-pubsub.ts`) is both publisher and subscriber, and delivers directly to an array of listeners within the same process (for tests / small scale; a comment says it does not scale).
3. `PhenylWebSocketServer` (`websocket-server/src/websocket-server.ts:30-63`) receives via `params.versionDiffSubscriber.subscribeVersionDiff` and sends `{versionDiff}` to connections for which `client.isSubscribed(entityName, id)`.
4. The client sends `PhenylWebSocketClient.subscribe(entityName, id, sessionId)` (`{subscription:{method:"subscribe",payload:{entityName,id},sessionId}, tag}`). The server runs `get` internally and registers the subscription only if it succeeds (`:93-110`).
5. A listener registered with `PhenylWebSocketClient.subscribeVersionDiff(listener)` receives the `VersionDiff` (`websocket-client/src/index.ts`). **The library has no wiring from the listener to Redux.** The application has to dispatch `{type: "phenyl/patch", payload: versionDiff, tag}` itself, and `ActionCreator` has no `patch` (confirmed).
6. `phenyl/patch` → `MiddlewareHandler.patch` → `LocalStateUpdater.patch` (`redux/src/local-state-updater.ts:262-290`) applies only when `entityInfo.versionId === prevVersionId`, and **does not apply the diff to origin**; it only advances `versionId` (`update(entityInfo.origin)` has no op, `:276`). This is unavoidable because VersionDiff has no op, but as a result the content of origin and the versionId diverge (see §8).

---

## 4. LocalState (client-side state)

Type: `LocalState<RM, AM>` (`interfaces/src/local-state.ts:39-51`)

```ts
{
  entities: { [entityName]: { [id]: LocalEntityInfo } };   // LocalEntityInfo = { origin, versionId: string|null, commits: GeneralUpdateOperation[], head: E|null }
  network: { requests: string[]; isOnline: boolean };      // requests = tags of in-flight actions
  unreachedCommits: { entityName, id, commitCount }[];     // number of commits that could not be sent because of NetworkFailed
  error?: PhenylError;   // what is actually stored is {type, at, message, actionTag} (local-state-updater.ts:417-432)
  session?: Session | null;
}
```

- Initial state (`reducer.ts:20-30`): `{ entities: {}, unreachedCommits: [], network: {requests: [], isOnline: true} }`. The `error`/`session` keys do not exist at all.
- `origin`: the entity as confirmed by the server. `commits`: the list of local operations not yet pushed. `head`: the result of applying `commits` to `origin`. **When there are no commits, `head` is `null`** (`LocalStateFinder.getHeadEntity` is `head ? head : origin`, `local-state-finder.ts:62-64`).
- Git-like concepts: `follow` (register origin, `commits=[]`, `head=null`), `commit` (push onto `commits` + update `head`), `push` (send to the server and `synchronize`/`follow`), `pull` (`rebase`).

### The reducer and `phenyl/assign`

`createReducer` (`reducer.ts:33-66`):

| action.type | Processing |
|---|---|
| (state is null/undefined) | Returns `createInitialState()` (`:43-44`) |
| `phenyl/replace` | `{...state, ...action.payload}` (shallow merge; keys cannot be deleted) |
| `phenyl/reset` | `createInitialState()` |
| `phenyl/assign` | `update(state, ...action.payload)` (sp2; `payload` is a `GeneralUpdateOperation[]` **applied one by one in array order**) |
| Others | Returns state unchanged |

In other words, the design is that actions with side effects (`commit`, `push`, `login` ...) are handled by the middleware, which ultimately **calls `next()` with `phenyl/assign` one or more times**, and every state transition is expressed as sp2 update operators (`$set`, `$push`, `$pull`, `$unset`). The reducer itself understands only 3 kinds of action.

sp2 path notation is `createDocumentPath("entities", entityName, id, "commits")` (`entities.<name>.<id>.commits`; `.` within an id is escaped. Confirmed: `createDocumentPath('entities','user','a.b')` → `entities.user.a\.b`).

`MiddlewareHandler.assignToState` (`middleware.ts:152-154`) calls `this.next(this.actions.assign(ops))`. `next` is the downstream dispatch of `applyMiddleware`, so **it bypasses the other middleware and reaches the reducer directly** (note that the ordering is such that the assign actions themselves are not visible to other middleware).

---

## 5. Toolchain

> **Updated 2026-12-18**: migrated to Node 26 / pnpm 12 / Vitest 5.1 / TypeScript 7.0 / oxlint per ADR-0006. What follows describes the state after the migration. For the description before the migration (yarn v1 / Jest 27 / TS 4.3 / ESLint 7, ES5 output), see the git history (before the ADR-0006 commits).

### 5.1 Versions

| Item | Declaration | Source |
|---|---|---|
| Node.js (development) | `.node-version` / `.tool-versions`: 26.15.1, root `engines.node` `>=26` | `.node-version`, `package.json` |
| Node.js (published packages) | Each package's `engines.node` is `>=20`. `@types/node` is `^20.19.0` (the types for the lowest supported version) | each `package.json` |
| pnpm | `packageManager: pnpm@12.29.0`, `engines.pnpm >=12.29.0`. Node 25+ does not bundle corepack, so install with `npm i -g pnpm@12.29.0` | `package.json`, `pnpm-workspace.yaml` |
| TypeScript | `7.0.2` (native `tsc`). Migrated via TS 6.0.3 | `package.json` |
| Vitest | `5.1.2` (requires Node `^22.12 \|\| ^24 \|\| >=26`; the tests do not run on Node 20) | `package.json` |
| oxlint | `^1.98.0` | `package.json`, `.oxlintrc.json` |
| prettier | `3.10.3` (updated from 2.3.1 on 2026-12-19. `trailingComma`, whose default changed to `"all"` in Prettier 3, is set explicitly to `"es5"` to match the existing formatting. Applies to TS / JS sources (`**/*.{ts,tsx,mts,cts,js,mjs,cjs}`, excluding what `.gitignore` covers such as `lib/`, the frozen `modules/api-explorer-client`, and the frozen copy for redux's differential tests, `modules/redux/test/differential/legacy`). Markdown / JSON / YAML are not covered) | `package.json`, `.prettierrc.js`, `.prettierignore` |
| turbo | `^2.2.3` | `package.json` |
| Changesets | `@changesets/cli 3.2.0` (migrated from lerna-lite 5.9 on 2026-12-19. All packages are published as one `fixed` group; ADR-0017) | `.changeset/config.json` |
| tsx | `4.23.16` (only for api-explorer's `start`; replaces ts-node / nodemon) | `modules/api-explorer/package.json` |
| sp2 / ws / mongodb | `^1.6.3` / `^7.5.0` / `^7.10.1` (updated step by step from 4.17.2 on 2026-12-18; no direct dependency on `bson`; ADR-0013). sp2 / ws kept the versions resolved in yarn.lock via `pnpm import` | `pnpm-lock.yaml` |

- `pnpm-workspace.yaml`: `modules/*`. **`modules/api-explorer-client` is excluded (frozen).** `@phenylene/api-explorer` uses `@phenyl/api-explorer-client@4.2.0`, which is published on npm (pinned to 4.2.0; the `@phenyl` scope is not managed by this repository) (it contains `build/index.html`).
- Internal dependencies use `workspace:^` (`modules/*/node_modules/@phenylene/*` are symlinks to the workspace). No shamefully-hoist. `@types/node` and `@types/express` (express) are declared by the packages that use them.
- `allowBuilds`: rejects the install scripts of `core-js` (which only displays a banner) and `esbuild` (which only checks its binary), so install is non-interactive.
- Publishing uses Changesets (ADR-0017; procedure in `docs/release.md`). Packages are read from `pnpm-workspace.yaml` (exclusion globs also apply). `workspace:^` is replaced by `pnpm publish`, which `changeset publish` runs.
- `nyc` / `npm-run-all` / `.nycrc` still remain, unused.

### 5.2 Running build / test / type-check / lint

- Root: `build` = `turbo build`, `test` = `turbo test`, `type-check` = `turbo type-check`, `lint` = `turbo lint`, `lint:fix` = `turbo lint:fix`, `format` / `format:check` = Prettier, `check:dts` = `scripts/check-dts.mjs` after `turbo build` (type-checks the published declaration files = each package.json's `types` / `exports.*.types` / root `.d.ts` files, per package, with `skipLibCheck: false`. Only errors in our own declarations count as failures; for errors in the declarations of dependencies it prints the count), `watch` = `pnpm -r --parallel run watch`, `changeset` / `version-packages` / `release` = Changesets (`docs/release.md`). The root `publish` script was removed (lerna could re-run it as the root's `publish` lifecycle). **`prepare` was removed** (it rebuilt every module on install). After cloning, run `pnpm install && pnpm build`.
- `turbo.json`: `globalDependencies` = `tsconfig.base.json`, `vitest.shared.mts`, `.oxlintrc.json` (previously the cache was reused even when the root configuration changed). `build` depends on `^build`, `test` depends on `build`, `type-check` depends on `^build` (workspace types are resolved from `lib/*.d.ts`), `lint` has no dependencies.
- Each module's scripts are plain binaries (`upbin` was removed; pnpm puts the package's and the root's `node_modules/.bin` on PATH).
  - build: `node ../../scripts/build-package.mjs` (CommonJS and ES modules with `tsconfig.build.json`; ADR-0018)
  - test: `vitest run` (mongodb starts and stops mongod with `test/scripts/run-tests.sh`. If `MONGODB_URL` is set, it uses the existing MongoDB and does not start mongod)
  - type-check: `tsc --noEmit` (`tsconfig.json` = `src` + `test`)
  - lint: `oxlint src [test|type-test]` (**no `--fix`**; fixing is `lint:fix`). The targets are the same 10 modules and the same scope as in the ESLint era. Other modules/directories use `oxlint -c ../../.oxlintrc.ts-comments.json ...` (`ban-ts-comment` only)
  - interfaces test: `tsc -p tsconfig.type-test.json` (extends `tsconfig.json` and includes `type-test/**/*`. The previous `tsc --ignoreConfig type-test/**/*.ts` only checked helpers, as described in D37)
- Vitest: root `vitest.shared.mts` (node environment, `**/*.test.ts`; `@phenylene/*` resolves to `lib/esm` via the `import` condition of `exports`, and `modules/*/lib` is externalized so that Node loads it as is; ADR-0018) + each module's `vitest.config.mts`. With `projects` in the root `vitest.config.mts`, `pnpm exec vitest run` runs all modules in parallel in one pool. Tests explicitly import `describe`/`it`/`expect` etc. from `"vitest"` (no globals). central-state / mongodb have a testTimeout of 10 seconds; mongodb has `fileParallelism: false`.
- All test servers use OS-assigned ports (`listen(0)`). redux no longer needs `--runInBand`.
- oxlint (`.oxlintrc.json`): of ESLint 7's `eslint:recommended`, the 52/57 rules that exist in oxlint + `no-unused-vars` (with `caughtErrors: "none"`, as in typescript-eslint 4) + `prefer-arrow-callback`. Other categories are disabled. `typescript/ban-ts-comment` bans `@ts-ignore` / `@ts-nocheck`, and allows `@ts-expect-error` only with a reason of 3 or more characters (`modules/api-explorer-client/**` is excluded by an override). Directories that were outside the full-rule lint (central-state / http-client / memory-db / mongodb / redux / state / sync-core / websocket-server, which have no lint script, plus rest-api's `test` and api-explorer's `examples`) are checked with `.oxlintrc.ts-comments.json`, which has only this rule (extending all rules to them produces 9 existing findings, and the `hasOwnProperty` ones require changes to runtime code). `@ts-nocheck` is allowed only with a reason (1 instance, in redux's frozen legacy copy). `typescript/no-explicit-any` is a warning (does not fail; disabled for `test` / `type-test` / `examples` by an override); in the src of the 13 modules under the full rules there were 149 as of 2026-12-19 (client 57, utils 23, standards 22, devtools 11, react 9, interfaces 8, api-explorer 4, http-rules 4, websocket-client 4, lambda-adapter 3, rest-api 3, express 1).

### 5.3 tsconfig / output format

`tsconfig.base.json`: `target: ES2022`, `lib: [ES2022]` (no global DOM), `module` / `moduleResolution: node16`, `strict`, `noUnusedLocals`, `declaration`, `isolatedModules`, `skipLibCheck` (because the .d.ts files of sp2 1.6.3 / tinybench / vitest do not pass TS 6+ checks; see ADR-0006), `types: ["node"]`, `useDefineForClassFields: false` (keeps the same class field behaviour as with ES5 output), `rootDir: "."`.
Exceptions: `interfaces` (`DOM` in `lib` for the Fetch `Headers` type, `types: []`), `sync-core` / `lambda-adapter` (`types: []` because they do not use Node APIs).

- **Output is CommonJS and ES modules (both ES2022; ADR-0018).** Each package's `build` is `scripts/build-package.mjs`, which runs `tsc` twice: CommonJS goes to `lib/` as before (`main` / `types`, the `require` of `exports`), ES modules go to `lib/esm/` (`module: esnext` / `moduleResolution: bundler`, `lib/esm/package.json` is `{"type":"module"}`; `module`, the `import` of `exports`). Declarations are also emitted per format, and `types` is nested in each condition of `exports` (after `import` / `require`, a `default` pointing to the CommonJS version). `client` / `react` / `redux`, which hold module-level state (`SINGLE_INSTANCE` in `scripts/packages.mjs`), generate in `lib/esm` only an entry that re-exports the CommonJS version (the same instance for `import` and `require`). The 19 packages that had no `exports` keep `./lib/*` deep imports as CommonJS. All packages have `"sideEffects": false`. Relative imports in the source use the `.js` extension.
- Verification: `pnpm check:exports` (`require()` / `import()` every entry and check the resolved paths, export names, identity of `SINGLE_INSTANCE`, shims / deep imports, extensions in `lib/esm`, the power-crypt / api-explorer interop, and that `@phenylene/sync-client` can handle values from the ESM version of `@phenylene/utils`), `pnpm check:pack` (that the `pnpm pack` tarball contains no src / test, and that every path named by the manifest [including `lib/esm/package.json`] is present; `@arethetypeswrong/cli` 0.18.6), `@phenylene/ts-consumer-tests` (private; compiles consumer code with node10 [TypeScript 6.0.3] / node16 CJS and ESM / nodenext ESM / bundler, and runs the node16 output).
- Compared with TS 4.3, the `.d.ts` files changed only in notation (`declare type` → `type`, no automatically added `/// <reference types="node" />` / `"ws"`, `export type { PhenylEntityClientOptions }` in central-state). The `.d.ts` files from TS 6 and TS 7 are byte-for-byte identical.
- `types` in `websocket-client/package.json` is `lib/index.d.ts` (D15 is resolved).
- `http-client`/`rest-api`/`http-server` etc. use default exports, while `express`/`central-state` etc. use named exports; the two are mixed (see §1).

CI (`.github/workflows/ci.yml`): 3 jobs, `lint`, `type-check` (`pnpm type-check` followed by `pnpm check:dts`, `pnpm check:exports`, `pnpm check:pack`), and `test`. `pnpm/action-setup` + `actions/setup-node` (`.node-version`, `cache: pnpm`), `pnpm install --frozen-lockfile`. `test` is a matrix of Node 26 (`.node-version`) and Node 22 (everything except mongodb). `test-mongodb` runs `@phenylene/mongodb` with Nix (`nix develop .#mongodb-<series>`; the flake's Node 26 / pnpm / mongodb-ce) in a matrix of MongoDB 6.0 / 7.0 / 8.0 / 8.3, and caches the Nix store per series (mongodb is not run on Node 22).
`renovate.json` contains only `config:base`.

---

## 6. Key design points (for later migration and compatibility decisions)

1. The state transition logic is split into `LocalStateUpdater` (pure functions that generate ops) + `MiddlewareHandler` (asynchronous orchestration) + `reducer` (only applies sp2 `update`), and the core of the synchronization logic is `redux/src/local-state-updater.ts` and `middleware.ts` (1173 lines in total).
2. Types are concentrated in a single `GeneralTypeMap` (`entities`, `customQueries`, `customCommands`, `auths`), and every layer extends from it with `TM extends GeneralTypeMap`. Most of the 4443 lines of `interfaces` are derivations of this type.
3. Server-side versioning keeps ops as JSON strings in `_PhenylMeta.versions` (the latest 100) inside the entity, and does not depend on the DB implementation (memory/mongo). Compatibility of diff-based push/pull depends on this format (`EntityMetaInfo`, `EntityVersion`).

---

## 7. Technical debt

Legend: **confirmed** = verified by reading/running the code. **speculation** = inferred from circumstantial evidence.

| # | Item | Evidence (file:line) | Category |
|---|---|---|---|
| D1 | `LocalStateUpdater.revert` is unused by production code (only tests call it). `removeOne` and the `RevertCommand` type exist for it (though `removeOne` is also used in `removeNetworkRequest` `:249`) | `redux/src/local-state-updater.ts:21-25,85-117`. Callers: only `redux/test/spec/local-state-updater.test.ts:76,90`. `grep "\.revert("` finds none in src | confirmed |
| D2 | The deprecated `PhenylRedux` class. `createMiddleware()` returns the `createMiddleware` function itself (not the result of calling it), so it is useless. It is also not exported from `index.ts`, so it is unreachable from the public API | `redux/src/phenyl-redux.ts:16-30` (`/** Deprecated... */`), absent from `redux/src/index.ts:7-17`. Not used by tests/examples | confirmed |
| D3 | `createPhenylRedux` is public only under the name `createRedux` (`as createRedux` in `index.ts:10`). It cannot be imported under the name `createPhenylRedux`. Neither the README nor the docs explain either name (the README only shows manual wiring of `createMiddleware` + `reducer`). The test `helper.ts` defines its own wrapper `createPhenylRedux`, which is confusing | `redux/src/index.ts:10`, `redux/README.md`, `redux/test/helper.ts:77` | confirmed |
| D4 | `LocalStateUpdater.patch` does not actually apply the VersionDiff and only advances versionId (the VersionDiff type has no op). The content of origin and versionId diverge, and the diff base for subsequent push/pull drifts. Tests pin this behaviour | `redux/src/local-state-updater.ts:276`, `interfaces/src/versioning.ts:26-31`, `redux/test/spec/local-state-updater.test.ts:285-305` | confirmed (the extent of actual harm caused by the divergence is speculation) |
| D5 | `pushAndCommit` discards the return value of `LocalStateUpdater.commit(...)` (only evaluates it). Moreover, if `getEntityInfo`/`commit` throws after the `networkRequest` was added and outside the try, the tag stays in `network.requests` forever | `redux/src/middleware.ts:555-562` | confirmed (by reading only; not verified by running) |
| D6 | `logout` and `pull` have no try/catch. On server/network failure the `dispatch` Promise is rejected; nothing goes into `state.error`, and `network.requests` is not used either | `middleware.ts:531-537` (logout), `:628-663` (pull) | confirmed |
| D7 | Because of the typo `validationError.mesage` in `rest-api`'s validation error message, the message becomes `"Validation Failed. undefined"` | `rest-api/src/phenyl-rest-api.ts:109-112` | confirmed (by reading; concatenating undefined is certain from the JS spec). **Fixed in Phase 5** (`migration.md` "Phase 5") |
| D8 | An exception from `publishVersionDiff` (the publisher throws) is caught by the outer try/catch, so **an error response is returned to the client even though the update already succeeded** | `phenyl-rest-api.ts:119-125` | confirmed (structurally; not reproduced on a real system) |
| D9 | For a push result with `hasEntity: 1`, `updatedEntity` is returned without `stripMeta`, so `_PhenylMeta` leaks (the other result builders use `stripMeta`). Confirmed by running on memory-db that it contains `_PhenylMeta` | `central-state/src/versioning.ts:128-134` (vs. `:32,44,59,78,92`) | confirmed (by running). **Fixed in Phase 5** |
| D10 | The default `validatePushCommand` rejects `masterOperations == null`, so a push with `versionId: null` or a versionId more than 100 versions old always errors with the default settings. As a result, the `hasEntity: 1` path is reachable only when a custom validator is configured (reproduced on memory-db: by default `Too many diffs from master (over 100)`; with the validator replaced, `hasEntity:1`) | `central-state/src/entity-client.ts:373-383` | confirmed (by running) |
| D11 | The push lock has no expiry handling (`timestamp` is only written). After a crash, the entity stays locked forever. The `catch {}` in `acquireLock` swallows every exception, so a missing entity is also treated as "failed to acquire the lock" and ends in "timed out" after retries | `entity-client.ts:385-408`, `versioning.ts:191-195` | confirmed (no expiry mechanism) / behaviour when the entity is missing is speculation. **Resolved in 5.0.0** (ADR-0022): a push takes no lock where the DbClient has transactions or only one operation is left; otherwise the lock has an id that every write compares, and expires. Fixed with it: the rollback (`replaceOne`) erased writes of others, a one-operation push whose read-back failed erased later pushes, a lost answer left the lock, and `versionId` could be newer than the returned operations. Locks of 4.x are removed with `releasePushLocks` |
| D12 | In a push with multiple operations, each op becomes a separate version, and the result's `prevVersionId` is the second-to-last one (= an intermediate version, not the one before the push). The VersionDiff's `prevVersionId` is also this intermediate value, so a subscriber's `patch` may ignore it because `prevVersionId` does not match | `versioning.ts:270-279`, `entity-client.ts:315-324`, `create-version-diff.ts:66` | confirmed (ran on memory-db: the `prevVersionId` of a 2-op push is an intermediate version, neither the pre-push one nor the final one). **Decided not to change (Phase 5)**: fixing it would put v4.2.0 clients' state out of step because of D4. The push VersionDiff carries no operation, so subscribers could not apply it even if it were fixed. To be handled in Phase 6. Pinned by the wire golden test (`compatibility.md` §5-10, `migration.md` "Phase 5") |
| D13 | Old dependencies: TypeScript 4.3.2 (2021), eslint 7.29.0, @typescript-eslint 4.28.0, prettier 2.3.1, ts-node 8.10.2, jest 27 + `@types/jest ^26`, `@types/node` 12.12.17 (resolved at the root), express 4.17.1, cross-fetch 3.1.4, ws 7.x (6.2.1 also in the lock), `babel-register ^6.26.0` (websocket-*), power-assert 1.6.1, nodemon 2.0.7, react-scripts 4.0.3, `@types/mongodb ^4.0.0` (mongodb 4 ships its own types; removed on 2026-12-18, ADR-0013) | root `package.json:40-58`, each `package.json`, `yarn.lock` | confirmed (2026-12-18: TypeScript / eslint / @typescript-eslint / jest / ts-node / nodemon / @types/node were updated or removed by ADR-0006. 2026-12-19: updated to express 4.22, cross-fetch 3.2, ws 7.5.15, and removed babel-register / @babel/register / power-assert / rimraf. 2026-12-19: updated to prettier 3.10.3) |
| D14 | `"lerna": "3.8.0"` remains in `lerna.json` (the actual tool is lerna-lite; updated to 5.9 on 2026-12-19, and on the same day lerna-lite itself was removed and replaced by Changesets). `nyc`, `npm-run-all`, `.nycrc` are unused | `lerna.json:2`, `package.json:51-52` | confirmed |
| D15 | `websocket-client`'s `types: "lib/esm/index.d.ts"` does not exist. The `browser` map points to `src`, which is not included in the distribution (`files: ["lib",...]`) | `websocket-client/package.json:15-18` | confirmed (types) / speculation (browser). **Resolved** (ADR-0018): `types` is `lib/index.d.ts`, and the `import` of `exports` is `lib/esm/index.d.ts` (which exists in the ESM build). The `browser` map maps `lib/websocket.js` / `lib/esm/websocket.js` in both builds → `*.browser.js` (both builds were bundled with esbuild's `platform: browser` and it was checked manually that `ws` is not included; webpack / Metro not checked). `pnpm check:pack` checks for missing paths named by the manifest and for attw type resolution |
| D16 | In `websocket-server`'s `onMessage`, `let tag = null` (`:69`) is shadowed by the inner `const { tag }` (`:73`), so `tag` in the catch is always null. Error responses for parse failures etc. cannot be correlated | `websocket-server/src/websocket-server.ts:69,73,119` | confirmed |
| D17 | `PhenylWebSocketClient.handleGeneralGeneralRequestData` (typo with a duplicated word). Also, the `Error` message for the `subscribe`/request timeout says 30sec, but the actual timer is 10000ms | `websocket-client/src/index.ts` (mismatch between `setTimeout(..., 10000)` and the wording "30sec") | confirmed |
| D18 | `power-crypt`, the default encryption of `StandardUserDefinition`, is used without a salt (TODO) | `standards/src/standard-user-definition.ts:39` | confirmed (an assessment of the actual strength is speculation) |
| D19 | `encryptPasswordInRequestData` does not encrypt passwords in push commands (TODO) | `standards/src/encrypt-password-in-request-data.ts:90` | confirmed |
| D20 | `express.createPhenylMiddleware` calls `getRawBody(req, true)` while `createPhenylApiMiddleware` calls `getRawBody(req, {encoding:true, limit})`; the calls are inconsistent (only the latter limits the body size) | `express/src/index.ts:52,105` | confirmed |
| D21 | Gaps in type safety: number of `@ts-ignore` (src only): memory-db 12, mongodb 12, utils 25, standards 9, http-rules 6, central-state 5, rest-api 2, express 2, http-client 2. `any` (simple grep): utils 20, mongodb 6, interfaces 4 (`ProEntity` etc.) | `grep -rn "@ts-ignore" modules/*/src`. Representative: `central-state/src/entity-client.ts:184,202,288`, `rest-api/src/phenyl-rest-api.ts:83` (ts-ignore over the whole of `handleRequestData`), `session-client.ts:29` | confirmed (counts are from a simple grep). **`@ts-ignore` resolved**: removed entirely from src/test/examples except in api-explorer-client (however, the top-level `examples/` is outside the workspace and not covered by lint or type checking) (replaced by proper typing, casts with a reason, or `@ts-expect-error` with a reason), and banned by oxlint's `typescript/ban-ts-comment`. `any` partly addressed: `any` in published declarations was replaced by `unknown` or concrete types in client / utils / devtools, and `any` in src is made visible by `typescript/no-explicit-any` (warning) (§5.2). The rest is not addressed |
| D22 | `any` in `redux`: `middleware.ts:44` (`store: any`), `utils.ts:2` (`removeOne`). `as ResponseEntityOf` in `login` (`// TODO Remove "as"`) | `middleware.ts:44,515`, `redux/src/utils.ts:2` | confirmed |
| D23 | `interfaces/src/older-functional-group.ts` (`OlderFunctionalGroup` etc.) is not referenced anywhere in src/test/examples (only by its own file). It is exported via `export *` from `index.ts`, so it remains as a public type | `grep -rn Older` finds only its own file | confirmed (unused) / impact on the public API is speculation |
| D24 | Existing TODO/FIXME (outside api-explorer-client): 37. Main ones: `Versioning.mergeUpdateOperations` is incomplete (`versioning.ts:139`), `TODO #276` for `updateMulti` (`entity-client.ts:228`, `interfaces/src/db-client.ts:47`), the transactional TODOs in mongodb (`mongodb-client.ts:250,264,329,333`), the TODO on the default type argument of `VersionDiff` (`interfaces/src/versioning.ts:25`) | `grep -rn "TODO\|FIXME" modules/*/src` | confirmed |
| D25 | `http-client` works around types with `// FIXME: headers from polyfilled fetch don't implement Headers API` and `@ts-ignore` | `http-client/src/index.ts:76-88` | confirmed. The `@ts-ignore` is resolved (the headers from `encodeRequest()` have only string values, so it was replaced by typing that passes them to fetch as `Record<string, string>`). The FIXME itself remains |
| D26 | `turbo type-check` does not depend on `^build`. Types of other modules are resolved via `lib/index.d.ts` (the `types` field), so running it in a clean clone before building fails | `type-check: {}` in `turbo.json`, `types: lib/...` in each `package.json` | speculation (not run; inferred from the structure) |
| D27 | `api-explorer-client` cannot be built on Node 22 (postcss `./lib/tokenize` is not exported = a constraint of webpack 4 in the react-scripts 4.0.3 line). Assumes Node 16.20.2 | baseline run results / `.tool-versions` | confirmed (baseline) |
| D28 | The `mongodb` tests require external binaries (`mongod`, `mongosh`) and cannot be run locally (resolved with the Nix flake's dev shell; CI also runs with the same flake) | `mongodb/package.json:22-24`, `test/scripts/init-mongodb.sh` | confirmed |
| D29 | Every lint runs with `--fix`. Just running `lint` changes the source, so it does not work as a detection mechanism in CI either | the `lint` script in each `package.json` | confirmed |
| D30 | Modules with no tests: http-server, lambda-adapter, websocket-client, websocket-server, api-explorer, api-explorer-client (about 2200 lines of src in total) | the table in §1 | confirmed. Phase 5: http-server is exercised by express's wire golden test. lambda-adapter gained tests (Vitest, `lambda-adapter/test/`) with the fix for D45 |
| D31 | Comments in `middleware.ts` say "it is rolled back only on an Authorization Error", but no rollback implementation exists (`Unauthorized`/`rollback` appear in src only in comments) | `redux/src/middleware.ts:191,290,383` | confirmed |
| D32 | The usage example in `redux/README.md` puts the reducer at the root, which is inconsistent with the default `storeKey` of `"phenyl"`, so the first dispatch is rejected with a TypeError | `redux/README.md`, `middleware.ts:47`. Verified by running | confirmed |
| D33 | `ActionCreator.setSession(session, user)` does not include `versionId` in the payload, and `LocalStateUpdater.setSession` follows the user only when `versionId != null` (`:395`), so the user is not registered. `ActionCreator.patch` is not provided either | `redux/src/action-creator.ts:76-88`, `local-state-updater.ts:395`. Verified by running | confirmed |
| D34 | `HttpClientParams.sessionId` is in the type, but the `PhenylHttpClient` constructor reads only `url`/`modifyPath` | `interfaces/src/http-client.ts:1-11`, `http-client/src/index.ts:61-65` | confirmed |
| D35 | `getStatusCode`'s 201 check looks for `"insert"`, but the actual types are `insertOne`/`insertMulti`, so they get 200 | `http-rules/src/get-status-code.ts:7`, `rest-api/src/definition-executor.ts:131-140` | confirmed (by running: `getStatusCode({type:"insertOne"})`=200, `insertAndGet`=201). **Fixed in Phase 5**: all 4 insert methods return 201 (a breaking change to the wire. `migration.md` "Phase 5") |
| D36 | A single-op push stores the op merged with the lock release `$unset: {"_PhenylMeta.locked": ""}` as is in `versions[].op`, so this internal op leaks over the wire in the `operations` of subsequent pull/push responses (confirmed by running on memory-db) | `central-state/src/entity-client.ts:293-304`, `versioning.ts:167-180,203-209` | confirmed (by running). **Fixed in Phase 5** (it is also removed on read from old versions that were already stored) |
| D37 | The interfaces type test `tsc --noEmit type-test/**/*.ts` relies on the sh glob (without globstar), so only `type-test/*/*.ts` = `helpers/*.ts` were passed, and the 3 files `type-test/*.test.ts` had never been checked. Checking them as intended produces existing errors (TS1055 on async return types with the default ES5 target, implicit any under strict) | `test` in `interfaces/package.json`, confirmed with `tsc --listFiles` | confirmed. **Resolved**: all files are checked with `tsconfig.type-test.json`. `functional-group.test.ts` claimed to test a nonexistent `TypeMapFromFG` and had 0 assertions, so it was rewritten to check the `implements` compatibility of each Definition with `IsExtends`. Negative assertions were unified as `@ts-expect-error` + a reason |
| D38 | Three files in standards, such as `test/encrypt-password-in-request-data.ts`, do not end in `.test.ts` and were not run by either Jest or Vitest (they are test files containing `describe`/`it`) | `modules/standards/test/` | confirmed |
| D39 | For an unknown method, `switchByRequestMethod` passed the payload, as `funcs.notMatch(reqData.payload)`. This contradicts the type `RequestDataHandlers.notMatch(reqData: GeneralRequestData)` and `handleDefault(reqData)` in the same branch. There are no callers of `notMatch` in the package, but it is public API | the default branch of `utils/src/switch-by-request-method.ts`, `interfaces/src/request-data-handlers.ts` | confirmed (by running). **Resolved**: the whole RequestData is passed, as declared (`utils/test/switch-by-request-method.test.ts`). This is a behaviour change for users who implemented `notMatch` expecting to receive the payload |
| D40 | The memory-db test `attaches meta info` was written as `assert(versions, [...])`; the array is treated as the failure message, so it only checked whether `versions` was truthy | `describe("insert")` in `memory-db/test/phenyl-memory-client.test.ts` | confirmed. **Resolved**: changed to `assert.deepStrictEqual`. The actual value `[{ id: versionId, op: "" }]` was as expected; there was no defect in the implementation |
| D41 | mongodb's `delete` branched on a truthy `id` or `where`; when both were falsy (e.g. `id: ""`), `result` stayed undefined and destructuring it threw a TypeError | `delete` in `mongodb/src/mongodb-client.ts` | confirmed (by running). **Resolved**: like memory-db (`hasOwnProperty("where")`), it distinguishes with `"where" in command` and otherwise deletes by id (an empty-string id is also treated as an id, and if nothing matches, 0) (`mongodb/test/driver-contract.test.ts`). A command whose id is null / undefined returns 0 without querying (on a connection with `ignoreUndefined: true`, `{ _id: undefined }` became an empty filter and deleted an arbitrary document). Handling of commands that have both `id` and `where` is D44 |
| D42 | memory-db's `delete` by id always returned 1 regardless of whether the Entity existed (1 even for a nonexistent id, an empty-string id, or a second delete of the same id). mongodb returns the actual number deleted (`deletedCount`), so `DeleteCommandResult.n` differed between the DB implementations | `delete` in `memory-db/src/phenyl-memory-db-client.ts`, `mongodb/test/driver-contract.test.ts` (0 the second time) | confirmed (by running). **Resolved**: memory-db also returns 1 only when the Entity exists; otherwise it updates nothing and returns 0 (`memory-db/test/delete.test.ts`). A command with neither `id` nor `where` is treated as a delete by id in both implementations and returns 0 |
| D43 | The published declaration files were only checked by builds with `skipLibCheck: true` (`tsconfig.base.json`). In the environment of users with `skipLibCheck: false`, the declarations of `@sp2/format` from the dependency sp2 1.6.3 (`bound-document-path.d.ts`, `bound-create-update-operation.d.ts`) produce 24 errors per package with TS2344 (`Type 'T' does not satisfy the constraint 'Object'`) | output of `pnpm check:dts` | confirmed (by running). Our own declarations (28 entries) have 0 errors. `pnpm check:dts` was added to the CI `type-check` job. The errors on the sp2 side await a fix in sp2 (cannot be fixed here). A nonexistent `types` entry is treated as a failure (the D15 exception was resolved by ADR-0018 and removed; nested conditions of `exports` are also followed, and the ESM declarations are checked too). The check runs with `lib: [ES2022, DOM]`: without DOM, interfaces' `lib/http.d.ts` cannot resolve `Headers` (interfaces has no @types/node, so users need DOM or an @types/node that has the fetch types) |
| D44 | The fix for D41 (distinguishing with `"where" in command`) made a delete with both `id` and `where` a multi-delete by `where` (before the fix, mongodb gave priority to a truthy `id` and deleted only one). The payload of the `DELETE` query string `?d=` is not validated (`decodeDELETERequest` in `http-rules/src/decode-request.ts`), so in an app that authorizes by `payload.id`, a deleteMany could be triggered. `{ id: "a", where: null }` also caused a TypeError. memory-db also gave priority to `where` with `hasOwnProperty("where")`. In addition, after the fix for D42, memory-db could no longer delete ids containing `.` or `[n]` (which insertOne stores nested, as document paths) | `delete` in `mongodb/src/mongodb-client.ts` and `memory-db/src/phenyl-memory-db-client.ts` | confirmed (by running). **Resolved**: in both implementations, if there is an `id` key it deletes by id (including an empty-string id; if the id is null / undefined it does nothing and returns 0), otherwise it deletes by `where`, and if there is neither, 0. memory-db looks up the Entity with the same document path as insertOne and deletes it only if its `id` matches (ids containing `.` can be deleted, and `"a.name"` never deletes a field of Entity `a`). The fact that ids containing `.` / `[n]` are stored nested (and cannot be read with `get` / `find`) was not changed. `assertValidDeleteCommand` already gave priority to `id != null`, and rejecting commands that have both would make previously accepted calls fail, so they are not rejected (`{ id: null, where }` passes validation, but the DB implementations treat it as a delete by id and return 0) |
| D45 | Mismatch in the type of query string values: `EncodedHttpRequest.qsParams` (`QueryStringParams`) is typed with string values only, but express assigned the `ParsedQs` parsed by qs (a repeated key `?a=1&a=2` is an array, a bracketed key `?a[b]=1` is an object) with `@ts-expect-error`, and http-server cast `url.parse(url, true).query` (repeated keys are arrays) with `as QueryStringParams`. Arrays and objects reached `decodeRequest` and `PhenylRestApi`: a repeated `d` gave 500 from a `JSON.parse` failure, repeated unknown keys were ignored, and a repeated `sessionId` gave 400 from `PhenylRestApi`'s validation. lambda-adapter used API Gateway's `queryStringParameters` (only the last value for repeated keys) and silently took the last value | `express/src/index.ts` (`qsParams = query` in the 2 middlewares), `http-server/src/index.ts` (`handleIncomingMessage`), `lambda-adapter/src/index.ts` (`createLambdaHandler`) | confirmed (by running; the old behaviour was recorded with golden tests). **Resolved** (5.0.0, a breaking change to the wire; `migration.md` "Rejecting non-string query string values"): http-rules' `toQueryStringParams` checks that all values are strings and otherwise throws `BadRequest` (400). `decodeRequest` calls it first, and `ServerLogic#handleRequest` calls it before routing (also for paths other than `/api/`). The adapters pass the parsed query as `UncheckedHttpRequest` (`qsParams: unknown`), and the `@ts-expect-error` and the cast were removed. lambda-adapter takes the values from `multiValueQueryStringParameters`, and repeated keys likewise give 400. Only express nests bracketed keys (in http-server and API Gateway they are a string key `"d[x]"`), so that 400 applies only to express's 2 middlewares |
| D46 | `StandardUserDefinition`'s `passwordPropName` is a document path, but `encryptPasswordInRequestData` read the plaintext with `getNestedValue` (interpreting it as a path) and wrote the encrypted value with `createDocumentPath(passwordPropName)` (which escapes `.` and makes it a single key). With `"auth.password"`, the plaintext stayed at `auth.password` and the hash was added and stored under a top-level key named `"auth.password"` (with the escaped name `"auth\\.password"`, under a different key `"auth."`; with `"a[0].b"`, the array `a` turned into an object). Login compares against the path (the plaintext), so it failed, and removal from the response also removed only the path, so the hash remained in the response. In update, `$set: {"auth.password": ...}` (the form keyed by the path itself) was not encrypted, and `$set: {auth: {...}}` (the parent object) added the encrypted value under a different key. Operations without an operator (`{password: "..."}`, which sp2 applies as the operand of `$set`) were not encrypted even with the default `"password"` | `standards/src/encrypt-password-in-request-data.ts` | confirmed (by running). **Resolved**: replaces the value at the same path it was read from (the result of `parseDocumentPath`; arrays stay arrays), and creates no new keys. In update, encrypts inside the values of keys that are the path itself or a parent path of it, in the operands of `$set` and others (attributes are compared as strings, so `a.0.b` and `a[0].b` are the same; handling of other operators and of key interpretation is D48). Operations without an operator are also treated as the operand of `$set`. Output for top-level names is the same as before, except for operations without an operator (confirmed by comparing old and new output; excluding operations that are now rejected by D48). Login (the keys of `where`) already interpreted it as a path and is unchanged. Removal from the response (initially `$unset` / `hasOwnNestedProperty`, interpreting it as a path) was replaced by `PasswordPath` in the fixes for D47/D48. Login `credentials` are still read keyed by the `passwordPropName` string itself, as before (api-explorer-client sends the same form). The test is `standards/test/nested-password-path.test.ts` (checks the stored Entity through PhenylRestApi and memory-db). Handling of existing data: `migration.md` "Password encryption fixes". Also confirmed on MongoDB (8.3.17, dev shell) by running a nested insert, login, a `$set` on the parent, and a `$set` on the path (an operation in the pre-fix form failed with `Updating the path 'auth.password' would create a conflict at 'auth'`). Limitation (not fixed): names containing an escaped `.` cannot be used with mongodb (sp2's `convertToDotNotationString` does not unescape, so the login `where` does not match and an update `$set` writes to `password` under `"auth\\"`; confirmed by running). sp2 1.6.3's `parseDocumentPath` unescapes only the first `\\.` within one attribute |
| D47 | `encryptPasswordInRequestData` did not encrypt the update operations of a `push` (`PushCommand.operations`) (`// TODO`). Even with the default `"password"`, a push that sets the password stored the plaintext in the Entity and in the change history (`_PhenylMeta.versions`), and returned it in the `operations` of `pull` responses. The `operations` of `pull` / push responses were not covered by `removePasswordFromResponseData` (which only removes from the Entity), so operations that set the password were returned as is. The VersionDiff of `updateMulti` on the user Entity was delivered including the request's operation from before `wrapExecution` (encryption) | `case "push"` in `standards/src/encrypt-password-in-request-data.ts`, `remove-password-from-response-data.ts`, `publishVersionDiff` in `rest-api/src/phenyl-rest-api.ts`, `rest-api/src/create-version-diff.ts` | confirmed (by running). **Resolved**: push operations are encrypted the same way as update before they are applied and recorded (a push containing a rejected operation is rejected as a whole). Deduplication by `operationIds` relies on a resend being encrypted to the same operation (the encryption function is deterministic; the same assumption as for login matching). The password is also removed from the `operations` of `pull` / push responses, as for the Entity. The VersionDiff of the user Entity is delivered without the operation (as for push / updateById; subscribers pull). The synchronization invariants (versionId, `appliedOperationIds`, `writeResult`, content after rebase) were checked with `redux/test/integration/password-push.test.ts` and `standards/test/password-scenarios.ts` (memory-db and mongodb). The pushing client keeps its own commit (plaintext) locally (the server does not return it) |
| D48 | memory-db (sp2's `parseDocumentPath`) and mongodb (after `convertToDotNotationString`, MongoDB splits on every `.`; names starting with `$` are positional) interpret the keys of update / push operations differently. `$set: {".password": p}`, `$set: {".auth.password": p}`, `$append: {a: {"b.c": p}}` (for `"a.b.c"`), and `"accounts.$[].password"` point at a non-password position in memory-db and were therefore not encrypted, while MongoDB stored the plaintext at the password position. The password could also be written with operators other than `$set` (`$inc` storing `"Henc(1)"`, `$push`, etc.) and with `$rename` (encrypting the name, or moving an unencrypted value to the password position). `encryptAt` also followed string indexes and inherited properties, and could expand a string into an object | `standards/src/encrypt-password-in-request-data.ts` | confirmed (by running; plaintext storage confirmed on mongodb). **Resolved** (`standards/src/password-path.ts`): keys are compared against the password path under both interpretations, and encrypted only when both point at the password (or its parent) with the same remaining path; keys whose interpretations disagree, that have an empty name next to the path, or that point below the password get 400 `BadRequest` (nothing is written). Writes to the password position or its parent other than `$set` / `$append` of an object (except `$unset` and `$pull` / `$pullAll` / `$pop` on the password itself), and `$rename`, are also rejected. `$pull` / `$pullAll` / `$pop` on an array that is a parent of the password are rejected because they shift another element into the password position (`$pop: {accounts: -1}` turns `accounts[1].password` into `accounts[0].password`) (they are not removed from operations in responses). MongoDB reads names on an array that consist only of ASCII digits as indexes, including leading zeros (`"00"` is element 0; `"+0"`, `"-0"`, `" 0"`, `"1e0"` are not indexes and the update fails; confirmed with mongod 8.3.17), so under the MongoDB interpretation numeric names are compared as indexes (`$set: {"accounts.00.password": p}` etc. stored plaintext). An `$unset` pointing below the password (`"password."`, `"password[0]"`; in memory-db the hash turned into an object of characters and an array into an object) is also rejected. A non-string value for the password (a number, array, object, `true`) is passed to `encrypt` as before (the default power-crypt hashes those too, and there may be uses such as inserting and logging in with a numeric password, so they are not rejected). Falsy values such as an empty string, `0` and `null` are stored as is without encryption (as before). Values are traversed only through an object's own properties. Tests generate variants of keys and check them on both DBs (`standards/test/password-scenarios.ts`; on mongodb run from `mongodb/test/standards-password.test.ts`). Output for top-level names is the same as before, except for operations that are now rejected and operations without an operator (confirmed by comparing old and new output) |
