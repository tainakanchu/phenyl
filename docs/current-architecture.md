# Phenyl 現行アーキテクチャ (v4.2.0 時点)

> **このドキュメントは Phase 1 着手前（v4.2.0, commit 3cbcd16）のスナップショットである。Phase 1 での変更は synchronization.md §7 と migration.md を参照。**

調査日: 2026-12-17。対象: `/home/user/phenyl` (yarn v1 workspace + turbo + lerna-lite)。
ソースコードは一切変更していない。行番号は調査時点のもの。
「LOC」は `modules/<name>/src` 配下の `.ts/.tsx` の総行数 (空行・コメント含む)、「テスト LOC」は `test/` 配下。
テスト状態は 2026-12-17 に各モジュールで `npx jest --runInBand --silent` を実行した結果 (mongodb 除く)。

> 注: 本書は Phase 0 の調査時点で git 追跡済みだった 18 モジュールのみを扱う。
> `modules/sync-core/`（`@phenylene/sync-core`）は Phase 1 で追加された純粋関数パッケージであり（commit 7792073）、
> 本書の対象外。内容は `modules/sync-core/README.md` と `architecture.md` を参照。

---

## 1. モジュール一覧

全モジュールは `@phenyl/<name>`（5.0.0 から `@phenylene/<name>`。ADR-0019）、バージョンは 4.2.0 (`interfaces` / `rest-api` / `utils` のみ 4.1.0)。
出力は全て CommonJS (§5 参照)。

| モジュール | 責務 | 主な export | 実行時 deps (外部) | 内部 deps (@phenylene/*, dependencies) | src LOC / test LOC | テスト状態 |
|---|---|---|---|---|---|---|
| interfaces | 全パッケージ共有の型定義のみ (実行時コードなし)。`GeneralTypeMap` 系、Request/Response、LocalState、Action、Definition、VersionDiff 等 | `modules/interfaces/src/index.ts` の `export *` 39 行 (自己 re-export `./index` を含む) | sp2 | なし | 4443 / 0 (type-test 3 ファイル) | `tsc -p tsconfig.type-test.json` で型テスト（type-test 配下の全ファイルを package の strict 設定で検査。D37） |
| utils | エラー生成、`PhenylRestApiClient` 抽象基底、`PhenylRestApiDirectClient`、request 検証、ランダム ID | `createError/createServerError/createLocalError`, `PhenylRestApiClient`, `createDirectClient`, `PhenylRestApiDirectClient`, `switchByRequestMethod`, `randomString*`, `timeStampWithRandomString`, `visitEntitiesInResponseData`, `assert*` (request-assertion) (`utils/src/index.ts`) | sp2 | interfaces | 1372 / 205 | 14 tests pass |
| state | メモリ上の entity プール (`PhenylState`) と検索/更新ヘルパ | `PhenylState`, `PhenylStateFinder`, `PhenylStateUpdater` (`state/src/index.ts`) | sp2 | interfaces | 482 / 286 | 12 tests pass |
| central-state | サーバー側の `EntityClient` 実装 (バージョニング, push/pull, ロック) と `SessionClient` 実装 | `PhenylEntityClient`, `PhenylEntityClientOptions`, `PhenylSessionClient` (`central-state/src/index.ts:1-3`)。`Versioning` は index から export されない | sp2 | interfaces, utils | 804 / 267 | 22 tests pass |
| memory-db | `DbClient` のメモリ実装 + `createEntityClient`/`createPhenylClients` | `PhenylMemoryDbClient`, `PhenylMemoryDbEntityClient`, `createEntityClient`, `createPhenylClients` | sp2 | central-state, interfaces, state, utils | 426 / 571 | 21 tests pass |
| mongodb | `DbClient` の MongoDB 実装 | `PhenylMongoDbClient`, `PhenylMongoDbEntityClient`, `createEntityClient`, `createPhenylClients`, `connect` | mongodb ^4.0.0 (lock: 4.17.2), bson ^4.4.0, sp2（2026-12-18 に mongodb ^7.10.1 へ更新し bson の直接依存を削除。ADR-0013） | central-state, interfaces, utils | 498 / 846 | **fail**: `mongod`/`mongosh` が環境に無く `pretest` (`test/scripts/init-mongodb.sh`) が失敗。コードの失敗ではなく環境起因 |
| rest-api | `PhenylRestApi`: RequestData を定義 (Definition) に従い authorize → normalize → validate → execute し、VersionDiff を publish | **default export** `PhenylRestApi` のみ (`rest-api/src/index.ts:1-2`) | なし | interfaces, utils | 701 / 699 | 39 tests pass |
| http-rules | HTTP とドメイン型の相互変換 (`encodeRequest`/`decodeRequest`/`encodeResponse`/`decodeResponse`)、`ServerLogic` | `isApiRequest`, `encodeRequest`, `decodeRequest`, `decodeSessionId`, `encodeResponse`, `decodeResponse`, `getStatusCode`, `ServerLogic` (`http-rules/src/index.ts`) | なし | interfaces, utils | 863 / 692 | 46 tests pass |
| http-client | fetch ベースの `RestApiClient` 実装 | **default export** `PhenylHttpClient` (`http-client/src/index.ts:37`) | cross-fetch ^3.2.0（node-fetch 2.7.0。2026-12-19 に脆弱性対応で更新） | http-rules, interfaces, utils | 119 / 97 | 5 tests pass |
| http-server | Node `http`/`https` サーバーを `ServerLogic` に接続 | **default export** `PhenylHttpServer` | なし | http-rules, interfaces | 139 / 0 | テストなし (`test` script 自体が無い) |
| express | Express ミドルウェア | `PhenylExpressMiddlewareCreator`, `createPhenylApiMiddleware`, `createPhenylMiddleware` | express ^4.17.1, raw-body ^2.4.1 | http-rules, interfaces, utils | 124 / 337 | 11 tests pass |
| lambda-adapter | AWS Lambda ハンドラ生成 | `createLambdaHandler` (+ Lambda 関連型) | なし | http-rules, interfaces | 70 / 0 | テストなし |
| websocket-server | VersionDiff を購読クライアントへ配信する WebSocket サーバー + 直結 pub/sub | `PhenylWebSocketServer`, `DirectVersionDiffPubSub` | ws ^7.5.0 | utils (interfaces は devDependency) | 226 / 0 | テストなし |
| websocket-client | 上記サーバー用クライアント (subscribe / request / versionDiff 受信) | **default export** `PhenylWebSocketClient` | ws ^7.5.0 | utils (interfaces は devDependency) | 213 / 0 | テストなし |
| standards | 標準的な Definition 実装 (パスワード暗号化, ユーザー認証) | `StandardEntityDefinition`, `StandardUserDefinition`, `encryptPasswordInRequestData`, `removePasswordFromResponseData`, `createCustomPathModifiers`, `ForeignQueryWrapper` | power-crypt ^0.2.2, sp2 | interfaces, utils | 555 / 378 | 3 tests pass |
| redux | クライアント側 LocalState + Redux ミドルウェア/リデューサー/ActionCreator | `actions`, `reducer`, `createRedux` (= `createPhenylRedux` の別名), `createInitialState`, `createReducer`, `ActionCreator`, `createMiddleware`, `LocalStateFinder`, `LocalStateUpdater` (`redux/src/index.ts:7-17`) | fast-deep-equal, sp2 (`redux` は devDependency のみ。peerDependency 宣言なし) | interfaces, utils | 1657 / 1982 | 67 passed / 1 skipped (`integration.test.ts:95` `it.skip("should be valid session")`) |
| api-explorer | ブラウザ UI を配信する CustomRequestHandler (EJS) | `lib/PhenylApiExplorer.js` (default) | ejs | api-explorer-client | 106 / 0 | `test` は `echo no test specified` |
| api-explorer-client | React (CRA, react-scripts 4.0.3) 製 SPA。LocalState とは別の独自 Redux store | (ビルド成果物のみ。`main` なし) | react 17, react-redux 7, react-router-dom 5, semantic-ui-react, redux-thunk 他 | (全て devDependency: http-client, interfaces, utils) | 1429 / 0 | `test` script なし。**Node 22 ではビルド不可** (postcss `./lib/tokenize` が export されない)。`.tool-versions` は Node 16.20.2 |

補足:

- `@phenylene/redux` は `redux` を実行時依存/peerDependency として宣言していない (devDependency のみ, `redux/package.json:39`)。`middleware.ts:1` は型のみ import (`Middleware, Dispatch, AnyAction`) なので動くが、利用側に redux のバージョン制約を伝える手段がない。
- `websocket-client`/`websocket-server` は `@phenylene/interfaces` を devDependency にしているが、公開 API の型 (`.d.ts`) が interfaces の型を参照する。型利用側は interfaces を別途入れる必要がある。

---

## 2. 依存グラフ (@phenylene/* 内部依存)

実線 = `dependencies`、点線 = `devDependencies` (テスト/型のみ)。src の import は package.json 宣言と一致 (確認済み: `grep "from \"@phenylene/..."`)。
循環依存はない。`interfaces` が唯一のルート。

```mermaid
graph TD
  interfaces["interfaces<br/>(型のみ)"]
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

重要な構造上の事実:

- `redux` は `http-client`/`rest-api` 等に実行時依存しない。`RestApiClient<TM>` (interfaces) を満たす任意のクライアントを `options.client` に渡す (`redux/src/middleware.ts:35-38`)。
- `rest-api` は `central-state`/`memory-db` を import しない。`EntityClient`/`SessionClient` は interfaces の型として注入される (`phenyl-rest-api.ts:55-61`)。
- `http-server` / `express` / `lambda-adapter` は全て `http-rules` の `ServerLogic`/`decodeRequest` の薄いアダプタ。

---

## 3. リクエストフロー

```
[client app]
  Redux dispatch(actions.xxx)                       (@phenylene/redux middleware.ts)
     └─ RestApiClient.push / pull / login ...       (@phenylene/http-client: PhenylHttpClient extends utils.PhenylRestApiClient)
         └─ handleRequestData(reqData)              (http-client/src/index.ts:62-92)
             └─ encodeRequest(reqData)              (@phenylene/http-rules encode-request.ts)  -> EncodedHttpRequest
                 └─ fetch(url + path + qs)          (cross-fetch; 失敗時 createLocalError(e,"NetworkFailed") :81)
==== HTTP ====
[server]
  http-server (PhenylHttpServer.handleIncomingMessage) | express (createPhenylApiMiddleware) | lambda-adapter (createLambdaHandler)
     └─ ServerLogic.handleRequest / decodeRequest      (@phenylene/http-rules server-logic.ts:80。クエリの値が文字列でなければ 400: D45)
         ├─ "/api/" で始まらない -> customRequestHandler (既定 404, :165-171)
         └─ decodeRequest -> GeneralRequestData -> restApiHandler.handleRequestData
             └─ PhenylRestApi.handleRequestData       (rest-api/src/phenyl-rest-api.ts:84-126)
                 1. assertValidRequestData                        :92
                 2. sessionClient.get(reqData.sessionId)          :93
                 3. getExecutor(method, name)                     :94 (§3.2)
                 4. executor.authorize(reqData, session) -> false なら 401 Unauthorized  :98-104
                 5. executor.normalize                            :105
                 6. executor.validate (失敗は 400 BadRequest)     :107-117
                 7. executor.execute (wrapExecution -> executeOwn) :119
                 8. publishVersionDiff(normalizedReqData, resData) :121
             └─ EntityClient (PhenylEntityClient) -> DbClient (PhenylMemoryDbClient | PhenylMongoDbClient)
     └─ encodeResponse -> JSON + status (get-status-code.ts)
==== HTTP ====
[client] decodeResponse -> PhenylRestApiClient が type==="error" なら createServerError(resData.payload) を throw (utils/phenyl-rest-api-client.ts:98 他)
```

### 3.1 クライアント層

- `PhenylRestApiClient` (`utils/src/phenyl-rest-api-client.ts`) が `find/get/push/pull/login/...` を `RequestData` に変換し、抽象メソッド `handleRequestData` に委譲。サーバーが `{type:"error"}` を返すと `createServerError(resData.payload)` を throw する (各メソッド末尾、例 `:98,:119,...:485`)。
- 実装は 2 つ: `PhenylHttpClient` (HTTP 経由) と `PhenylRestApiDirectClient` (`utils/src/direct-client.ts`、`PhenylRestApi` を直接呼ぶ。`ServerLogic.restApiClient` と `PhenylRestApi.createDirectClient()` で使用)。
- WebSocket 経由のリクエストは `PhenylWebSocketClient.handleGeneralGeneralRequestData` (名前が重複している typo, `websocket-client/src/index.ts`) が `{reqData, tag}` を送る。ただし `PhenylRestApiClient` を継承しておらず `RestApiClient` を満たさない (確認済み)。

### 3.2 Definition の結線

`new PhenylRestApi(functionalGroup, { entityClient, sessionClient?, versionDiffPublisher? })` (`phenyl-rest-api.ts:55-74`)。

`FunctionalGroup<TM>` (`interfaces/src/functional-group.ts`) は `Partial<{ users, nonUsers, customQueries, customCommands }>`:

| FunctionalGroup のキー | Definition 型 | Executor (`rest-api/src/definition-executor.ts`) | 呼ばれるメソッド |
|---|---|---|---|
| `users` | `UserDefinition` (`authenticate` 必須) | `UserDefinitionExecutor` (:194) | login / logout + 通常の entity 操作 |
| `nonUsers` | `EntityDefinition` | `EntityDefinitionExecutor` (:84) | find/get/insert*/update*/push/pull/delete |
| `customQueries` | `CustomQueryDefinition` (`execute` 必須) | `CustomQueryDefinitionExecutor` (:258) | `runCustomQuery` |
| `customCommands` | `CustomCommandDefinition` | `CustomCommandDefinitionExecutor` (:280) | `runCustomCommand` |

- `createDefinitionExecutors` (`phenyl-rest-api.ts:199-243`) が名前 → Executor の Map を作る。
- `getExecutor` (`:135-174`): `login/logout` は `users` のみ。`runCustomQuery`/`runCustomCommand` は各 Map のみ。それ以外は `entity` → `user` の順に探索。見つからなければ 404 `NotFound`。**つまり Definition を登録していない entity 名には一切アクセスできない** (空の `{}` Definition を登録する必要がある)。
- 共通ライフサイクル (`DefinitionExecutor`, `:30-81`): `authorize?` → `normalize?` → `validate?` → `wrapExecution?(reqData, session, executeOwn)`。全て任意。`authorize` 未定義なら **許可 (true)** (:41-44)。すなわち既定は allow-all。
- `UserDefinition.authenticate(loginCommand, session)` は `{preSession, user, versionId}` を返す (`interfaces/src/user-definition.ts`)。`StandardUserDefinition` (`standards/src/standard-user-definition.ts:30-`) は account/password で `findOne` し、`wrapExecution` でリクエストのパスワード暗号化・レスポンスからのパスワード除去を行う。

### 3.3 セッション / 認証

- セッション ID の運搬: クライアントは `authorization` ヘッダ (`encode-request.ts:17-22`)。サーバーは `qsParams.sessionId` を優先し、次に `headers.authorization` (`decode-request.ts:344-353`、`decodeSessionId`)。
- `login`: `UserDefinitionExecutor.login` (`definition-executor.ts:224-238`) が `definition.authenticate` → `sessionClient.create(result.preSession)` → `{type:"login", payload:{user, versionId, session}}`。
- `logout`: `sessionClient.delete(sessionId)` が false なら 400 `BadRequest` (`:244-248`)。`PhenylSessionClient#delete` は `sessionId` が null のときだけ false を返す（存在は確認しない）ので、未知の sessionId では 200（冪等。Phase 5 でこれを意図した挙動と決定）。
- `PhenylSessionClient` (`central-state/src/session-client.ts`) は `_PhenylSession` という予約 entity 名で `DbClient` に保存。`get` は **全ての例外を握りつぶして undefined を返し** (`:50-53`)、期限切れ (`expiredAt <= now`) なら非同期で削除して undefined (`:45-48`)。つまり不正/期限切れ/DB 障害は全て「未ログイン」扱いになる。
- 認可の判断材料は `session` (undefined 可) のみ。`authorize(reqData, session)` が false を返すと 401。

### 3.4 central-state: EntityClient / Versioning

`PhenylEntityClient` (`central-state/src/entity-client.ts:72`) は `DbClient` をラップし `_PhenylMeta` を付与:

- 挿入: `Versioning.attachMetaInfoToNewEntity` が `_PhenylMeta.versions = [{id: <新規ID>, op: ""}]` を付ける (`versioning.ts:154-162`)。
- 更新: `attachMetaInfoToUpdateCommand` が元の operation に `$push: {"_PhenylMeta.versions": {$each:[{id, op: JSON.stringify(operation)}], $slice: -100}}` を合成 (`versioning.ts:167-180`)。**直近 100 バージョンのみ保持**。
- 取得系: `stripMeta` で `_PhenylMeta` を除去し `versionId` (= versions の最終要素 id) を付けて返す。
- `pull(query)` (`:142-152`): `getOperationDiffsByVersion(entity, versionId)` (`versioning.ts:214-240`) が、クライアントの `versionId` 以降の `op` を JSON.parse した配列を返す。`versionId == null` / `_PhenylMeta` 無し / versions に見つからない / parse 失敗の場合は `null` → フル entity を返す (`createPullQueryResult` `:52-64`: `{entity, versionId}`、差分なら `{pulled: 1, operations, versionId}`)。
- `push(command)` (`:270-348`):
  1. `acquireLock` (`:385-408`): `updateAndGet` で `_PhenylMeta.locked = {timestamp, clientHeadVersionId, ops}` を `filter: {"_PhenylMeta.locked": {$exists: false}}` 付きで設定。失敗は指数バックオフ (200ms 単位, 最大 5 回, `exponentialBackOff` `:49-64`)。全失敗で `Error("Operation timed out. Cannot acquire lock...")`。
  2. `masterOperations = getOperationDiffsByVersion(entity, versionId)` を計算し、`validatePushCommand(command, stripMeta(entity), masterOperations)` を実行。**既定の検証 `validWhenDiffsFound` は `masterOperations == null` なら throw** (`:373-383`)。→ `versionId` が null/不明/100 超古い push は既定では拒否される (§7 参照)。
  3. `operations.length === 1`: 操作 + ロック解除 (`$unset _PhenylMeta.locked`) を merge して 1 回の `updateAndGet`。
  4. 複数: 各 operation を個別に `updateById` (各々 1 バージョン) → 最後にロック解除のみ `updateAndGet`。
  5. 失敗時: `replaceOne` で元 entity に巻き戻し → ロック解除 → 再 throw (`:325-335`)。
  6. 結果 `createPushCommandResult` (`versioning.ts:101-135`): `localUncommittedOperations = getOperationDiffsByVersion(preEntity, clientVersionId)` があれば `{hasEntity: 0, operations, prevVersionId, versionId}` (= **クライアントが知らないサーバー側の差分**。自分が push した op は含まれない)、無ければ `{hasEntity: 1, entity: updatedEntity, ...}`。
- ロックの `timestamp` は書き込むだけで **どこでも参照されない** (確認済み: `grep locked modules/*/src`)。サーバーがロック中にクラッシュすると期限切れ機構が無い。

### 3.5 VersionDiff の生成と配信

生成: `PhenylRestApi.publishVersionDiff` (`phenyl-rest-api.ts:179-189`) が **execute 成功後に毎回** `createVersionDiff(reqData, resData)` (`rest-api/src/create-version-diff.ts`) を呼ぶ。

| method | 生成 | 条件 |
|---|---|---|
| `updateById`, `updateAndGet` | `{entityName, id, versionId, prevVersionId}` (`:80-100`) | 両 versionId が truthy |
| `updateMulti`, `updateAndFetch` | entity ごとに `{entityName, id, operation, versionId, prevVersionId}` (`:102-129`, `operation` は VersionDiff 型に無い余剰プロパティ `:121`) | 同上 |
| `push` | `{entityName, id, versionId, prevVersionId}` (`:131-148`) | 同上 |
| その他 (insert/delete/pull 等) | なし | |

`VersionDiff` 型は `{entityName, id, prevVersionId, versionId}` のみで **操作内容を持たない** (`interfaces/src/versioning.ts:26-31`)。

配信:

1. `versionDiffPublisher?: VersionDiffPublisher` (interfaces `VersionDiffPublisher.publishVersionDiff`) が PhenylRestApi に渡されていれば呼ばれる。同期呼び出しで await されない (`:121,186-188`)。
2. 標準実装 `DirectVersionDiffPubSub` (`websocket-server/src/direct-version-diff-pubsub.ts`) は publisher と subscriber を兼ね、同一プロセス内でリスナ配列に直接配信 (テスト/小規模用、スケールしない旨がコメントにある)。
3. `PhenylWebSocketServer` (`websocket-server/src/websocket-server.ts:30-63`) は `params.versionDiffSubscriber.subscribeVersionDiff` で受け、`client.isSubscribed(entityName, id)` な接続に `{versionDiff}` を送信。
4. クライアントは `PhenylWebSocketClient.subscribe(entityName, id, sessionId)` を送る (`{subscription:{method:"subscribe",payload:{entityName,id},sessionId}, tag}`)。サーバーは内部で `get` を実行して成功した場合のみ購読登録 (`:93-110`)。
5. `PhenylWebSocketClient.subscribeVersionDiff(listener)` に登録した listener が `VersionDiff` を受け取る (`websocket-client/src/index.ts`)。**listener から Redux へ繋ぐ配線はライブラリに無い**。アプリが自前で `{type: "phenyl/patch", payload: versionDiff, tag}` を dispatch する必要があり、`ActionCreator` に `patch` は存在しない (確認済み)。
6. `phenyl/patch` → `MiddlewareHandler.patch` → `LocalStateUpdater.patch` (`redux/src/local-state-updater.ts:262-290`) は、`entityInfo.versionId === prevVersionId` のときだけ適用し、**origin に差分を適用せず** `versionId` だけを進める (`update(entityInfo.origin)` は op なし、`:276`)。VersionDiff に op が無いため不可避だが、結果として origin の内容と versionId が乖離する (§8 参照)。

---

## 4. LocalState (クライアント側状態)

型: `LocalState<RM, AM>` (`interfaces/src/local-state.ts:39-51`)

```ts
{
  entities: { [entityName]: { [id]: LocalEntityInfo } };   // LocalEntityInfo = { origin, versionId: string|null, commits: GeneralUpdateOperation[], head: E|null }
  network: { requests: string[]; isOnline: boolean };      // requests = 実行中アクションの tag
  unreachedCommits: { entityName, id, commitCount }[];     // NetworkFailed で送れなかったコミット数
  error?: PhenylError;   // 実際に格納されるのは {type, at, message, actionTag} (local-state-updater.ts:417-432)
  session?: Session | null;
}
```

- 初期状態 (`reducer.ts:20-30`): `{ entities: {}, unreachedCommits: [], network: {requests: [], isOnline: true} }`。`error`/`session` はキー自体が存在しない。
- `origin`: サーバーで確認済みの entity。`commits`: 未 push のローカル operation 列。`head`: `origin` に `commits` を適用した結果。**コミットが無いとき `head` は `null`** (`LocalStateFinder.getHeadEntity` は `head ? head : origin`, `local-state-finder.ts:62-64`)。
- Git 風の概念: `follow` (origin 登録, `commits=[]`, `head=null`), `commit` (`commits` に push + `head` 更新), `push` (サーバーへ送信し `synchronize`/`follow`), `pull` (`rebase`)。

### reducer と `phenyl/assign`

`createReducer` (`reducer.ts:33-66`):

| action.type | 処理 |
|---|---|
| (state が null/undefined) | `createInitialState()` を返す (`:43-44`) |
| `phenyl/replace` | `{...state, ...action.payload}` (浅いマージ。キーの削除はできない) |
| `phenyl/reset` | `createInitialState()` |
| `phenyl/assign` | `update(state, ...action.payload)` (sp2。`payload` は `GeneralUpdateOperation[]` を **配列順に順次適用**) |
| その他 | state をそのまま返す |

つまり副作用を持つアクション (`commit`, `push`, `login` ...) はミドルウェアが処理して最終的に **`phenyl/assign` を 1 回以上 `next()` する** 設計で、状態遷移は全て sp2 の更新演算 (`$set`, `$push`, `$pull`, `$unset`) で表現される。リデューサー自体は 3 種の action しか理解しない。

sp2 のパス表記は `createDocumentPath("entities", entityName, id, "commits")` (`entities.<name>.<id>.commits`、id 内の `.` はエスケープされる。確認済み: `createDocumentPath('entities','user','a.b')` → `entities.user.a\.b`)。

`MiddlewareHandler.assignToState` (`middleware.ts:152-154`) は `this.next(this.actions.assign(ops))` を呼ぶ。`next` は `applyMiddleware` の下流 dispatch なので、**他のミドルウェアを素通りして reducer に直接届く** (assign アクション自体は他ミドルウェアに見えない順序になる点に注意)。

---

## 5. ツールチェーン

> **2026-12-18 更新**: ADR-0006 に従い Node 26 / pnpm 12 / Vitest 5.1 / TypeScript 7.0 / oxlint へ移行済み。以下は移行後の状態。移行前（yarn v1 / Jest 27 / TS 4.3 / ESLint 7、ES5 出力）の記述は git 履歴（ADR-0006 のコミット以前）を参照。

### 5.1 バージョン

| 項目 | 宣言 | 出典 |
|---|---|---|
| Node.js（開発） | `.node-version` / `.tool-versions`: 26.15.1、ルート `engines.node` `>=26` | `.node-version`, `package.json` |
| Node.js（公開パッケージ） | 各パッケージの `engines.node` `>=20`。`@types/node` は `^20.19.0`（サポート下限の型） | 各 `package.json` |
| pnpm | `packageManager: pnpm@12.29.0`、`engines.pnpm >=12.29.0`。Node 25+ は corepack を同梱しないため `npm i -g pnpm@12.29.0` で導入 | `package.json`, `pnpm-workspace.yaml` |
| TypeScript | `7.0.2`（ネイティブ `tsc`）。TS 6.0.3 を経由して移行 | `package.json` |
| Vitest | `5.1.2`（Node `^22.12 \|\| ^24 \|\| >=26` が必要。テストは Node 20 では動かない） | `package.json` |
| oxlint | `^1.98.0` | `package.json`, `.oxlintrc.json` |
| prettier | `3.10.3`（2026-12-19 に 2.3.1 から更新。Prettier 3 で既定が `"all"` に変わった `trailingComma` は、既存の整形に合わせて `"es5"` を明示。対象は TS / JS のソース（`**/*.{ts,tsx,mts,cts,js,mjs,cjs}`。`lib/` などの `.gitignore` 対象、凍結中の `modules/api-explorer-client` と redux の差分テストの凍結コピー `modules/redux/test/differential/legacy` を除く）。Markdown / JSON / YAML は対象外） | `package.json`, `.prettierrc.js`, `.prettierignore` |
| turbo | `^2.2.3` | `package.json` |
| Changesets | `@changesets/cli 3.2.0`（2026-12-19 に lerna-lite 5.9 から移行。全パッケージを一つの `fixed` グループで公開。ADR-0017） | `.changeset/config.json` |
| tsx | `4.23.16`（api-explorer の `start` のみ。ts-node / nodemon を置換） | `modules/api-explorer/package.json` |
| sp2 / ws / mongodb | `^1.6.3` / `^7.5.0` / `^7.10.1`（2026-12-18 に 4.17.2 から段階的に更新。`bson` は直接依存しない。ADR-0013）。sp2 / ws は `pnpm import` で yarn.lock の解決バージョンを引き継いだ | `pnpm-lock.yaml` |

- `pnpm-workspace.yaml`: `modules/*`。**`modules/api-explorer-client` は除外（凍結）**。`@phenylene/api-explorer` は npm 公開済みの `@phenyl/api-explorer-client@4.2.0`（4.2.0 に固定。`@phenyl` スコープはこのリポジトリの管理外）（`build/index.html` を含む）を使う。
- 内部依存は `workspace:^`（`modules/*/node_modules/@phenylene/*` はワークスペースへの symlink）。shamefully-hoist なし。`@types/node` と `@types/express`（express）は利用パッケージで宣言。
- `allowBuilds`: `core-js`（バナー表示のみ）と `esbuild`（バイナリ検査のみ）の install script を拒否し、install は非対話。
- 公開は Changesets（ADR-0017、手順は `docs/release.md`）。パッケージは `pnpm-workspace.yaml` から読む（除外の glob も効く）。`workspace:^` は `changeset publish` が実行する `pnpm publish` が置換する。
- `nyc` / `npm-run-all` / `.nycrc` は引き続き未使用のまま残存。

### 5.2 build / test / type-check / lint の起動

- ルート: `build` = `turbo build`, `test` = `turbo test`, `type-check` = `turbo type-check`, `lint` = `turbo lint`, `lint:fix` = `turbo lint:fix`, `format` / `format:check` = Prettier, `check:dts` = `turbo build` の後に `scripts/check-dts.mjs`（公開する宣言ファイル = 各 package.json の `types` / `exports.*.types` / ルートの `.d.ts` を、パッケージごとに `skipLibCheck: false` で型検査。自前の宣言のエラーだけを失敗とし、依存パッケージの宣言のエラーは件数を表示する）, `watch` = `pnpm -r --parallel run watch`, `changeset` / `version-packages` / `release` = Changesets（`docs/release.md`）。ルートの `publish` スクリプトは削除（lerna がルートの `publish` lifecycle として再実行し得た）。**`prepare` は削除**（install 時に全モジュールを再ビルドしていた）。clone 後は `pnpm install && pnpm build`。
- `turbo.json`: `globalDependencies` = `tsconfig.base.json`, `vitest.shared.mts`, `.oxlintrc.json`（以前はルート設定の変更でもキャッシュが再利用されていた）。`build` は `^build` 依存、`test` は `build` 依存、`type-check` は `^build` 依存（ワークスペースの型は `lib/*.d.ts` から解決）、`lint` は依存なし。
- 各モジュールの script は素のバイナリ（`upbin` は削除。pnpm がパッケージとルートの `node_modules/.bin` を PATH に入れる）。
  - build: `node ../../scripts/build-package.mjs`（`tsconfig.build.json` で CommonJS と ES modules。ADR-0018）
  - test: `vitest run`（mongodb は `test/scripts/run-tests.sh` で mongod を起動・停止。`MONGODB_URL` があれば既存の MongoDB を使い mongod を起動しない）
  - type-check: `tsc --noEmit`（`tsconfig.json` = `src` + `test`）
  - lint: `oxlint src [test|type-test]`（**`--fix` なし**。修正は `lint:fix`）。対象は ESLint 時代と同じ 10 モジュール・同じ範囲。それ以外のモジュール/ディレクトリは `oxlint -c ../../.oxlintrc.ts-comments.json ...`（`ban-ts-comment` のみ）
  - interfaces の test: `tsc -p tsconfig.type-test.json`（`tsconfig.json` を継承し `type-test/**/*` を include。以前の `tsc --ignoreConfig type-test/**/*.ts` は D37 のとおり helpers しか検査していなかった）
- Vitest: ルート `vitest.shared.mts`（node 環境、`**/*.test.ts`、`@phenylene/*` は `exports` の `import` 条件で `lib/esm` に解決され、`modules/*/lib` を externalize して Node にそのまま読ませる。ADR-0018）＋ 各モジュール `vitest.config.mts`。ルート `vitest.config.mts` の `projects` で `pnpm exec vitest run` が全モジュールを 1 プールで並列実行する。テストは `describe`/`it`/`expect` 等を `"vitest"` から明示 import（globals なし）。central-state / mongodb は testTimeout 10 秒、mongodb は `fileParallelism: false`。
- テストサーバーは全て OS 割り当てポート（`listen(0)`）。redux の `--runInBand` は不要になった。
- oxlint（`.oxlintrc.json`）: ESLint 7 の `eslint:recommended` のうち oxlint にある 52/57 ルール + `no-unused-vars`（typescript-eslint 4 と同じ `caughtErrors: "none"`）+ `prefer-arrow-callback`。他カテゴリは無効。`typescript/ban-ts-comment` で `@ts-ignore` / `@ts-nocheck` を禁止し、`@ts-expect-error` は 3 文字以上の理由付きのみ許可（`modules/api-explorer-client/**` は override で除外）。全ルールの lint 対象外だったディレクトリ（lint script の無い central-state / http-client / memory-db / mongodb / redux / state / sync-core / websocket-server と、rest-api の `test`、api-explorer の `examples`）は、このルールだけを持つ `.oxlintrc.ts-comments.json` で検査する（全ルールを広げると既存の指摘が 9 件出て、うち `hasOwnProperty` は実行時コードの変更が要るため）。`@ts-nocheck` は理由付きのみ許可（redux の legacy 凍結コピー 1 件）。`typescript/no-explicit-any` は warn（失敗にしない。`test` / `type-test` / `examples` は override で無効）で、全ルールの 13 モジュールの src に 2026-12-19 時点で 149 件（client 57, utils 23, standards 22, devtools 11, react 9, interfaces 8, api-explorer 4, http-rules 4, websocket-client 4, lambda-adapter 3, rest-api 3, express 1）。

### 5.3 tsconfig / 出力形式

`tsconfig.base.json`: `target: ES2022`, `lib: [ES2022]`（グローバル DOM なし）, `module` / `moduleResolution: node16`, `strict`, `noUnusedLocals`, `declaration`, `isolatedModules`, `skipLibCheck`（sp2 1.6.3 / tinybench / vitest の .d.ts が TS 6+ の検査に通らないため。ADR-0006 参照）, `types: ["node"]`, `useDefineForClassFields: false`（ES5 出力時と同じクラスフィールド挙動を維持）, `rootDir: "."`。
例外: `interfaces`（Fetch の `Headers` 型のため `lib` に `DOM`、`types: []`）、`sync-core` / `lambda-adapter`（Node API を使わないため `types: []`）。

- **出力は CommonJS と ES modules（どちらも ES2022。ADR-0018）**。各パッケージの `build` は `scripts/build-package.mjs` で、`tsc` を 2 回実行する: CommonJS は従来どおり `lib/`（`main` / `types`、`exports` の `require`）、ES modules は `lib/esm/`（`module: esnext` / `moduleResolution: bundler`、`lib/esm/package.json` が `{"type":"module"}`。`module`、`exports` の `import`）。宣言も形式ごとに出力し、`exports` の各条件に `types` を入れ子にする（`import` / `require` の後に、CommonJS 版を指す `default`）。モジュール単位の状態を持つ `client` / `react` / `redux`（`scripts/packages.mjs` の `SINGLE_INSTANCE`）は、`lib/esm` に CommonJS 版を再 export する entry だけを生成する（`import` と `require` で同じインスタンス）。`exports` を持たなかった 19 パッケージは `./lib/*` の deep import を CommonJS のまま残す。全パッケージ `"sideEffects": false`。ソースの相対 import は `.js` 拡張子付き。
- 検証: `pnpm check:exports`（全 entry を `require()` / `import()` し、解決先・export 名・`SINGLE_INSTANCE` の同一性・shim / deep import・`lib/esm` の拡張子・power-crypt / api-explorer の interop・ESM 版 `@phenylene/utils` の値を `@phenylene/sync-client` が扱えることを検査）、`pnpm check:pack`（`pnpm pack` の tarball に src / test が無く、マニフェストが名指しするパス〔`lib/esm/package.json` を含む〕がすべてあること。`@arethetypeswrong/cli` 0.18.6）、`@phenylene/ts-consumer-tests`（private。node10〔TypeScript 6.0.3〕/ node16 CJS・ESM / nodenext ESM / bundler で利用側をコンパイルし、node16 の出力を実行）。
- `.d.ts` は TS 4.3 時点と比べて表記のみ変化（`declare type` → `type`、`/// <reference types="node" />` / `"ws"` の自動付与なし、central-state の `export type { PhenylEntityClientOptions }`）。TS 6 と TS 7 の `.d.ts` はバイト単位で同一。
- `websocket-client/package.json` の `types` は `lib/index.d.ts`（D15 は解消）。
- `http-client`/`rest-api`/`http-server` 等は default export、`express`/`central-state` 等は named export と混在 (§1 参照)。

CI (`.github/workflows/ci.yml`): `lint`, `type-check`（`pnpm type-check` の後に `pnpm check:dts`、`pnpm check:exports`、`pnpm check:pack`）, `test` の 3 ジョブ。`pnpm/action-setup` + `actions/setup-node`（`.node-version`, `cache: pnpm`）、`pnpm install --frozen-lockfile`。`test` は Node 26（`.node-version`）と Node 22 の matrix（mongodb 以外）。`test-mongodb` は Nix（`nix develop .#mongodb-<系列>`、flake の Node 26 / pnpm / mongodb-ce）で `@phenylene/mongodb` を MongoDB 6.0 / 7.0 / 8.0 / 8.3 の matrix で実行し、Nix store を系列ごとにキャッシュする（mongodb は Node 22 では実行しない）。
`renovate.json` は `config:base` のみ。

---

## 6. 設計上の要点 (後続の移行・互換性判断用)

1. 状態遷移ロジックは `LocalStateUpdater` (op を生成する純関数群) + `MiddlewareHandler` (非同期オーケストレーション) + `reducer` (sp2 `update` 適用のみ) に分離されており、同期ロジックの核は `redux/src/local-state-updater.ts` と `middleware.ts` (計 1173 行)。
2. 型は `GeneralTypeMap` (`entities`, `customQueries`, `customCommands`, `auths`) 1 つに集約され、全レイヤーが `TM extends GeneralTypeMap` で伸びる。`interfaces` の 4443 行のうち大半がこの型の派生。
3. サーバーのバージョニングは entity 内の `_PhenylMeta.versions` (直近 100) に op を JSON 文字列で保持する方式で、DB 実装 (memory/mongo) に依存しない。差分 push/pull の互換性はこの形式 (`EntityMetaInfo`, `EntityVersion`) に依存する。

---

## 7. 技術的負債一覧

凡例: **確認済み** = コードを読んで/実行して確認。**推測** = 状況証拠からの推定。

| # | 項目 | 根拠 (file:line) | 区分 |
|---|---|---|---|
| D1 | `LocalStateUpdater.revert` は本番コードから未使用 (テストのみが呼ぶ)。`removeOne` と `RevertCommand` 型もこのためにある (ただし `removeOne` は `removeNetworkRequest` `:249` でも使用) | `redux/src/local-state-updater.ts:21-25,85-117`。呼び出し: `redux/test/spec/local-state-updater.test.ts:76,90` のみ。`grep "\.revert("` で src に無し | 確認済み |
| D2 | deprecated な `PhenylRedux` クラス。`createMiddleware()` が `createMiddleware` 関数そのものを返す (呼び出し結果ではない) ため使い物にならない。かつ `index.ts` から export されないため公開 API からも到達不能 | `redux/src/phenyl-redux.ts:16-30` (`/** Deprecated... */`)、`redux/src/index.ts:7-17` に無し。テスト/例からの使用なし | 確認済み |
| D3 | `createPhenylRedux` は公開名が `createRedux` のみ (`index.ts:10` の `as createRedux`)。`createPhenylRedux` 名では import できない。README/docs はいずれの名前も説明していない (README は `createMiddleware` + `reducer` の手動結線のみ)。テスト `helper.ts` が独自ラッパ `createPhenylRedux` を定義しており紛らわしい | `redux/src/index.ts:10`, `redux/README.md`, `redux/test/helper.ts:77` | 確認済み |
| D4 | `LocalStateUpdater.patch` が VersionDiff を実際には適用せず versionId だけ進める (VersionDiff 型に op が無い)。origin の内容と versionId が乖離し、以後の push/pull の差分基準がずれる。テストがこの挙動を固定している | `redux/src/local-state-updater.ts:276`、`interfaces/src/versioning.ts:26-31`、`redux/test/spec/local-state-updater.test.ts:285-305` | 確認済み (乖離による実害の程度は 推測) |
| D5 | `pushAndCommit` で `LocalStateUpdater.commit(...)` の戻り値を捨てている (評価のみ)。さらに `networkRequest` 追加後・try の外で `getEntityInfo`/`commit` が throw すると `network.requests` に tag が残り続ける | `redux/src/middleware.ts:555-562` | 確認済み (読解のみ。実行確認はしていない) |
| D6 | `logout` と `pull` に try/catch が無い。サーバー/ネットワーク失敗で `dispatch` の Promise が reject され、`state.error` には入らず `network.requests` も使わない | `middleware.ts:531-537` (logout), `:628-663` (pull) | 確認済み |
| D7 | `rest-api` の検証エラーメッセージのタイポ `validationError.mesage` により、メッセージが `"Validation Failed. undefined"` になる | `rest-api/src/phenyl-rest-api.ts:109-112` | 確認済み (読解。undefined 連結は JS 仕様から確実)。**Phase 5 で修正**（`migration.md`「Phase 5」） |
| D8 | `publishVersionDiff` の例外 (publisher が throw) が外側 try/catch に捕捉され、**更新が成功済みなのにクライアントへエラー応答**が返る | `phenyl-rest-api.ts:119-125` | 確認済み (構造上。実機再現はしていない) |
| D9 | push 結果の `hasEntity: 1` で `updatedEntity` を `stripMeta` せず返すため `_PhenylMeta` が漏れる (他の結果生成は `stripMeta` を使用)。memory-db で実行して `_PhenylMeta` を含むことを確認 | `central-state/src/versioning.ts:128-134` (対 `:32,44,59,78,92`) | 確認済み (実行)。**Phase 5 で修正** |
| D10 | 既定の `validatePushCommand` は `masterOperations == null` を拒否するため、`versionId: null` や 100 超古い versionId の push は既定設定では常にエラー。結果として `hasEntity: 1` 経路は custom validator 設定時のみ到達可能 (memory-db で再現確認: 既定では `Too many diffs from master (over 100)`、バリデータ差替で `hasEntity:1`) | `central-state/src/entity-client.ts:373-383` | 確認済み (実行) |
| D11 | push のロックに期限切れ処理が無い (`timestamp` は書くだけ)。クラッシュ時に entity が永久ロックされる。`acquireLock` の `catch {}` は全例外を握りつぶすので、entity 不在も「ロック取得失敗」としてリトライ後 "timed out" になる | `entity-client.ts:385-408`, `versioning.ts:191-195` | 確認済み (期限機構なし) / entity 不在時の挙動は 推測 |
| D12 | 複数 operation の push では各 op が別バージョンとなり、結果の `prevVersionId` は最後から 2 番目 (= push 前ではない中間バージョン) になる。VersionDiff の `prevVersionId` も同様に中間値のため、サブスクライバー側の `patch` が `prevVersionId` 不一致で無視され得る | `versioning.ts:270-279`, `entity-client.ts:315-324`, `create-version-diff.ts:66` | 確認済み (memory-db 実行: 2 op push の `prevVersionId` は push 前でも最終でもない中間版)。**変更しないと決定 (Phase 5)**: 直すと v4.2.0 クライアントの D4 で状態がずれる。push の VersionDiff は operation を持たないため、直しても購読側は適用できない。Phase 6 で扱う。wire ゴールデンテストで固定（`compatibility.md` §5-10、`migration.md`「Phase 5」） |
| D13 | 古い依存: TypeScript 4.3.2 (2021), eslint 7.29.0, @typescript-eslint 4.28.0, prettier 2.3.1, ts-node 8.10.2, jest 27 + `@types/jest ^26`, `@types/node` 12.12.17 (ルート解決), express 4.17.1, cross-fetch 3.1.4, ws 7.x (lock に 6.2.1 も), `babel-register ^6.26.0` (websocket-*), power-assert 1.6.1, nodemon 2.0.7, react-scripts 4.0.3, `@types/mongodb ^4.0.0` (mongodb 4 は自前型を同梱。2026-12-18 に削除、ADR-0013) | ルート `package.json:40-58`, 各 `package.json`, `yarn.lock` | 確認済み（2026-12-18: TypeScript / eslint / @typescript-eslint / jest / ts-node / nodemon / @types/node は ADR-0006 で更新・削除済み。2026-12-19: express 4.22、cross-fetch 3.2、ws 7.5.15 に更新し、babel-register / @babel/register / power-assert / rimraf を削除。2026-12-19: prettier 3.10.3 に更新） |
| D14 | `lerna.json` に `"lerna": "3.8.0"` が残存 (実体は lerna-lite。2026-12-19 に 5.9 へ更新、同日に lerna-lite ごと削除し Changesets に移行)。`nyc`, `npm-run-all`, `.nycrc` が未使用 | `lerna.json:2`, `package.json:51-52` | 確認済み |
| D15 | `websocket-client` の `types: "lib/esm/index.d.ts"` が存在しない。`browser` マップが `src` を指し配布物 (`files: ["lib",...]`) に含まれない | `websocket-client/package.json:15-18` | 確認済み (types) / 推測 (browser)。**解消**（ADR-0018）: `types` は `lib/index.d.ts`、`exports` の `import` は `lib/esm/index.d.ts`（ESM ビルドで実在）。`browser` マップは両ビルドの `lib/websocket.js` / `lib/esm/websocket.js` → `*.browser.js`（esbuild の `platform: browser` で両ビルドを bundle し、`ws` が入らないことを手動で確認。webpack / Metro は未確認）。`pnpm check:pack` がマニフェストの名指すパスの欠落と attw の型解決を検査する |
| D16 | `websocket-server` の `onMessage` で `let tag = null` (`:69`) を内側 `const { tag }` (`:73`) がシャドウするため、catch 内の `tag` は常に null。パース失敗等のエラー応答が相関できない | `websocket-server/src/websocket-server.ts:69,73,119` | 確認済み |
| D17 | `PhenylWebSocketClient.handleGeneralGeneralRequestData` (名前重複 typo)。また `subscribe`/request のタイムアウトは `Error` メッセージが 30sec だが実タイマーは 10000ms | `websocket-client/src/index.ts` (`setTimeout(..., 10000)` と文言 "30sec" の不一致) | 確認済み |
| D18 | `StandardUserDefinition` の既定暗号化 `power-crypt` は salt 未指定 (TODO) | `standards/src/standard-user-definition.ts:39` | 確認済み (実際の強度評価は 推測) |
| D19 | `encryptPasswordInRequestData` は push コマンド内パスワードを暗号化しない (TODO) | `standards/src/encrypt-password-in-request-data.ts:90` | 確認済み |
| D20 | `express.createPhenylMiddleware` が `getRawBody(req, true)`、`createPhenylApiMiddleware` が `getRawBody(req, {encoding:true, limit})` と呼び方が不統一 (後者のみ body サイズ制限) | `express/src/index.ts:52,105` | 確認済み |
| D21 | 型安全の抜け: `@ts-ignore` の本数 (src のみ) memory-db 12, mongodb 12, utils 25, standards 9, http-rules 6, central-state 5, rest-api 2, express 2, http-client 2。`any` (簡易 grep) utils 20, mongodb 6, interfaces 4(`ProEntity` 等) | `grep -rn "@ts-ignore" modules/*/src`。代表: `central-state/src/entity-client.ts:184,202,288`, `rest-api/src/phenyl-rest-api.ts:83` (`handleRequestData` 全体に ts-ignore), `session-client.ts:29` | 確認済み (件数は簡易 grep)。**`@ts-ignore` は解消**: api-explorer-client 以外の src/test/examples から全廃（ただしトップレベルの `examples/` はワークスペース外で、lint・型検査の対象外）（型付け・理由付きキャスト、または理由付き `@ts-expect-error` に置換）し、oxlint の `typescript/ban-ts-comment` で禁止。`any` は一部対応: 公開する宣言の `any` を client / utils / devtools で `unknown` や具体的な型に置換し、src の `any` は `typescript/no-explicit-any`（warn）で可視化（§5.2）。残りは未対応 |
| D22 | `redux` 内の `any`: `middleware.ts:44` (`store: any`), `utils.ts:2` (`removeOne`)。`login` の `as ResponseEntityOf` (`// TODO Remove "as"`) | `middleware.ts:44,515`, `redux/src/utils.ts:2` | 確認済み |
| D23 | `interfaces/src/older-functional-group.ts` (`OlderFunctionalGroup` 等) は src/test/examples のどこからも参照されない (自ファイルのみ)。`index.ts` から `export *` はされているので公開型としては残存 | `grep -rn Older` が自ファイルのみ | 確認済み (未使用) / 公開 API への影響は 推測 |
| D24 | 既存 TODO/FIXME (非 api-explorer-client): 37 件。主なもの: `Versioning.mergeUpdateOperations` が incomplete (`versioning.ts:139`), `updateMulti` の `TODO #276` (`entity-client.ts:228`, `interfaces/src/db-client.ts:47`), mongodb の transactional TODO (`mongodb-client.ts:250,264,329,333`), `VersionDiff` の default 型引数 TODO (`interfaces/src/versioning.ts:25`) | `grep -rn "TODO\|FIXME" modules/*/src` | 確認済み |
| D25 | `http-client` の `// FIXME: headers from polyfilled fetch don't implement Headers API` と `@ts-ignore` で型を回避 | `http-client/src/index.ts:76-88` | 確認済み。`@ts-ignore` は解消（`encodeRequest()` の headers は文字列値のみなので `Record<string, string>` として fetch に渡す型付けに置換）。FIXME 自体は残存 |
| D26 | `turbo type-check` は `^build` に依存しない。他モジュールの型は `lib/index.d.ts` (`types` フィールド) 経由で解決されるため、クリーン clone で build 前に実行すると失敗する | `turbo.json` の `type-check: {}`、各 `package.json` の `types: lib/...` | 推測 (未実行。構造からの推定) |
| D27 | `api-explorer-client` は Node 22 でビルド不可 (postcss `./lib/tokenize` が export されない = react-scripts 4.0.3 系 webpack 4 の制約)。Node 16.20.2 前提 | baseline 実行結果 / `.tool-versions` | 確認済み (baseline) |
| D28 | `mongodb` のテストは外部バイナリ (`mongod`, `mongosh`) 必須でローカル実行不可 (Nix flake の dev shell で解消。CI も同じ flake で実行) | `mongodb/package.json:22-24`, `test/scripts/init-mongodb.sh` | 確認済み |
| D29 | 全 lint が `--fix` 付き。`lint` を実行するだけでソースが変更され、CI でも検出手段にならない | 各 `package.json` の `lint` script | 確認済み |
| D30 | テスト空白モジュール: http-server, lambda-adapter, websocket-client, websocket-server, api-explorer, api-explorer-client (合計 src 約 2200 行) | §1 の表 | 確認済み。Phase 5: http-server は express の wire ゴールデンテストで実行される。lambda-adapter は D45 の修正でテスト（Vitest、`lambda-adapter/test/`）を追加 |
| D31 | `middleware.ts` のコメントは「Authorization Error のときだけロールバックされる」とするが、ロールバック実装は存在しない (`Unauthorized`/`rollback` は src 内でコメントにのみ出現) | `redux/src/middleware.ts:191,290,383` | 確認済み |
| D32 | `redux/README.md` の使用例は reducer をルートに置くため、`storeKey` 既定 `"phenyl"` と不整合で最初の dispatch が TypeError で reject される | `redux/README.md`、`middleware.ts:47`。実行確認済み | 確認済み |
| D33 | `ActionCreator.setSession(session, user)` が payload に `versionId` を含めず、`LocalStateUpdater.setSession` が `versionId != null` のときのみ user を follow する (`:395`) ため user が登録されない。`ActionCreator.patch` も未提供 | `redux/src/action-creator.ts:76-88`, `local-state-updater.ts:395`。実行確認済み | 確認済み |
| D34 | `HttpClientParams.sessionId` は型にあるが `PhenylHttpClient` コンストラクタは `url`/`modifyPath` しか読まない | `interfaces/src/http-client.ts:1-11`, `http-client/src/index.ts:61-65` | 確認済み |
| D35 | `getStatusCode` の 201 判定が `"insert"` を見るが、実際の type は `insertOne`/`insertMulti` なので 200 になる | `http-rules/src/get-status-code.ts:7`, `rest-api/src/definition-executor.ts:131-140` | 確認済み (実行: `getStatusCode({type:"insertOne"})`=200, `insertAndGet`=201)。**Phase 5 で修正**: insert 系 4 メソッドすべて 201（ワイヤの破壊的変更。`migration.md`「Phase 5」） |
| D36 | 単一 op push は、ロック解除 `$unset: {"_PhenylMeta.locked": ""}` をマージした op をそのまま `versions[].op` に保存するため、後続の pull/push 応答の `operations` にこの内部 op がワイヤ経由で漏れる (memory-db 実行で確認) | `central-state/src/entity-client.ts:293-304`, `versioning.ts:167-180,203-209` | 確認済み (実行)。**Phase 5 で修正**（保存済みの旧 version も読み出し時に除く） |
| D37 | interfaces の型テスト `tsc --noEmit type-test/**/*.ts` は sh の glob（globstar なし）で `type-test/*/*.ts` = `helpers/*.ts` しか渡さず、`type-test/*.test.ts` 3 ファイルは一度も検査されていない。素直に検査すると既存のエラーが出る（ES5 既定 target での async 戻り値型 TS1055、strict での implicit any） | `interfaces/package.json` の `test`、`tsc --listFiles` で確認 | 確認済み。**解消**: `tsconfig.type-test.json` で全ファイルを検査。`functional-group.test.ts` は存在しない `TypeMapFromFG` のテストを名乗りアサーションが 0 件だったため、各 Definition の `implements` 互換を `IsExtends` で検査する形に直した。否定アサーションは `@ts-expect-error` + 理由に統一 |
| D38 | standards の `test/encrypt-password-in-request-data.ts` 等 3 ファイルは `.test.ts` で終わらず、Jest でも Vitest でも実行されていない（`describe`/`it` を含むテストファイル） | `modules/standards/test/` | 確認済み |
| D39 | `switchByRequestMethod` が未知の method で `funcs.notMatch(reqData.payload)` と payload を渡していた。`RequestDataHandlers.notMatch(reqData: GeneralRequestData)` の型、および同じ分岐の `handleDefault(reqData)` とは食い違う。パッケージ内に `notMatch` の呼び出し元は無いが公開 API | `utils/src/switch-by-request-method.ts` の default 分岐、`interfaces/src/request-data-handlers.ts` | 確認済み (実行)。**解消**: 宣言どおり RequestData 全体を渡す（`utils/test/switch-by-request-method.test.ts`）。payload を受け取る前提で `notMatch` を実装していた利用者には挙動の変更 |
| D40 | memory-db のテスト `attaches meta info` が `assert(versions, [...])` と書いており、配列は失敗時メッセージとして扱われるため `versions` が truthy かどうかしか検査していなかった | `memory-db/test/phenyl-memory-client.test.ts` の `describe("insert")` | 確認済み。**解消**: `assert.deepStrictEqual` に変更。実際の値 `[{ id: versionId, op: "" }]` は期待値どおりで、実装側の不具合は無かった |
| D41 | mongodb の `delete` は truthy な `id` か `where` で分岐しており、どちらも falsy（`id: ""` など）だと `result` が undefined のまま分割代入して TypeError を投げていた | `mongodb/src/mongodb-client.ts` の `delete` | 確認済み (実行)。**解消**: memory-db（`hasOwnProperty("where")`）と同じく `"where" in command` で判別し、それ以外は id による削除（空文字の id も id として扱い、該当が無ければ 0）（`mongodb/test/driver-contract.test.ts`）。id が null / undefined のコマンドは問い合わせずに 0（`ignoreUndefined: true` の接続では `{ _id: undefined }` が空のフィルタになり、任意の 1 件を削除していたため）。`id` と `where` の両方を持つコマンドの扱いは D44 |
| D42 | memory-db の id による `delete` は Entity の有無にかかわらず常に 1 を返していた（存在しない id、空文字の id、同じ id の 2 回目の削除でも 1）。mongodb は実際の削除件数（`deletedCount`）を返すため、`DeleteCommandResult.n` が DB 実装で食い違う | `memory-db/src/phenyl-memory-db-client.ts` の `delete`、`mongodb/test/driver-contract.test.ts`（2 回目は 0） | 確認済み (実行)。**解消**: memory-db も Entity があるときだけ 1 を返し、無ければ何も更新せず 0（`memory-db/test/delete.test.ts`）。`id` も `where` も無いコマンドは両実装とも id による削除として 0 |
| D43 | 公開する宣言ファイルは `skipLibCheck: true`（`tsconfig.base.json`）のビルドでしか検査されていなかった。`skipLibCheck: false` の利用者の環境では、依存する sp2 1.6.3 の `@sp2/format` の宣言（`bound-document-path.d.ts`, `bound-create-update-operation.d.ts`）が TS2344（`Type 'T' does not satisfy the constraint 'Object'`）でパッケージごとに 24 件エラーになる | `pnpm check:dts` の出力 | 確認済み (実行)。自前の宣言（28 エントリ）はエラー 0 件。`pnpm check:dts` を CI の `type-check` ジョブに追加。sp2 側のエラーは sp2 の修正待ち（ここでは直せない）。存在しない `types` エントリは失敗とする（D15 の例外は ADR-0018 で解消して削除。`exports` の入れ子の条件もたどり、ESM の宣言も検査する）。検査は `lib: [ES2022, DOM]` で行う: DOM なしでは interfaces の `lib/http.d.ts` が `Headers` を解決できない（interfaces は @types/node を持たないため、利用者に DOM か fetch 型を持つ @types/node が要る） |
| D44 | D41 の修正（`"where" in command` で判別）により、`id` と `where` の両方を持つ delete が `where` による複数削除になっていた（修正前の mongodb は truthy な `id` を優先して 1 件だけ削除）。`DELETE` のクエリ文字列 `?d=` の payload は検証されない（`http-rules/src/decode-request.ts` の `decodeDELETERequest`）ため、`payload.id` で認可するアプリで deleteMany を実行させられる。`{ id: "a", where: null }` も TypeError になっていた。memory-db も `hasOwnProperty("where")` で `where` を優先していた。また memory-db は `.` や `[n]` を含む id（insertOne がドキュメントパスとして入れ子に保存する）を D42 の修正後は削除できなくなっていた | `mongodb/src/mongodb-client.ts`・`memory-db/src/phenyl-memory-db-client.ts` の `delete` | 確認済み (実行)。**解消**: 両実装とも `id` キーがあれば id による削除（空文字の id も。id が null / undefined なら何もせず 0）、無ければ `where` による削除、どちらも無ければ 0。memory-db は insertOne と同じドキュメントパスで Entity を探し、その `id` が一致する場合だけ削除する（`.` を含む id は削除でき、`"a.name"` で Entity `a` のフィールドを消すことはない）。`.` / `[n]` を含む id が入れ子に保存される点（`get` / `find` で読めない）は変えていない。`assertValidDeleteCommand` は従来から `id != null` を優先しており、両方を持つコマンドを拒否すると従来受け付けていた呼び出しが失敗するため拒否はしない（`{ id: null, where }` は検証を通るが、DB 実装は id による削除として 0 を返す） |
| D45 | クエリ文字列の値の型の不一致: `EncodedHttpRequest.qsParams`（`QueryStringParams`）は文字列値のみの型だが、express は qs が解析した `ParsedQs`（繰り返したキー `?a=1&a=2` は配列、括弧付きキー `?a[b]=1` は object）を `@ts-expect-error` で代入し、http-server は `url.parse(url, true).query`（繰り返しは配列）を `as QueryStringParams` でキャストしていた。配列・object が `decodeRequest` と `PhenylRestApi` まで届き、繰り返した `d` は `JSON.parse` の失敗で 500、繰り返した未知のキーは無視、繰り返した `sessionId` は `PhenylRestApi` の検証で 400 だった。lambda-adapter は API Gateway の `queryStringParameters`（繰り返したキーは最後の値だけ）を使い、黙って最後の値を採用していた | `express/src/index.ts`（2 つの middleware の `qsParams = query`）、`http-server/src/index.ts`（`handleIncomingMessage`）、`lambda-adapter/src/index.ts`（`createLambdaHandler`） | 確認済み (実行。ゴールデンテストで旧挙動を記録)。**解消**（5.0.0、ワイヤの破壊的変更。`migration.md`「クエリ文字列の非文字列値の拒否」）: http-rules の `toQueryStringParams` が値がすべて文字列であることを検査し、そうでなければ `BadRequest`（400）を投げる。`decodeRequest` が最初に、`ServerLogic#handleRequest` が振り分け前（`/api/` 以外のパスも）に呼ぶ。アダプタは解析したクエリを `UncheckedHttpRequest`（`qsParams: unknown`）として渡し、`@ts-expect-error` とキャストを削除。lambda-adapter は `multiValueQueryStringParameters` から値を取り、繰り返しは同じく 400。括弧付きキーは express だけが入れ子にする（http-server と API Gateway では `"d[x]"` という文字列キー）ため、その 400 は express の 2 つの middleware だけ |
| D46 | `StandardUserDefinition` の `passwordPropName` はドキュメントパスだが、`encryptPasswordInRequestData` は平文を `getNestedValue`（パスとして解釈）で読み、暗号化した値を `createDocumentPath(passwordPropName)`（`.` をエスケープして 1 つのキーにする）で書いていた。`"auth.password"` では平文が `auth.password` に残り、ハッシュが `"auth.password"` という名前のトップレベルのキーに追加されて保存された（エスケープした名前 `"auth\\.password"` では別のキー `"auth."` の下に、`"a[0].b"` では配列 `a` が object に変わった）。ログインはパス（平文）と比較するため失敗し、応答の除去もパスだけを消すためハッシュが応答に残った。update では `$set: {"auth.password": ...}`（パスそのものをキーにした形）が暗号化されず、`$set: {auth: {...}}`（親の object）は暗号化した値を別キーに追加していた。演算子の無い operation（sp2 が `$set` の operand として適用する `{password: "..."}`）は既定の `"password"` でも暗号化されなかった | `standards/src/encrypt-password-in-request-data.ts` | 確認済み (実行)。**解消**: 読んだのと同じパス（`parseDocumentPath` の結果。配列は配列のまま）の値を置き換え、新しいキーは作らない。update は `$set` などの operand で、パスそのもの・その親のパスのキーの値の中を暗号化する（属性は文字列で比較し `a.0.b` と `a[0].b` は同じ。他の演算子とキーの解釈の扱いは D48）。演算子の無い operation も `$set` の operand として扱う。トップレベルの名前の出力は、演算子の無い operation を除き従来と同じ（新旧の出力の比較で確認。D48 で拒否するようになった operation を除く）。ログイン（`where` のキー）は元からパスとして解釈しており、変更なし。応答の除去（当初は `$unset` / `hasOwnNestedProperty` で、パスとして解釈していた）は D47/D48 の修正で `PasswordPath` に置き換えた。ログインの `credentials` は従来どおり `passwordPropName` の文字列そのものをキーにして読む（api-explorer-client も同じ形で送る）。テストは `standards/test/nested-password-path.test.ts`（PhenylRestApi と memory-db を通して保存された Entity を検査）。既存データの扱いは `migration.md`「パスワードの暗号化の修正」。MongoDB（8.3.17、dev shell）でも入れ子の insert・ログイン・親の `$set`・パスの `$set` を実行して確認（修正前の形の operation は `Updating the path 'auth.password' would create a conflict at 'auth'` で失敗した）。制限（未修正）: エスケープした `.` を含む名前は mongodb で使えない（sp2 の `convertToDotNotationString` がエスケープを戻さず、ログインの `where` は一致せず、update の `$set` は `"auth\\"` の下の `password` に書く。実行して確認）。sp2 1.6.3 の `parseDocumentPath` は 1 つの属性の中の `\\.` を最初の 1 つしか戻さない |
| D47 | `push`（`PushCommand.operations`）の update operation は `encryptPasswordInRequestData` が暗号化しなかった（`// TODO`）。既定の `"password"` でも、パスワードを設定する push は平文を Entity と変更履歴（`_PhenylMeta.versions`）に保存し、`pull` の応答の `operations` で返した。`pull` / push の応答の `operations` は `removePasswordFromResponseData` の対象外（Entity だけを除去）で、パスワードを設定した operation がそのまま返った。ユーザー Entity の `updateMulti` の VersionDiff は、`wrapExecution`（暗号化）より前のリクエストの operation を含めて配信していた | `standards/src/encrypt-password-in-request-data.ts` の `case "push"`、`remove-password-from-response-data.ts`、`rest-api/src/phenyl-rest-api.ts` の `publishVersionDiff`、`rest-api/src/create-version-diff.ts` | 確認済み (実行)。**解消**: push の operation を update と同じく暗号化してから適用・記録する（拒否される operation を含む push は全体を拒否）。`operationIds` の重複排除は再送も同じ operation に暗号化されることに依存する（暗号化関数は決定的。ログインの照合と同じ前提）。`pull` / push の応答の `operations` からも Entity と同じくパスワードを除く。ユーザー Entity の VersionDiff は operation を含めずに配信する（push / updateById と同じ。購読側は pull する）。同期の不変条件（versionId、`appliedOperationIds`、`writeResult`、rebase 後の内容）は `redux/test/integration/password-push.test.ts` と `standards/test/password-scenarios.ts`（memory-db と mongodb）で確認。push したクライアントは自分の commit（平文）をローカルに持ち続ける（サーバーからは返らない） |
| D48 | update / push の operation のキーを memory-db（sp2 の `parseDocumentPath`）と mongodb（`convertToDotNotationString` の後、MongoDB がすべての `.` で分割。`$` で始まる名前は位置指定）で解釈が異なる。`$set: {".password": p}`、`$set: {".auth.password": p}`、`$append: {a: {"b.c": p}}`（`"a.b.c"` に対して）、`"accounts.$[].password"` は memory-db ではパスワードでない位置を指すため暗号化されず、MongoDB ではパスワードの位置に平文を保存した。また `$set` 以外の演算子（`$inc` で `"Henc(1)"` を保存、`$push` など）と `$rename`（名前を暗号化、または暗号化していない値をパスワードの位置へ移動）でもパスワードを書けた。`encryptAt` は文字列の添字や継承したプロパティもたどり、文字列を object に展開しえた | `standards/src/encrypt-password-in-request-data.ts` | 確認済み (実行。mongodb で平文の保存を確認)。**解消**（`standards/src/password-path.ts`）: キーを両方の解釈でパスワードのパスと比較し、両方がパスワード（またはその親）を同じ残りのパスで指すときだけ暗号化し、解釈が食い違う・パスの隣に空の名前がある・パスワードの下を指すキーは 400 `BadRequest`（何も書き込まない）。パスワードの位置・親への `$set` / object の `$append` 以外の書き込み（`$unset` と、パスワード自身への `$pull` / `$pullAll` / `$pop` を除く）と `$rename` も拒否。パスワードの親の配列への `$pull` / `$pullAll` / `$pop` は、別の要素をパスワードの位置へずらす（`$pop: {accounts: -1}` で `accounts[1].password` が `accounts[0].password` になる）ため拒否（応答の operation からは除かない）。MongoDB は配列上の ASCII 数字だけの名前を先頭の 0 を含めて添字と読む（`"00"` は要素 0。`"+0"`・`"-0"`・`" 0"`・`"1e0"` は添字でなく、更新は失敗する。mongod 8.3.17 で確認）ため、MongoDB の解釈では数字の名前を添字として比較する（`$set: {"accounts.00.password": p}` などが平文を保存していた）。パスワードの下を指す `$unset`（`"password."`、`"password[0]"`。memory-db でハッシュが文字の object に、配列が object に変わった）も拒否。パスワードに文字列でない値（数値・配列・object・`true`）を渡すと、従来どおり `encrypt` に渡す（既定の power-crypt はそれらもハッシュ化し、数値のパスワードで insert とログインをするような利用がありうるため拒否しない）。空文字・`0`・`null` など falsy な値は暗号化せずそのまま保存する（従来どおり）。値は object の自身のプロパティだけをたどる。キーの変種を生成して両 DB で検査するテスト（`standards/test/password-scenarios.ts`。mongodb では `mongodb/test/standards-password.test.ts` から実行）。トップレベルの名前の出力は、拒否するようになった operation と演算子の無い operation を除き従来と同じ（新旧の出力の比較で確認） |
