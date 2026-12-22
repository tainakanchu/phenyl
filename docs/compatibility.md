# Phenyl public API inventory (for compatibility tracking)

> **This document is a snapshot taken before Phase 1 started (v4.2.0, commit 3cbcd16). For the changes made in Phase 1, see synchronization.md §7 and migration.md.**

Survey date: 2026-12-17 / Target version: `@phenyl/*` 4.2.0 (`@phenylene/*` from 5.0.0; ADR-0019) (`interfaces`/`rest-api`/`utils` are 4.1.0).
The source was not changed. In addition to "reading the code", behavior that was confirmed by running the already-built `modules/redux/lib` in Node is marked **(confirmed by running)**. Line numbers are relative paths under `modules/`.

## 0. Legend

The "keep compatibility?" column:

- **must keep**: a format agreed with other systems / persisted data / peers over the network. Changing it breaks existing users, stored data, or old clients/servers.
- **should keep**: public API that users touch directly. If it is changed, provide a migration path (alias, deprecation).
- **may change**: close to internal implementation, unused, already broken, or a bug. Fixing the behavior has limited impact.

---

## 1. @phenylene/redux

### 1.1 Public exports (`redux/src/index.ts:7-17`)

| Export name | Actual entity | Notes | Keep? |
|---|---|---|---|
| `createRedux` | Alias of `createPhenylRedux` (`index.ts:10` `createPhenylRedux as createRedux`) | **Not exported under the name `createPhenylRedux`** (§1.2) | must keep (the name `createRedux`) |
| `createMiddleware(options)` | `middleware.ts:40` | `options = { client: RestApiClient<TM>, storeKey?: string }` (`:35-38`). `storeKey` defaults to `"phenyl"` (`:43`) | must keep |
| `createReducer<TM>()` | `reducer.ts:33` | Returns a new reducer function every time | must keep |
| `reducer` | Result of `createReducer()` (`reducer.ts:66`) | No type parameter (General) | must keep |
| `createInitialState<TM>()` | `reducer.ts:20` | §1.6 | should keep |
| `ActionCreator<TM>` (class) | `action-creator.ts:42` | §1.3 | must keep |
| `actions` | `new ActionCreator()` (`action-creator.ts:251`) | No type parameter | must keep |
| `LocalStateFinder` | `local-state-finder.ts:15` | §1.7 | should keep |
| `LocalStateUpdater` | `local-state-updater.ts:30` | §1.7 | should keep (the output format of the generated ops is must keep) |
| (not exported) `MiddlewareHandler`, `PhenylRedux` | | `middleware.ts:125` is exported but not from index. Tests import `../../src/middleware` directly | may change |
| (added in Phase 3) `createReduxPhenylClient`, `ReduxPhenylClient`, `CONNECT_ACTION_TYPE`, types `ReduxPhenylClientOptions` / `ReduxStoreLike` | `redux-client.ts` / `connection.ts` | A client that keeps its state in a Redux store (ADR-0011). Existing exports, actions and LocalState are unchanged | Added |

### 1.2 Discrepancy about the name `createRedux` (findings)

- What actually exists is **`createRedux`** (the public name) and the function `createPhenylRedux` that implements it (`redux/src/phenyl-redux.ts:6`; cannot be imported from outside the package).
- `createRedux(options)` returns `{ middleware: createMiddleware(options), reducer: createReducer<TM>(), actions: new ActionCreator<TM>() }` (`phenyl-redux.ts:6-12`; confirmed by running: the keys are `middleware, reducer, actions`).
- `modules/redux/README.md` mentions neither `createRedux` nor `createPhenylRedux`, and only shows wiring `createMiddleware` + `reducer` by hand. `examples/redux/src/index.ts` also imports `createMiddleware`/`reducer`/`actions` individually.
- The deprecated class `PhenylRedux` (`phenyl-redux.ts:20`) is not exported from `index.ts`.
- Phase 3 (ADR-0011) added `connect(store)` (`createReduxPhenylClient(store, { storeKey })`) to the return value (the keys are `middleware, reducer, actions, connect`).
  `patch(versionDiff)` was added to `ActionCreator`. The middleware responds to the internal action `phenyl/@@connect` (payload `{ storeKey, token }`) (it does not pass it to `next`).

### 1.3 The README usage example does not work (confirmed by running)

The example in `redux/README.md` puts the reducer at the root: `createStore(reducer, applyMiddleware(createMiddleware({client})))`. However, the middleware reads `store.getState()[storeKey]` (`middleware.ts:47`), so the reducer must be mounted under `storeKey` (default `"phenyl"`). Following the README, the first dispatch rejects with `TypeError: Cannot read properties of undefined (reading 'entities')` (confirmed by running). The correct form is `combineReducers({ phenyl: reducer })` (used by `examples/redux/src/index.ts:41-50` and `test/helper.ts:78-90`).

### 1.4 ActionCreator methods and the Redux actions they generate

Golden test (Phase 3): `redux/test/spec/compatibility-golden.test.ts` fixes the shape of the actions of all `ActionCreator` methods (with a check against the list of methods),
the shape of the return value of each operation dispatched to the middleware (whether it is a Promise; the type, keys and number of ops of the action it resolves with; rejection), and the LocalState (including how `state.error` is stored) after a representative flow (commit → push →
network failure → reconnect → push → pull).

The `tag` of every action is `randomStringWithTimeStamp()` (`@phenylene/utils`). **Exception: `online`/`offline`/`resolveError` have no tag**. The tag is used as the correlation key between `network.requests` and `error.actionTag`.

| Method (`action-creator.ts`) | Generated action | Keep? |
|---|---|---|
| `replace(state)` :43 | `{type:"phenyl/replace", payload: state, tag}` | must keep |
| `useEntities(entityNames[])` :51 | `{type:"phenyl/useEntities", payload: entityNames, tag}` | must keep |
| `reset()` :61 | `{type:"phenyl/reset", tag}` | must keep |
| `assign(ops[])` :68 | `{type:"phenyl/assign", payload: ops, tag}` (`ops` = sp2 `GeneralUpdateOperation[]`) | must keep (the reducer's only entry point for state updates) |
| `setSession(session, user?, versionId?)` :76 | `{type:"phenyl/setSession", payload:{session, user}, tag}`. Phase 3 added a third argument `versionId`: the `versionId` key is added to the payload only when it is passed (if not passed, `undefined` or `null`, the shape is the same as before) | should keep (has the problem in §1.8) |
| `unsetSession()` :90 | `{type:"phenyl/unsetSession", tag}` | must keep |
| `follow(entityName, entity, versionId)` :97 | `{type:"phenyl/follow", payload:{entityName, entity, versionId}, tag}` | must keep |
| `followAll(entityName, entities, versionsById)` :113 | `{type:"phenyl/followAll", payload:{entityName, entities, versionsById}, tag}` | must keep |
| `unfollow(entityName, id)` :131 | `{type:"phenyl/unfollow", payload:{entityName, id}, tag}` | must keep |
| `delete(payload: IdDeleteCommand)` :145 | `{type:"phenyl/delete", payload, tag}` | must keep |
| `pushAndCommit(payload: IdUpdateCommand)` :155 | `{type:"phenyl/pushAndCommit", payload, tag}` | should keep |
| `commit(payload: IdUpdateCommand)` :165 | `{type:"phenyl/commit", payload, tag}` | must keep |
| `push(payload)` :175 | `{type:"phenyl/push", payload: {until: -1, ...payload}, tag}`. `payload = {entityName, id, until?, extra?}`. When `until` is omitted, -1 = all commits | must keep |
| `repush()` :185 | `{type:"phenyl/repush", tag}` | must keep |
| `commitAndPush(payload: IdUpdateCommand)` :192 | `{type:"phenyl/commitAndPush", payload, tag}` | must keep |
| `pull(payload: IdQuery)` :202 | `{type:"phenyl/pull", payload, tag}` (versionId is not included in the payload; the middleware fills it in from the LocalState) | must keep |
| `login(payload: LoginCommand)` :212 | `{type:"phenyl/login", payload, tag}` | must keep |
| `logout(payload: LogoutCommand)` :222 | `{type:"phenyl/logout", payload, tag}` | must keep |
| `online()` :232 | `{type:"phenyl/online"}` | should keep |
| `offline()` :238 | `{type:"phenyl/offline"}` | should keep |
| `resolveError()` :244 | `{type:"phenyl/resolveError"}` | must keep |
| `resolveUnknown({entityName, id}, mode)` (added in Phase 2) | `{type:"phenyl/resolveUnknown", payload:{entityName, id, mode}}` (no tag). `mode` is `"retry"` / `"discard"` (ADR-0009) | Added |
| `commitBatch({commits, lineage?})` (added with ADR-0020) | `{type:"phenyl/commitBatch", payload:{commits:[{entityName, id, operation, operationId?}], lineage?}, tag}`. Written by the middleware as one `phenyl/assign` (none for an empty batch: the action is passed on); an older middleware passes it on and nothing is committed | Added |
| (no method) | `{type:"phenyl/patch", payload: VersionDiff, tag}` — the `PatchAction` type (`interfaces/src/action.ts:148`) and middleware handling (`middleware.ts:88`) exist, but **ActionCreator has no `patch()`**. Users have to dispatch it by hand | should keep (type + handler) / adding it to ActionCreator is may |

All types are `*ActionOf<TM, ...>` in `@phenylene/interfaces` (`interfaces/src/action.ts:220-300`). `ActionWithTypeMap` / `GeneralAction` are the union of all actions (`:302-352`).

### 1.5 Return values and completion timing of middleware dispatch

Routing is the `switch (action.type)` in `middleware.ts:57-117`.

**Rules for return values**:

- `phenyl/replace`, `phenyl/reset`, `phenyl/assign`, and any other unknown type go to `default: return next(action)` (`:115-116`) and **return the action object synchronously, not a Promise** (confirmed by running: `dispatch(actions.assign(...))` returns `{type:"phenyl/assign", payload, tag}`, not a `Promise`).
- All other `phenyl/*` return an `async` method of `MiddlewareHandler`, so they **always return a `Promise`**.
- The Promise resolves with the value that the final `assignToState(...ops)` of each handler returns from `this.next(actions.assign(ops))`, i.e. **`{type:"phenyl/assign", payload: GeneralUpdateOperation[], tag}`** (`middleware.ts:152-154`). `payload` is the last group of ops applied. Exceptions:
  - `push` with 0 commits (`commitsToPush.length === 0`): passes the original `phenyl/push` action itself to `next(action)` and returns it. No network call, and `network.requests` is not touched (`:301-303`).
  - `repush`: an empty `assignToState()` at the end → an assign with `payload: []` (`:447`). If `unreachedCommits` is empty, it skips the loop and returns this immediately.
  - `useEntities`: `payload: []` if there is no new entityName to add.

**Completion timing**:

- All handlers are async functions, so **they run synchronously up to the first `await`**. State updates via `this.next` reach the reducer synchronously, so when control returns from `dispatch()`, the following are already reflected in the state: the result of `commit` (`:279-283`), the commit of `commitAndPush` and the tag added to `network.requests` (`:198-201`), the tag added to `network.requests` by `push`/`delete` (`:305`, `:455`), and all non-communicating actions such as `follow`/`unfollow`/`setSession`/`online`.
- The Promises of those that communicate (`commitAndPush`, `push`, `repush`, `delete`, `login`, `pushAndCommit`, `pull`, `logout`) resolve **after** receiving the HTTP response and applying the final `assign`. When they resolve, `removeNetworkRequest` is already reflected in the state.
- `repush` `await`s each unreached commit in turn and applies an `assign` for each one (`:443`) before moving to the next. Intermediate progress is visible in the state.

**Error handling (what happens where)**:

The state's `error` is a single slot; `LocalStateUpdater.error(e, tag)` `$set`s `{type, at, message, actionTag}` (`local-state-updater.ts:417-432`). It goes through `createError` (`utils/src/create-error.ts:67`), so a plain `Error` gets `at: "local"` and `type: "InvalidData"` (`constructor === Error`) or `"CodeProblem"`; server errors get `at: "server"` with `type` `BadRequest|Unauthorized|Forbidden|NotFound|InternalServer`; network failures (`http-client`) get `at: "local"`, `type: "NetworkFailed"`. `stack`/`detail` are not put in the state. It is only overwritten; it is cleared by `resolveError`/`reset` (`replace` cannot delete keys). A subsequent successful action does not clear the error (the Phase 2 exception: the engine clears an unknown-result error once the result for that Entity is known and the block is gone; ADR-0009).
Phase 2 change: when push / delete fails with a server error that does not indicate the result (the `detail.writeResult: "unknown"` mark, or an `InternalServer` without a mark) or with a malformed push response, the server error is not recorded as is; instead an unknown-result error (`type: "InvalidData"`, `at: "local"`, message starting with `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` / `DELETE_RESULT_UNKNOWN_ERROR_PREFIX`) is recorded, and pushes of that Entity are refused. It is checked immediately with a pull; if the versionId at send time comes back, the server error is recorded and the block is released (for delete, it is released if the Entity exists, regardless of the versionId). Otherwise it is resolved by a later pull, `resolveUnknown`, or following again (if the client was behind at send time, the pull cannot confirm it, and it can only be resolved by `resolveUnknown` or following again) (`docs/migration.md`, section Phase 2: request timeouts and "unknown" results). An `InternalServer` with the `"notApplied"` mark is recorded as a server error as before.

| Action | Client API failure (rejection of `client.*`) | State precondition violation (throw from `getEntityInfo`/`commit`, e.g. not followed) |
|---|---|---|
| `commitAndPush` (`:193-274`) | Recorded in `state.error`. If `NetworkFailed`, adds to `unreachedCommits` + `network.isOnline=false`. **The commit stays locally**. Tag removed in `finally` | **Promise rejects** (commit throws before the assign, so no state change, `:198-201`) |
| `push` (`:292-378`) | Same as `commitAndPush` (on `NetworkFailed`, adds unreached + offline) | **rejects** (outside the try, `:294-299`) |
| `repush` (`:385-448`) | Only recorded in `state.error` (does not go `offline`, unreached is kept). Continues to the next unreached | **rejects** (in a mid-loop iteration; earlier ones are already applied) |
| `delete` (`:453-470`) | Recorded in `state.error` (does not go offline even on `NetworkFailed`). `unfollow` only on success | N/A (does not read the state) |
| `login` (`:502-526`) | Recorded in `state.error`. On success, `setSession` (+ follows the user if `result.user` and `result.versionId` exist. From Phase 6, if the user's Entity has commits, they are kept rather than discarded: ADR-0014) | N/A |
| `logout` (`:531-537`) | **No try/catch → Promise rejects**. The state is not reset, and `error` is not recorded | N/A |
| `pull` (`:628-663`) | **No try/catch → Promise rejects**. Does not touch `network.requests`/`error` either | **rejects** (`getEntityInfo`) |
| `pushAndCommit` (`:552-616`) | Recorded in `state.error`. The commit does not go into local state | **rejects**. However, the `networkRequest` has already been added and `finally` is not reached, so **the tag remains in `network.requests`** (`:555-562`) |
| `patch` (`:542-545`) | N/A | **rejects** (entity not followed → `getEntityInfo`) |
| Others (`follow`, `followAll`, `unfollow`, `setSession`, `unsetSession`, `online`, `offline`, `resolveError`, `useEntities`, `commit`) | No communication | Only `commit` **rejects** when not followed (`LocalStateUpdater.commit` throws, `local-state-updater.ts:61-64`) |

Note: the comments at `middleware.ts:191,290,383` say "it is rolled back only on an Authorization Error", but no code implements that rollback (`Unauthorized`/`rollback` appear only in comments in src). In reality, for errors other than `NetworkFailed`, it only sets state.error and the commits are kept.

Keep?: the shape of return values (`Promise<assign action>`, a synchronous action for default), the 4 fields of `state.error`, and the special handling of only `NetworkFailed` are behaviors user code (`await dispatch`, `state.phenyl.error`) may depend on, so they are **must keep**. That `logout`/`pull` reject is *should keep* (if changed, announce it as a breaking change). The leftover tag and discarded commit result of `pushAndCommit` (§1.8) are **may change** (bugs).

### 1.6 Shape of LocalState / reducer

The shape is `interfaces/src/local-state.ts:39-51` (`LocalState<RM, AM>`):

```
{ entities: { [entityName]: { [id]: { origin, versionId: string|null, commits: op[], head: E|null } } },
  network: { requests: string[]; isOnline: boolean },
  unreachedCommits: { entityName, id, commitCount }[],
  error?: { type, at, message, actionTag },   // typed as PhenylError, but only the 4 fields on the left are actually stored
  session?: Session | null }
```

- Initial value (`reducer.ts:20-30`): `entities: {}`, `unreachedCommits: []`, `network: {requests: [], isOnline: true}` (no `error`/`session` keys). **must keep** (the format is fixed on the assumption that some users persist it).
- reducer (`reducer.ts:33-66`): `state == null` → initial state (does not look at the action type, `:43-44`) / `phenyl/replace` → `{...state, ...payload}` / `phenyl/reset` → initial state / `phenyl/assign` → `update(state, ...payload)` (sp2) / others → unchanged. **must keep**.
- `head` is `null` when there are no commits (`LocalStateUpdater.follow` `:123-139`, `synchronize` `:337-351`). `LocalStateFinder.getHeadEntity` is equivalent to `head ?? origin` (`local-state-finder.ts:64`). Users who read `head` directly need to account for null.

### 1.7 Static methods of LocalStateFinder / LocalStateUpdater

`LocalStateFinder` (`local-state-finder.ts`, all `(state: LocalStateOf<TM>, ...)`):

| Method | Signature / behavior | Keep? |
|---|---|---|
| `hasEntityField(state, entityName)` :19 | `state.entities[entityName] != null` | should keep |
| `hasEntity(state, {entityName, id})` :29 | boolean | should keep |
| `getHeadEntity(state, {entityName, id})` :46 | `head ?? origin`. **throws** if entityName/id is missing (`:52-62`) | should keep |
| `getEntityInfo(state, {entityName, id})` :72 | `{origin, versionId, commits, head}`. **throws** if missing | should keep |
| `hasDiffBetweenOriginAndHead(state, query)` :92 | `getHeadEntity !== origin` (reference comparison) | may change (reference comparison is unstable with `head: null`/rebuilding) |

`LocalStateUpdater` (`local-state-updater.ts`, all pure functions returning a `GeneralUpdateOperation`. **The paths/shape of the returned ops are the contract for the reducer input**, and the test `redux/test/spec/local-state-updater.test.ts` fixes them with deepStrictEqual):

| Method | Line | Key points of the generated op | Keep? |
|---|---|---|---|
| `initialize(state, entityName)` | 34 | `$set: {"entities.<name>": {}}` | must keep |
| `commit(state, IdUpdateCommand)` | 49 | `$push commits`, `$set head=update(headEntity, op)`. Throws if not followed | must keep |
| `revert(state, {entityName,id,operations})` | 85 | Removes the matching op from commits and recomputes head | may change (unused in src, only in tests) |
| `follow(state, entityName, entity, versionId)` | 123 | `$set entities.<name>.<id> = {origin: entity, versionId, commits: [], head: null}` | must keep |
| `unfollow(state, entityName, id)` | 144 | `$unset` | must keep |
| `addUnreachedCommits(state, {entityName,id,commitCount})` | 159 | `$push unreachedCommits` with `commitCount` minus what is already queued. `{}` if the difference is 0 or less | must keep |
| `removeUnreachedCommits(state, commit)` | 189 | `$pull ... {$in:[commit]}` | must keep |
| `clearUnreachedCommitsByEntityInfo(state, entityName, id)` | 208 | `$pull {entityName, id}` | must keep |
| `networkRequest(state, tag)` / `removeNetworkRequest(state, tag)` | 229 / 243 | `$push network.requests` / `$set network.requests = removeOne(...)` (recomputes the array depending on the state) | must keep |
| `patch(state, VersionDiff)` | 262 | Only when prevVersionId matches. **Does not apply an op**; advances `versionId` and recomputes head (`:276`). `{}` on mismatch | should keep (§1.8: incomplete today, but fixed by tests) |
| `rebase(state, PushCommand-like)` | 296 | Applies master ops to origin; recomputes head if there are commits, otherwise `head: null` | must keep |
| `synchronize(state, pushCommand, localCommits)` | 327 | Applies master ops + the sent localCommits to origin, and rebuilds the remaining commits (`commits.slice(localCommits.length)`) and head | must keep |
| `followAll(state, entityName, entities, versionsById)` | 358 | Merges all entities into one `$set` | must keep |
| `setSession(state, session, user, versionId?)` | 382 | `$set session`. Follows the user only when `user != null && versionId != null` (`:395`). The engine (`login` / `setSession`) checks the commits of the user's Entity before following with this function, and keeps them if there are any (ADR-0014). This function itself is unchanged | should keep |
| `unsetSession()` | 406 | `$unset session` | must keep |
| `error(e, actionTag)` | 417 | `$set error = {type, at, message, actionTag}` | must keep |
| `online()` / `offline()` | 437 / 448 | `$set network.isOnline` | must keep |
| `resolveError()` | 459 | `$unset error` | must keep |

### 1.8 Compatibility caveats found in redux

1. (Phase 3 added `ActionCreator.setSession(session, user, versionId)`. The Redux-backed client's `setSession` passes `versionId`. The following is the case where `versionId` is not passed.) `ActionCreator.setSession(session, user)` does not put `versionId` in the payload, so the handler (`middleware.ts:668-675`) calls `LocalStateUpdater.setSession(..., versionId=undefined)`, and **even if `user` is passed, it is not followed in entities** (confirmed by running: `entities` stayed `{a:{}}`, and only `session` was set). On a successful `login`, `result.versionId` is used, so the user is followed. → Users who pass a user to `setSession` may not be getting the behavior they intend. Fixing it is a behavior change (may change, but announce the impact).
2. `phenyl/patch` does not update origin because the VersionDiff has no op; it only updates `versionId` (`local-state-updater.ts:276`). Subsequent `pull`s use the new `versionId` as the base, which can lead to **missing server diffs** (guess: actual harm depends on usage where a patch typically runs before a `pull`). The tests `local-state-updater.test.ts:285-305` / `middleware.test.ts:719-745` fix the current behavior.
3. `pushAndCommit` discards the return value of `LocalStateUpdater.commit(...)` (`middleware.ts:558`). As for the intent (commit after the push succeeds), the result is correct, but because it pushes `commits` + the new operation together and `synchronize`s the result, **existing unsent commits are sent along with it**. This is not documented.

---

## 2. Main types of @phenylene/interfaces

`@phenylene/interfaces` has no runtime code (`lib/index.js` is effectively empty); it is types only. `src/index.ts` has 39 `export *` lines (including a self-reference to `./index`). **Type changes here propagate to the compilation of all packages + all users, so they are basically must keep**.

| Type | Definition | Shape / role | Keep? |
|---|---|---|---|
| `GeneralTypeMap` | `type-map.ts:58-63` | `{ entities: GeneralEntityRestInfoMap; customQueries: GeneralCustomMap; customCommands: GeneralCustomMap; auths: GeneralAuthCommandMap }` | must keep |
| TypeMap helpers (entity) | `entity-rest-info-map.ts` | `EntityNameOf` :207, `EntityRestInfoMapOf` :101, `RequestEntityMapOf` :108, `ResponseEntityMapOf` :117, `EntityRestInfoOf` :124, `RequestEntityOf` :137, `ResponseEntityOf` :150, `EntityExtraParamsOf` :163, `EntityExtraResultOf` :185, `ReqRes` :79, `GeneralEntityMap` :28 | must keep |
| TypeMap helpers (auth) | `auth-command-map.ts` | `AuthCommandMapOf` :36, `UserEntityNameOf` :55, `NonUserEntityNameOf` :62, `AuthCredentialsOf` :70, `AuthSessionOf` :87, `AllSessions` :109, `ResponseAuthUserOf` :127 | must keep |
| TypeMap helpers (custom) | `custom-map.ts` | `CustomQueryMapOf` :52, `CustomQueryNameOf` :65, `CustomQueryParamsOf`/`ResultValueOf`/`ExtraParamsOf`/`ExtraResultOf` :73-127, command versions :146-232 | must keep |
| `RestApiClient<TM>` | `client.ts:499-504` | `RestApiEntityClient<EntityRestInfoMapOf<TM>> & CustomClient<...> & AuthClient<...> & RestApiHandler<TM>`. `find/findOne/get/getByIds/pull/insertOne/insertMulti/insertAndGet/insertAndGetMulti/updateById/updateMulti/updateAndGet/updateAndFetch/push/delete`(:186-306), `runCustomQuery/runCustomCommand`(:416), `login/logout`(:469), `handleRequestData`. Each method takes `sessionId?: string \| null` as its last argument | must keep (the `redux` middleware depends on this shape) |
| `GeneralRestApiClient` | `client.ts:511` | Version without type parameters | should keep |
| `PushCommand<EN, EP>` | `command.ts:89-96` | `{ entityName: EN; id: string; operations: GeneralUpdateOperation[]; versionId: string \| null; extra?: EP }` | must keep (wire format) |
| `PushCommandResult<E, ER>` | `command-result.ts:61-81` | `{n, hasEntity: 0, operations, versionId: string, prevVersionId: string\|null, extra?} \| {n, hasEntity: 1, entity: E, versionId, prevVersionId, extra?}` (the discriminant key `hasEntity` is a number `0\|1`) | must keep (wire format) |
| `PullQuery<EN, EP>` | `query.ts:34-41` | `{ entityName; id; versionId: string \| null; extra? }` | must keep |
| `PullQueryResult<E, ER>` | `query-result.ts:29-39` | `PulledPullQueryResult {pulled: 1, operations, versionId: string\|null, extra?} \| SingleQueryResult {entity, versionId, extra?, pulled?: undefined}` (discriminant key `pulled`) | must keep |
| `IdQuery`, `IdUpdateCommand` | `query.ts`, `command.ts:59-68` | `IdUpdateCommand = {entityName; id; operation; filter?; extra?}` (the payload of redux's commit family) | must keep |
| `LoginCommand` / `LogoutCommand` | `command.ts:150-168` | `{entityName, credentials, extra?}` / `{sessionId, userId, entityName, extra?}` (**logout also requires `userId`**) | must keep |
| `LoginCommandResult` | `command-result.ts:89-99` | `{session, user: E\|null, versionId: string\|null, extra?}` | must keep |
| `VersionDiff<EN>` | `versioning.ts:26-31` | `{ entityName: EN; id: string; prevVersionId: string; versionId: string }` (contains no op). `EN` has default `string` (marked TODO for removal) | must keep (WebSocket wire format. For the `updateMulti` family, an extra `operation` field is added at runtime: `rest-api/src/create-version-diff.ts:121`) |
| `VersionDiffPublisher` / `VersionDiffSubscriber` / `VersionDiffListener` | `versioning.ts:57-65` | `publishVersionDiff(vd)` / `subscribeVersionDiff(listener)` | should keep (replacement point for scale-out) |
| `EntityMetaInfo` / `EntityVersion` | `versioning.ts:7-23` | `{versions: {id, op: string}[]; locked?: {timestamp, clientHeadVersionId, ops: string[], id?, renewedAt?, checkedAt?}}` (the last three added in 5.0.0, ADR-0022) — the `_PhenylMeta` stored in the DB | **must keep** (persisted data format; changing it requires a migration) |
| `TransactionalEntityClient<M>`, `TransactionalPhenylClients<TM>`, `EntityTransactionOptions` | `client.ts` (added in 5.0.0, ADR-0021) | `EntityClient<M>` with `transaction(fn, { maxRetryTimeMsec? })`, `outsideTransaction(fn)` and `releasePushLocks({ entityName, olderThanMsec? })` (ADR-0022). `EntityClient` itself does not have it, so that its implementers keep compiling | must keep |
| `DbClient#attemptTransaction?`, `DbTransactionOutcome<R>` | `db-client.ts` (added in 5.0.0, ADR-0021) | Optional member: runs a function once in a transaction and returns `committed` / `aborted` (`retryable`) / `unknown` / `unsupported`. `push` uses it too (ADR-0022) | must keep (implemented by third-party DbClients; must stay optional) |
| `DbClient#updateById` / `updateAndGet`: `filter` | `db-client.ts` | Since 5.0.0 (ADR-0022), `push` relies on it: atomic with the update; equality and `$exists` on dotted paths, also with an array index. `updateAndGet` returns the entity as its update left it | must keep (implemented by third-party DbClients) |
| `PushValidation` | `versioning.ts:72-76` | `(command, entity, masterOperations?) => void` (rejects by throwing) | should keep |
| `LocalState` family | `local-state.ts` | `LocalEntityInfo` :18, `LocalEntityInfoById` :25, `LocalEntityState` :29, `UnreachedCommit` :33, `LocalState` :39, `LocalStateOf` :53, `GeneralLocalState` :58 | must keep |
| Action family | `action.ts` | `AssignAction`, `ReplaceAction`, `ResetAction`, `UseEntitiesAction`, `CommitAction`, `PushAction`, `RePushAction`, `CommitAndPushAction`, `DeleteAction`, `FollowAction`, `FollowAllAction`, `LoginAction`, `LogoutAction`, `PatchAction`, `PullAction`, `PushAndCommitAction`, `ResolveErrorAction`, `SetSessionAction`, `UnfollowAction`, `UnsetSessionAction`, `OnlineAction`, `OfflineAction` and each `*Of<TM,...>`, `ActionWithTypeMap`/`GeneralAction` | must keep |
| Definition family | `entity-definition.ts`, `user-definition.ts`, `custom-query-definition.ts`, `custom-command-definition.ts`, `functional-group.ts` | `GeneralDefinition { authorize?, normalize?, validate?, wrapExecution? }`, `UserDefinition.authenticate` required, `FunctionalGroup<TM> = Partial<{users, nonUsers, customQueries, customCommands}>` | must keep (entry points for server extension) |
| `OlderFunctionalGroup` etc. | `older-functional-group.ts` | Old format referenced from nowhere | may change |
| Error types | `error.ts` | `ServerErrorType` = BadRequest/Unauthorized/Forbidden/NotFound/InternalServer, `LocalErrorType` = NetworkFailed/InvalidData/CodeProblem, `PhenylError`, `ErrorResponseData {type:"error", payload: ServerError}` (`response-data.ts:301`) | must keep (redux branches on `NetworkFailed`) |
| `HttpClientParams` | `http-client.ts:1-11` | `{url, sessionId?, modifyPath?}`. **`sessionId` is declared but `PhenylHttpClient` does not read it** (`http-client/src/index.ts:61-65` reads only `url`/`modifyPath`) | should keep (type) / implementation may change |

---

## 3. Public exports of other packages

### 3.1 @phenylene/http-client

| Export | Contents | Keep? |
|---|---|---|
| `default` `PhenylHttpClient<TM>` (`http-client/src/index.ts:37`) | `extends PhenylRestApiClient<TM>`. `new PhenylHttpClient({ url, modifyPath? })`. `handleRequestData` (`:66`) does `encodeRequest` → `fetch(url + modifyPath(path) + qs, {method, headers, body})` → `decodeResponse`. A rejection from `fetch` is converted to `createLocalError(e, "NetworkFailed")` and thrown (`:81`). `requestText(path, params?)` (around `:101`) fetches text from an arbitrary path | must keep |
| Inherited API | `find/findOne/get/getByIds/pull/insert*/update*/push/delete/runCustomQuery/runCustomCommand/login/logout` (`utils/src/phenyl-rest-api-client.ts`). When the server returns `type:"error"`, throws `createServerError(payload)` | must keep |

**There are no named exports** (default only).

### 3.2 @phenylene/rest-api

| Export | Contents | Keep? |
|---|---|---|
| `default` `PhenylRestApi<TM>` (`rest-api/src/index.ts:1-2`) | `new PhenylRestApi(functionalGroup, { entityClient, sessionClient?, versionDiffPublisher? })` (`phenyl-rest-api.ts:55-74`). Public members: `entityClient`, `sessionClient`, `versionDiffPublisher`, `client` (getter), `handleRequestData(reqData)`, `createDirectClient()` | must keep |
| Private | The `DefinitionExecutor` group (`definition-executor.ts`); `createVersionDiff` is not exported from index | may change |

Shape of error responses: authorize false → `{type:"error", payload: ServerError(type:"Unauthorized")}` (HTTP 401); validate failure → `BadRequest` (400), but with a typo in the message (`validationError.mesage`, `:109-112`. **Fixed in Phase 5 (D7)**: `"Validation Failed. <message>"`); Definition not registered → `NotFound` (404). **must keep** (users branch on status codes and error types).

### 3.3 @phenylene/central-state

`central-state/src/index.ts`:

| Export | Contents | Keep? |
|---|---|---|
| `PhenylEntityClient<M>` | `new PhenylEntityClient(dbClient, { validatePushCommand? })`. Implements `EntityClient<M>`. Locking/versioning/`pull`/`push` | must keep |
| `PhenylEntityClient#transaction(fn, { maxRetryTimeMsec? })` (added in 5.0.0, ADR-0021) | Implements `TransactionalEntityClient<M>`. All writes made through `tx`, or none; runs `fn` again on a conflict; refuses parallel calls of `tx` and the outer client inside `fn`; errors marked `detail.writeResult` | must keep |
| `PhenylEntityClient#outsideTransaction(fn)` (added in 5.0.0, ADR-0021) | Runs `fn` and all it starts outside of any running transaction; returns what `fn` returns | must keep |
| `PhenylEntityClient#releasePushLocks({ entityName, olderThanMsec? })` (added in 5.0.0, ADR-0022) | Removes the push locks that crashed 4.x servers left; returns `{ released: string[]; skipped: { id, retryAfterMsec }[] }` | must keep while an upgrade from 4.x is supported |
| `PhenylEntityClientOptions` | `{ validatePushCommand?: PushValidation<M>; pushLockExpiryMsec?: number }` (the latter added in 5.0.0, only for DbClients without transactions; at least 1,000). How often `validatePushCommand` runs for one push, and which calls `push` makes to the DbClient, may change | must keep |
| `PhenylSessionClient<AM>` | `new PhenylSessionClient(dbClient)`. `get/create/set/delete`, protected `discardExpired(id)` (added in 5.0.0). Reserved entity name `_PhenylSession` | must keep (`_PhenylSession` is a persisted data name) |
| (not exported) `Versioning` | Static helpers. `createPullQueryResult`, `createPushCommandResult` etc. | may change (not exported from index, but its behavior determines the wire format) |
| Default `validatePushCommand` | Rejects `masterOperations == null` (`entity-client.ts:373-383`) | should keep (behavior; if relaxed, consider the compatibility impact) |

Storage format on the DB side: `_PhenylMeta.versions` holds the latest 100 entries (`$slice: -100`, `versioning.ts:176`), and `op` is `JSON.stringify(operation)`. During a push, `_PhenylMeta.locked` is added (since 5.0.0 only on databases without transactions, for several operations; ADR-0022). A lock of 4.x, which has no `id`, must be respected as long as 4.x servers may run on the same database. **must keep (persisted data)**.

### 3.4 @phenylene/mongodb

> Added 2026-12-18 (change after the snapshot): the MongoDB Node.js driver was updated from 4.17 → 7.10 (ADR-0013, `migration.md`).

| Export | Contents | Keep? |
|---|---|---|
| `connect(url, dbName, mongoClientOptions?)` | Returns a `MongoDbConnection`. The third argument is the driver's `MongoClientOptions` | should keep (shape of the arguments; the option type changes with the driver's major version) |
| `PhenylMongoDbClient` / `createEntityClient` / `PhenylMongoDbEntityClient` / `createPhenylClients` | MongoDB implementations of `DbClient` / `EntityClient`. `watch()` returns the driver's `ChangeStream` | must keep |
| Transactions (added in 5.0.0, ADR-0021) | `transaction` of the entity clients; refused on a standalone server. Uses the optional `MongoDbConnection#dbClient` | must keep |
| Storage format | `id` is stored in `_id`. A 24-character lowercase hex string becomes an `ObjectId`; anything else stays a string. Converted back to `id` (string) when read | must keep (persisted data) |

Because the driver's types (`MongoClientOptions`, `Collection`, `ChangeStream`) are exposed, a major driver update is a breaking type change for users. Compatibility with the server is determined by the driver version (official support for MongoDB 8.0 requires driver 6.9 or later).

---

## 4. HTTP wire protocol (http-rules)

> **From Phase 5 on, the conventions in this section are pinned by a golden test**: `modules/express/test/wire-protocol.golden.test.ts`
> (cases in `wire-protocol/cases.ts`, expected values in `wire-protocol/expected.ts`). For all methods and representative errors, it fixes
> the request that `PhenylHttpClient` sends and the status and JSON body returned by the 2 express middlewares and `@phenylene/http-server` (identical across the 3 fronts).
> A change in expected values is a change in the wire, and a row is added to `migration.md`. Phase 5 changed 4 things: D7, D9, D35 and D36 (`migration.md` "Phase 5"). In 5.0.0, D45 was also changed (non-string values in the query string are rejected with 400; `migration.md` "Rejecting non-string query string values").
> Facts confirmed by tests (these replace the guesses in this section):
>
> - All 4 insert methods (insertOne / insertMulti / insertAndGet / insertAndGetMulti) return **201**. Until Phase 5, insertOne / insertMulti returned 200 (D35; fixed in Phase 5, a breaking change of the wire; `migration.md` "Phase 5").
> - The error body is `{type:"error", payload:{ok:0, at:"server", type, message, stack, detail}}`. Failures that went through `PhenylRestApi` have
>   `detail.writeResult` (`"notApplied"` / `"unknown"`, ADR-0009). Decode failures (path depth exceeded, etc.) do not.
>   An `Error` without a type is inferred as `BadRequest` (400); other classes as `InternalServer` (500) (a failure of the default push validation is 400).
> - logout: returns `{ok:1}` even for an unknown sessionId (200; confirmed by running with memory-db, and mongodb is the same because it does not look at the deleted count). `PhenylSessionClient#delete` does not check existence.
>   **This is taken as the intended behavior (idempotent; decided in Phase 5)**: logout with an expired or deleted session also succeeds. 400 (`"sessionId not found"`, `writeResult: "unknown"`) happens only when there is no `sessionId` (null) (confirmed by running; fixed by the golden test).
> - The `prevVersionId` of a push with multiple ops is the version right before the last op, not the one before the push (D12. **Decided not to change it**; reasons in §5-10 below).
> - Phase 6 (ADR-0012, additions only): a push with `operationIds` has `appliedOperationIds` / `duplicateOperationIds` in its response, and `hasEntity: 1` when duplicates were skipped.
>   With `respondWithOperationIds: false` on `PhenylRestApi` (recording mode; for rolling deployments), deduplication is the same but the response lacks these 2 fields.
>   A sequence of IDs that cannot be deduplicated is 400 `BadRequest` (`writeResult: "unknown"`), and invalid `operationIds` are 400 (`"notApplied"`). A push without `operationIds` is the same as before (existing cases unchanged).
> - In updateMulti / updateAndFetch, all updated Entities have the same new versionId.
> - A single DELETE (no body) also gets `Content-Type: application/json`. `?sessionId=` takes precedence over the `authorization` header.
> - content-type: the 2 express middlewares use `application/json; charset=utf-8`; `@phenylene/http-server` uses `application/json`.
>   The only response headers Phenyl adds on all 3 fronts are `content-type` and `content-length` (excluding `date`, `connection`, `keep-alive`, and express's `etag` and `x-powered-by`; checked with POST, PUT and errors).
>   The only request headers `PhenylHttpClient` adds are those from `encodeRequest` (`Content-Type`, `authorization`) (excluding default headers of the fetch implementation).
> - A POST whose body is invalid JSON is `InternalServer` (500, because `SyntaxError` is not a plain `Error`), and since it is a decode failure it has no `writeResult`.
> - Paths other than `/api/`: the 2 express middlewares call `next()` (express's default 404 HTML); `@phenylene/http-server` returns `ServerLogic`'s default 404 text.
> - Every value in the query string must be a single string (D45; changed in 5.0.0, a breaking change of the wire; `migration.md` "Rejecting non-string query string values").
>   A repeated key (`?sessionId=a&sessionId=b`; becomes an array on the 3 fronts and in `@phenylene/lambda-adapter`) is 400 `BadRequest` for any key (a decode failure, so no `writeResult`).
>   Bracketed keys that express's qs nests (`?d[x]=1`, and also `?x[]=1`, which Phenyl does not read; even if not repeated) are also 400 in the 2 express middlewares. `@phenylene/http-server` (Node's querystring) and API Gateway do not nest them, so they are ignored as an unknown key named `"d[x]"`.
>   Through `ServerLogic` (`createPhenylMiddleware`, http-server, lambda-adapter), the same 400 happens for paths other than `/api/` too. The only query key `PhenylHttpClient` sends is `d` (confirmed by the golden test).

Encoding: `http-rules/src/encode-request.ts`; decoding: `decode-request.ts`; status: `get-status-code.ts`. All API paths start with `/api` (`isApiRequest` = `path.slice(0,5) === "/api/"`, `encode-request.ts:219-221`). `ServerLogic`/`PhenylHttpClient` can transform the prefix with `modifyPath`. The maximum path depth is `/api/<a>/<b>` (3 or more segments throw, `decode-request.ts:374-378`).

Common points:

- Session: the client sends the **`authorization: <sessionId>`** header (no scheme such as `Bearer `). The server gives priority to the `?sessionId=` query, then the header (`decodeSessionId` `:344-353`).
- The payload of GET/DELETE is the **query string `d=<JSON>`** (`createQsParams` `encode-request.ts:227-231`; `undefined` is serialized as `null`). `PhenylHttpClient` applies `encodeURIComponent`. The payload of POST/PUT is a JSON body (`Content-Type: application/json`).
- Success JSON: `{type: <method>, payload: <Result>}`. Error JSON: `{type: "error", payload: ServerError}` (`ErrorResponseData`). Status: the insert family (`insertOne`/`insertMulti`/`insertAndGet`/`insertAndGetMulti`) 201; errors BadRequest 400 / Unauthorized 401 / Forbidden 403 / NotFound 404 / others 500; everything else 200 (`get-status-code.ts`). Until Phase 5, the 201 check looked at a type `"insert"` that does not exist, so `insertOne`/`insertMulti` returned 200 (D35). `PhenylHttpClient` does not look at the status (`decodeResponse` reads only the body).
- Responses have `content-type: application/json` + `content-length` (`encode-response.ts`).

| Operation | Method / path | How the payload is carried | Keep? |
|---|---|---|---|
| `find` | GET `/api/<entity>/find` | `d` = `WhereQuery` JSON | must keep |
| `findOne` | GET `/api/<entity>/findOne` | `d` | must keep |
| `get` | GET `/api/<entity>/<id>` | No query. **A GET with empty `d` (no key) is treated as get-by-id** (`decode-request.ts:86-94`) | must keep |
| `getByIds` | GET `/api/<entity>/getByIds` | `d` = `{ids}` | must keep |
| **`pull`** | GET `/api/<entity>/pull` | `d` = `PullQuery` JSON `{entityName,id,versionId,extra?}` | must keep |
| `insertOne`/`insertMulti` | POST `/api/<entity>/insertOne` / `insertMulti` | Body `{entityName, value}` / `{values}`. If the path is only `/api/<entity>`, decided by the presence of `value`/`values` (`:151-156`) | must keep |
| `insertAndGet` / `insertAndGetMulti` | POST `/api/<entity>/insertAndGet` / `insertAndGetMulti` | Body | must keep |
| `updateById` | PUT `/api/<entity>/updateById` (the abbreviated `/api/<entity>` and `/api/<entity>/<id>` are also accepted: an unrecognized second segment is treated as the id and `operation` is required, `:232-261`) | Body `IdUpdateCommand` | must keep |
| `updateMulti` / `updateAndGet` / `updateAndFetch` | PUT `/api/<entity>/<method>` | Body | must keep |
| **`push`** | PUT `/api/<entity>/push` | Body `PushCommand` JSON `{entityName,id,operations,versionId,operationIds?,extra?}`. Response `{type:"push", payload: PushCommandResult}` (`appliedOperationIds` / `duplicateOperationIds` are added only if `operationIds` was sent; Phase 6, ADR-0012) | must keep (`operationIds` is an addition only) |
| `delete` (single) | DELETE `/api/<entity>/<id>` | No body. Only commands with `payload.id` | must keep |
| `delete` (multiple) | DELETE `/api/<entity>/delete` | `d` = MultiDeleteCommand. With an empty payload it is not treated as delete and throws (`:282-309`) | must keep |
| `runCustomQuery` | GET `/api/<queryName>` | `d` = `{name?, params, extra?}` (throws if `name` does not match the URL) | must keep |
| `runCustomCommand` | POST `/api/<commandName>` | Body `{name?, params, extra?}` | must keep |
| **`login`** | POST `/api/<userEntityName>/login` | Body `LoginCommand` `{entityName, credentials, extra?}`. Response `{type:"login", payload:{session, user, versionId}}` | must keep |
| **`logout`** | POST `/api/<userEntityName>/logout` | Body `LogoutCommand` `{sessionId, userId, entityName, extra?}`. Response `{type:"logout", payload:{ok:1}}`. 200 `{ok:1}` even for an unknown or deleted sessionId (idempotent; fixed by the golden test). 400 only when there is no `sessionId` (null) | must keep |

Other conventions:

- **Conflicting names**: an entity whose id is the same as a reserved word in the second segment (`find`, `findOne`, `getByIds`, `pull`, `login`, ...) is ambiguous for GET (`get`) and single DELETE. Ids containing `/` also cannot be handled because of the path depth limit (guess).
- Non-API paths (other than `/api/`) go to `ServerLogic`'s `customRequestHandler` (default 404 text) (`server-logic.ts:80-101`). api-explorer receives `/explorer` here.
- Query string: `EncodedHttpRequest.qsParams` has string values only. Adapters pass the query parsed by the HTTP framework to `ServerLogic#handleRequest` as an `UncheckedHttpRequest` (`qsParams: unknown`), and `toQueryStringParams` (http-rules) checks it. `decodeRequest` also does the same check first. Non-string values are 400 `BadRequest`.
- The default `pathRegex` of the `express` middleware is `^/api/.*$` (`createPhenylApiMiddleware`) / `^/api/.*$|^/explorer($|/.*$)` (`createPhenylMiddleware`). The body limit is `6mb` (`express/src/index.ts:30,52`).

### WebSocket (VersionDiff delivery) conventions

`interfaces/src/websocket.ts`:

- Client → server: `{reqData: GeneralRequestData, tag}` or `{subscription: {method:"subscribe", payload:{entityName,id}, sessionId?}, tag}`.
- Server → client: `{resData, tag}` / `{subscriptionResult:{entityName,id,result:boolean,ttl?}, tag}` / `{versionDiff}` (no tag; pushed to subscribers) / `{error, tag}` (`tag` is always `null`: a shadowing bug at `websocket-server.ts:69,73,119`).
- Keep?: the message format is **must keep**; internal values such as timeouts are may change.

---

## 5. Key compatibility findings (summary)

1. The public name is `createRedux` (`createPhenylRedux` is private). Neither the README nor the docs explain either, and the README usage example puts the reducer at the root, so it **does not work as is** (confirmed by running).
2. Dispatch return values are of two mixed kinds: `assign/replace/reset` return an action synchronously; other `phenyl/*` return Promise<assign action>. Only `logout` and `pull` reject on failure; the other communicating actions put the failure in `state.error` (and resolve). Users who judge success only by `await dispatch(...)` resolving will miss failures of `push` etc. (they need to look at state.error).
3. `VersionDiff` has no op, and `patch` advances only the versionId without updating origin (pinned by tests). Only the server-side `updateMulti` family adds an extra `operation` property at runtime. The type and the reality do not match.
4. The server's default push validation rejects `versionId: null` / a versionId that is too old. `PushCommandResult.hasEntity: 1` (returning the full entity) is reachable only with a custom validator, and `_PhenylMeta` leaks into it (confirmed by running). **The `_PhenylMeta` leak was fixed in Phase 5 (D9).**
5. `ActionCreator.setSession(session, user)` does not register the user in the state (confirmed by running). `ActionCreator.patch` does not exist.
6. `HttpClientParams.sessionId` is in the type but the implementation ignores it.
7. The persisted data format (`_PhenylMeta.versions` with 100 entries, `op` as a JSON string, `_PhenylMeta.locked`, the `_PhenylSession` entity) and the wire format (§4) are more costly to change than the type definitions.
8. The `types` field in `websocket-client`'s `package.json` points to a path that does not exist (`lib/esm/index.d.ts`), so TypeScript users most likely get no types today (confirmed: the file does not exist. TS resolution was not actually run, so this part is a guess). **Fixed by ADR-0018 (D15)**: `types` is `lib/index.d.ts`, and the per-condition declarations in `exports` are checked with `@arethetypeswrong/cli`.
9. For a push of a single op, the server saves the merged op (including the lock release `$unset: {"_PhenylMeta.locked": ""}`) as is in `_PhenylMeta.versions[].op` (`central-state/src/entity-client.ts:293-304`). In subsequent `pull`/`push` responses with `hasEntity: 0` / `pulled: 1`, that op is returned to clients as part of `operations` (confirmed by running: `{"$set":{"name":"y"},"$unset":{"_PhenylMeta.locked":""}}`). In other words, an internal metadata operation leaks onto the wire. Clients apply it to origin, so the `$unset` of `_PhenylMeta.locked` runs, but it is effectively harmless if origin has no `_PhenylMeta` (confirmed: sp2's `$unset` does nothing for a path that does not exist. Even with an origin that has `_PhenylMeta` (the D9 path), `locked` is already gone, so nothing changes). New client/server implementations need to agree that they do not break when receiving this op (or do not send it). **Fixed in Phase 5 (D36)**: new versions store only the pushed op, and versions stored before the fix are returned with the `"_PhenylMeta.locked"` of `$unset` removed when read.
10. For a push with multiple ops, the `prevVersionId` of the result is an intermediate version, not "the version before the push" (confirmed by running). `VersionDiff.prevVersionId` is the same, so the `prevVersionId` match check of `phenyl/patch` can fail. **Not changed in Phase 5, and fixed by the golden test**: the current `@phenylene/sync-client` does not use the push's `prevVersionId`, and push VersionDiffs have no operation so they are not applied by `patch`. On the other hand, v4.2.0's `@phenyl/redux` advances only the versionId when `prevVersionId` matches (D4), so changing it to the version before the push would make old clients drift between origin and versionId for multi-op pushes as well. **Decided not to change it (Phase 5)**: (1) D4 of v4.2.0 clients would trigger and the state would drift; (2) push VersionDiffs have no operation, so even with a correct `prevVersionId`, neither new nor old clients can apply the diff (just advancing the versionId does not make it correct); (3) this is handled by the new protocol of Phase 6 (operation ID), including whether to make 1 push = 1 version.
11. `getStatusCode` returned 201 only when `type` was `"insert"` / `"insertAndGet"` / `"insertAndGetMulti"`. The actual types are `insertOne`/`insertMulti`, so they returned 200 (confirmed by running: `getStatusCode({type:"insertOne"})` → 200, `insertAndGet` → 201). **Fixed in Phase 5 so that all 4 insert methods return 201 (D35)**. This is a breaking change of the wire, so it is to be released in a major version (`migration.md` "Phase 5").
