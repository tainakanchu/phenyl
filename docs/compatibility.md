# Phenyl 公開 API インベントリ (互換性追跡用)

> **このドキュメントは Phase 1 着手前（v4.2.0, commit 3cbcd16）のスナップショットである。Phase 1 での変更は synchronization.md §7 と migration.md を参照。**

調査日: 2026-12-17 / 対象バージョン: `@phenyl/*` 4.2.0（5.0.0 から `@phenylene/*`。ADR-0019） (`interfaces`/`rest-api`/`utils` は 4.1.0)。
ソースは変更していない。挙動の記述は「コード読解」に加え、`modules/redux/lib` をビルド済みのまま Node で実行して確認したものを **(実行確認)** と明記している。行番号は `modules/` 配下の相対パス。

## 0. 凡例

「互換性維持の要否」列:

- **must keep**: 他システム/永続データ/ネットワーク上の相手と取り決めている形式。変えると既存の利用者・保存データ・旧クライアント/サーバーが壊れる。
- **should keep**: 公開 API として利用者が直接触れる。変更するなら移行手段 (別名・deprecation) を付ける。
- **may change**: 内部実装寄り、未使用、既に壊れている、またはバグ。挙動を直しても影響が限定的。

---

## 1. @phenylene/redux

### 1.1 公開 export (`redux/src/index.ts:7-17`)

| export 名 | 実体 | 備考 | 要否 |
|---|---|---|---|
| `createRedux` | `createPhenylRedux` の別名 (`index.ts:10` `createPhenylRedux as createRedux`) | **`createPhenylRedux` という名前では export されない** (§1.2) | must keep (`createRedux` 名) |
| `createMiddleware(options)` | `middleware.ts:40` | `options = { client: RestApiClient<TM>, storeKey?: string }` (`:35-38`)。`storeKey` 既定 `"phenyl"` (`:43`) | must keep |
| `createReducer<TM>()` | `reducer.ts:33` | 毎回新しい reducer 関数を返す | must keep |
| `reducer` | `createReducer()` の結果 (`reducer.ts:66`) | 型パラメータ無し (General) | must keep |
| `createInitialState<TM>()` | `reducer.ts:20` | §1.6 | should keep |
| `ActionCreator<TM>` (class) | `action-creator.ts:42` | §1.3 | must keep |
| `actions` | `new ActionCreator()` (`action-creator.ts:251`) | 型パラメータ無し | must keep |
| `LocalStateFinder` | `local-state-finder.ts:15` | §1.7 | should keep |
| `LocalStateUpdater` | `local-state-updater.ts:30` | §1.7 | should keep (op 生成の出力形式は must keep) |
| (未 export) `MiddlewareHandler`, `PhenylRedux` | | `middleware.ts:125` は export されているが index から出ていない。テストは `../../src/middleware` を直接 import | may change |
| (Phase 3 で追加) `createReduxPhenylClient`, `ReduxPhenylClient`, `CONNECT_ACTION_TYPE`, 型 `ReduxPhenylClientOptions` / `ReduxStoreLike` | `redux-client.ts` / `connection.ts` | Redux store を状態保持先とする client（ADR-0011）。既存 export・action・LocalState は不変 | 追加 |

### 1.2 `createRedux` の名称に関する食い違い (調査結果)

- 実在するのは **`createRedux`** (公開名) と、その本体である関数 `createPhenylRedux` (`redux/src/phenyl-redux.ts:6`、パッケージ外からは import 不可)。
- `createRedux(options)` は `{ middleware: createMiddleware(options), reducer: createReducer<TM>(), actions: new ActionCreator<TM>() }` を返す (`phenyl-redux.ts:6-12`, 実行確認: キーは `middleware, reducer, actions`)。
- `modules/redux/README.md` は `createRedux`/`createPhenylRedux` のどちらにも言及せず、`createMiddleware` + `reducer` の手動結線のみを示す。`examples/redux/src/index.ts` も `createMiddleware`/`reducer`/`actions` を個別に import している。
- deprecated クラス `PhenylRedux` (`phenyl-redux.ts:20`) は `index.ts` から export されない。
- Phase 3（ADR-0011）で戻り値に `connect(store)`（`createReduxPhenylClient(store, { storeKey })`）を追加した（キーは `middleware, reducer, actions, connect`）。
  `ActionCreator` には `patch(versionDiff)` を追加。middleware は内部 action `phenyl/@@connect`（payload `{ storeKey, token }`）に応答する（`next` に渡さない）。

### 1.3 README の使用例は動作しない (実行確認)

`redux/README.md` の例は `createStore(reducer, applyMiddleware(createMiddleware({client})))` と reducer をルートに置く。しかしミドルウェアは `store.getState()[storeKey]` を読む (`middleware.ts:47`) ので、`storeKey` (既定 `"phenyl"`) 配下に reducer をマウントする必要がある。README 通りだと最初の dispatch が `TypeError: Cannot read properties of undefined (reading 'entities')` で reject される (実行確認)。正しくは `combineReducers({ phenyl: reducer })` (`examples/redux/src/index.ts:41-50` および `test/helper.ts:78-90` が採用)。

### 1.4 ActionCreator メソッドと生成される Redux アクション

ゴールデンテスト（Phase 3）: `redux/test/spec/compatibility-golden.test.ts` が、全 `ActionCreator` メソッドの action の形（メソッドの一覧との突き合わせつき）、
middleware に dispatch した各操作の戻り値の形（Promise か、resolve する action の type・キー・ops 数、reject）、代表的な流れ（commit → push →
通信失敗 → 再接続 → push → pull）の後の LocalState（`state.error` の格納を含む）を固定する。

全アクションの `tag` は `randomStringWithTimeStamp()` (`@phenylene/utils`)。**例外: `online`/`offline`/`resolveError` は tag 無し**。tag は `network.requests` と `error.actionTag` の相関キーとして使われる。

| メソッド (`action-creator.ts`) | 生成されるアクション | 要否 |
|---|---|---|
| `replace(state)` :43 | `{type:"phenyl/replace", payload: state, tag}` | must keep |
| `useEntities(entityNames[])` :51 | `{type:"phenyl/useEntities", payload: entityNames, tag}` | must keep |
| `reset()` :61 | `{type:"phenyl/reset", tag}` | must keep |
| `assign(ops[])` :68 | `{type:"phenyl/assign", payload: ops, tag}` (`ops` = sp2 `GeneralUpdateOperation[]`) | must keep (reducer の唯一の状態更新窓口) |
| `setSession(session, user?, versionId?)` :76 | `{type:"phenyl/setSession", payload:{session, user}, tag}`。Phase 3 で第 3 引数 `versionId` を追加: 渡したときだけ payload に `versionId` キーが入る（渡さない・`undefined`・`null` なら従来と同じ形） | should keep (§1.8 の問題あり) |
| `unsetSession()` :90 | `{type:"phenyl/unsetSession", tag}` | must keep |
| `follow(entityName, entity, versionId)` :97 | `{type:"phenyl/follow", payload:{entityName, entity, versionId}, tag}` | must keep |
| `followAll(entityName, entities, versionsById)` :113 | `{type:"phenyl/followAll", payload:{entityName, entities, versionsById}, tag}` | must keep |
| `unfollow(entityName, id)` :131 | `{type:"phenyl/unfollow", payload:{entityName, id}, tag}` | must keep |
| `delete(payload: IdDeleteCommand)` :145 | `{type:"phenyl/delete", payload, tag}` | must keep |
| `pushAndCommit(payload: IdUpdateCommand)` :155 | `{type:"phenyl/pushAndCommit", payload, tag}` | should keep |
| `commit(payload: IdUpdateCommand)` :165 | `{type:"phenyl/commit", payload, tag}` | must keep |
| `push(payload)` :175 | `{type:"phenyl/push", payload: {until: -1, ...payload}, tag}`。`payload = {entityName, id, until?, extra?}`。`until` 省略時 -1 = 全コミット | must keep |
| `repush()` :185 | `{type:"phenyl/repush", tag}` | must keep |
| `commitAndPush(payload: IdUpdateCommand)` :192 | `{type:"phenyl/commitAndPush", payload, tag}` | must keep |
| `pull(payload: IdQuery)` :202 | `{type:"phenyl/pull", payload, tag}` (versionId は payload に含めず、ミドルウェアが LocalState から補う) | must keep |
| `login(payload: LoginCommand)` :212 | `{type:"phenyl/login", payload, tag}` | must keep |
| `logout(payload: LogoutCommand)` :222 | `{type:"phenyl/logout", payload, tag}` | must keep |
| `online()` :232 | `{type:"phenyl/online"}` | should keep |
| `offline()` :238 | `{type:"phenyl/offline"}` | should keep |
| `resolveError()` :244 | `{type:"phenyl/resolveError"}` | must keep |
| `resolveUnknown({entityName, id}, mode)`（Phase 2 で追加） | `{type:"phenyl/resolveUnknown", payload:{entityName, id, mode}}`（tag 無し）。`mode` は `"retry"` / `"discard"`（ADR-0009） | 追加 |
| (メソッド無し) | `{type:"phenyl/patch", payload: VersionDiff, tag}` — `PatchAction` 型 (`interfaces/src/action.ts:148`) とミドルウェア処理 (`middleware.ts:88`) は存在するが **ActionCreator に `patch()` が無い**。利用者が手書き dispatch する必要がある | should keep (型+ハンドラ) / ActionCreator 追加は may |

型は全て `@phenylene/interfaces` の `*ActionOf<TM, ...>` (`interfaces/src/action.ts:220-300`)。`ActionWithTypeMap` / `GeneralAction` が全アクションの union (`:302-352`)。

### 1.5 ミドルウェアの dispatch の戻り値・完了タイミング

ルーティングは `middleware.ts:57-117` の `switch (action.type)`。

**戻り値の規則**:

- `phenyl/replace`, `phenyl/reset`, `phenyl/assign`, およびそれ以外の未知の type は `default: return next(action)` (`:115-116`) で、**Promise ではなく action オブジェクトを同期的に返す** (実行確認: `dispatch(actions.assign(...))` は `Promise` でなく `{type:"phenyl/assign", payload, tag}`)。
- その他の `phenyl/*` は全て `MiddlewareHandler` の `async` メソッドを返すため **常に `Promise`**。
- Promise の resolve 値は、各ハンドラ最後の `assignToState(...ops)` が `this.next(actions.assign(ops))` を返した値、すなわち **`{type:"phenyl/assign", payload: GeneralUpdateOperation[], tag}`** (`middleware.ts:152-154`)。`payload` は最後に適用した op 群。例外:
  - `push` でコミット 0 件 (`commitsToPush.length === 0`): 元の `phenyl/push` アクション自体を `next(action)` して返す。ネットワーク呼び出し無し、`network.requests` も触らない (`:301-303`)。
  - `repush`: 最後に空の `assignToState()` → `payload: []` の assign (`:447`)。`unreachedCommits` が空ならループに入らず即これ。
  - `useEntities`: 新規追加する entityName が無ければ `payload: []`。

**完了タイミング**:

- 全ハンドラは async 関数なので、**最初の `await` までは同期的に実行される**。`this.next` による状態更新は同期的に reducer へ届くため、`dispatch()` から制御が戻った時点で以下が既に state に反映されている: `commit` の結果 (`:279-283`)、`commitAndPush` の commit と `network.requests` への tag 追加 (`:198-201`)、`push`/`delete` の `network.requests` への tag 追加 (`:305`, `:455`)、`follow`/`unfollow`/`setSession`/`online` 等の全ての非通信アクション。
- 通信を伴うもの (`commitAndPush`, `push`, `repush`, `delete`, `login`, `pushAndCommit`, `pull`, `logout`) の Promise は、HTTP 応答を受けて最終 `assign` を適用した **後** に resolve する。resolve 時には `removeNetworkRequest` まで state に反映済み。
- `repush` は未到達コミットごとに順次 `await` し、1 件ごとに `assign` を適用 (`:443`) してから次へ進む。途中経過が state に見える。

**エラー処理 (どこで何が起こるか)**:

state の `error` は単一スロットで、`LocalStateUpdater.error(e, tag)` が `{type, at, message, actionTag}` を `$set` する (`local-state-updater.ts:417-432`)。`createError` (`utils/src/create-error.ts:67`) を通すので、素の `Error` は `at: "local"`、`type: "InvalidData"` (`constructor === Error`) か `"CodeProblem"`、サーバーエラーは `at: "server"` で `type` は `BadRequest|Unauthorized|Forbidden|NotFound|InternalServer`、通信失敗 (`http-client`) は `at: "local"`, `type: "NetworkFailed"`。`stack`/`detail` は state に入らない。上書きのみで、クリアは `resolveError`/`reset` (`replace` はキー削除不可)。成功した後続アクションは error を消さない（Phase 2 の例外: 結果不明の error は、その Entity の結果が分かりブロックが無くなると engine が消す。ADR-0009）。
Phase 2 の変更: push / delete が結果を示さないサーバーの error（`detail.writeResult: "unknown"` の印、または印の無い `InternalServer`）や形の不正な push 応答で失敗した場合は、サーバーの error をそのまま記録せず、結果不明の error（`type: "InvalidData"`, `at: "local"`, message が `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` / `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` で始まる）を記録し、その Entity の push を拒否する。すぐに pull で確認し、送信時の versionId が返ればサーバーの error を記録して解除する（delete は Entity があれば versionId によらず解除）。それ以外は後の pull・`resolveUnknown`・follow し直しで解ける（クライアントが送信時に遅れていた場合は、pull では確認できず `resolveUnknown`・follow し直しでしか解けない）（`docs/migration.md`「Phase 2: リクエストのタイムアウトと結果不明」）。`"notApplied"` の印の付いた `InternalServer` は従来どおりサーバーの error として記録する。

| アクション | クライアント API 失敗 (`client.*` の reject) | state 前提違反 (未 follow など `getEntityInfo`/`commit` の throw) |
|---|---|---|
| `commitAndPush` (`:193-274`) | `state.error` に記録。`NetworkFailed` なら `unreachedCommits` 追加 + `network.isOnline=false`。**コミットはローカルに残る**。`finally` で tag 除去 | **Promise reject** (commit は assign 前に throw するので state 変化なし、`:198-201`) |
| `push` (`:292-378`) | `commitAndPush` と同様 (`NetworkFailed` で unreached 追加 + offline) | **reject** (try の外, `:294-299`) |
| `repush` (`:385-448`) | `state.error` に記録するのみ (`offline` にはしない、unreached は残す)。次の unreached へ継続 | **reject** (途中の反復で。先行分は適用済み) |
| `delete` (`:453-470`) | `state.error` に記録 (`NetworkFailed` でも offline にならない)。成功時のみ `unfollow` | 該当なし (state を読まない) |
| `login` (`:502-526`) | `state.error` に記録。成功時 `setSession` (+ `result.user` と `result.versionId` があれば user を follow。Phase 6 から、user の Entity に commits があれば捨てずに残す: ADR-0014) | 該当なし |
| `logout` (`:531-537`) | **try/catch 無し → Promise reject**。state は reset されず、`error` も記録されない | 該当なし |
| `pull` (`:628-663`) | **try/catch 無し → Promise reject**。`network.requests`/`error` も触らない | **reject** (`getEntityInfo`) |
| `pushAndCommit` (`:552-616`) | `state.error` に記録。コミットはローカルに入らない | **reject**。ただし `networkRequest` 追加済みで `finally` に入らないため **tag が `network.requests` に残留** (`:555-562`) |
| `patch` (`:542-545`) | 該当なし | **reject** (未 follow の entity → `getEntityInfo`) |
| その他 (`follow`, `followAll`, `unfollow`, `setSession`, `unsetSession`, `online`, `offline`, `resolveError`, `useEntities`, `commit`) | 通信なし | `commit` のみ未 follow で **reject** (`LocalStateUpdater.commit` が throw, `local-state-updater.ts:61-64`) |

注意: `middleware.ts:191,290,383` のコメントは「Authorization Error のときだけロールバックされる」と書くが、そのロールバックを実装するコードは存在しない (`Unauthorized`/`rollback` は src 内でコメントにしか現れない)。実際は `NetworkFailed` 以外のエラーでは state.error を設定するだけでコミットは保持される。

要否: 戻り値の形 (`Promise<assign action>`、default は同期 action)、`state.error` の 4 フィールド、`NetworkFailed` のみ特別扱い、という挙動は利用者コード (`await dispatch`, `state.phenyl.error`) が依存し得るので **must keep**。`logout`/`pull` が reject する点は *should keep* (変更するなら破壊的変更として告知)。`pushAndCommit` の tag 残留・commit 結果の破棄 (§1.8) は **may change** (バグ)。

### 1.6 LocalState の形 / reducer

形は `interfaces/src/local-state.ts:39-51` (`LocalState<RM, AM>`):

```
{ entities: { [entityName]: { [id]: { origin, versionId: string|null, commits: op[], head: E|null } } },
  network: { requests: string[]; isOnline: boolean },
  unreachedCommits: { entityName, id, commitCount }[],
  error?: { type, at, message, actionTag },   // 型は PhenylError だが実際に入るのは左記 4 項目
  session?: Session | null }
```

- 初期値 (`reducer.ts:20-30`): `entities: {}`, `unreachedCommits: []`, `network: {requests: [], isOnline: true}` (`error`/`session` キー無し)。**must keep** (永続化している利用者がいる前提で形式は固定)。
- reducer (`reducer.ts:33-66`): `state == null` → 初期状態 (action 種別を見ない、`:43-44`) / `phenyl/replace` → `{...state, ...payload}` / `phenyl/reset` → 初期状態 / `phenyl/assign` → `update(state, ...payload)` (sp2) / 他 → そのまま。**must keep**。
- `head` はコミット無しのとき `null` (`LocalStateUpdater.follow` `:123-139`, `synchronize` `:337-351`)。`LocalStateFinder.getHeadEntity` は `head ?? origin` 相当 (`local-state-finder.ts:64`)。`head` を直接読む利用者は null を考慮する必要がある。

### 1.7 LocalStateFinder / LocalStateUpdater の static メソッド

`LocalStateFinder` (`local-state-finder.ts`、全て `(state: LocalStateOf<TM>, ...)`):

| メソッド | シグネチャ / 挙動 | 要否 |
|---|---|---|
| `hasEntityField(state, entityName)` :19 | `state.entities[entityName] != null` | should keep |
| `hasEntity(state, {entityName, id})` :29 | boolean | should keep |
| `getHeadEntity(state, {entityName, id})` :46 | `head ?? origin`。entityName/id 不在で **throw** (`:52-62`) | should keep |
| `getEntityInfo(state, {entityName, id})` :72 | `{origin, versionId, commits, head}`。不在で **throw** | should keep |
| `hasDiffBetweenOriginAndHead(state, query)` :92 | `getHeadEntity !== origin` (参照比較) | may change (参照比較は `head: null`/再構築で不安定) |

`LocalStateUpdater` (`local-state-updater.ts`、全て `GeneralUpdateOperation` を返す純関数。**返す op のパス/形が reducer 入力の契約** で、テスト `redux/test/spec/local-state-updater.test.ts` が deepStrictEqual で固定している):

| メソッド | 行 | 生成する op の要点 | 要否 |
|---|---|---|---|
| `initialize(state, entityName)` | 34 | `$set: {"entities.<name>": {}}` | must keep |
| `commit(state, IdUpdateCommand)` | 49 | `$push commits`, `$set head=update(headEntity, op)`。未 follow は throw | must keep |
| `revert(state, {entityName,id,operations})` | 85 | commits から該当 op を除去し head 再計算 | may change (src 未使用、テストのみ) |
| `follow(state, entityName, entity, versionId)` | 123 | `$set entities.<name>.<id> = {origin: entity, versionId, commits: [], head: null}` | must keep |
| `unfollow(state, entityName, id)` | 144 | `$unset` | must keep |
| `addUnreachedCommits(state, {entityName,id,commitCount})` | 159 | 既存キュー分を差し引いた `commitCount` を `$push unreachedCommits`。差が 0 以下なら `{}` | must keep |
| `removeUnreachedCommits(state, commit)` | 189 | `$pull ... {$in:[commit]}` | must keep |
| `clearUnreachedCommitsByEntityInfo(state, entityName, id)` | 208 | `$pull {entityName, id}` | must keep |
| `networkRequest(state, tag)` / `removeNetworkRequest(state, tag)` | 229 / 243 | `$push network.requests` / `$set network.requests = removeOne(...)` (state 依存で配列を再計算) | must keep |
| `patch(state, VersionDiff)` | 262 | prevVersionId 一致時のみ。**op を適用せず** `versionId` を進め head を再計算 (`:276`)。不一致は `{}` | should keep (§1.8: 現状は不完全だがテストが固定) |
| `rebase(state, PushCommand-like)` | 296 | origin に master op を適用、commits があれば head 再計算、無ければ `head: null` | must keep |
| `synchronize(state, pushCommand, localCommits)` | 327 | origin に master op + 送信済み localCommits を適用し、残コミット (`commits.slice(localCommits.length)`) と head を再構築 | must keep |
| `followAll(state, entityName, entities, versionsById)` | 358 | 全 entity を 1 つの `$set` に集約 | must keep |
| `setSession(state, session, user, versionId?)` | 382 | `$set session`。`user != null && versionId != null` のときだけ user を follow (`:395`)。Engine（`login` / `setSession`）はこの関数で follow する前に user の Entity の commits を確かめ、あれば残す（ADR-0014）。この関数自体は変えていない | should keep |
| `unsetSession()` | 406 | `$unset session` | must keep |
| `error(e, actionTag)` | 417 | `$set error = {type, at, message, actionTag}` | must keep |
| `online()` / `offline()` | 437 / 448 | `$set network.isOnline` | must keep |
| `resolveError()` | 459 | `$unset error` | must keep |

### 1.8 redux で見つかった互換性上の注意点

1. （Phase 3 で `ActionCreator.setSession(session, user, versionId)` を追加。Redux-backed client の `setSession` は `versionId` を渡す。以下は `versionId` を渡さない場合）`ActionCreator.setSession(session, user)` は `versionId` を payload に入れないため、ハンドラ (`middleware.ts:668-675`) が `LocalStateUpdater.setSession(..., versionId=undefined)` を呼び、**`user` が渡されても entities に follow されない** (実行確認: `entities` は `{a:{}}` のまま、`session` だけが入った)。`login` 成功時は `result.versionId` を使うので user が follow される。→ `setSession` に user を渡す利用者は意図通り動いていない可能性。修正は挙動変更になる (may change だが影響を告知)。
2. `phenyl/patch` は VersionDiff に op が無いため origin を更新せず `versionId` だけ更新する (`local-state-updater.ts:276`)。以後の `pull` は新しい `versionId` を基準にするため、**サーバー差分の取りこぼし** につながり得る (推測: 実害は通常 `pull` 前に patch が走る使い方に依存)。テスト `local-state-updater.test.ts:285-305` / `middleware.test.ts:719-745` が現挙動を固定している。
3. `pushAndCommit` は `LocalStateUpdater.commit(...)` の戻り値を捨てる (`middleware.ts:558`)。意図 (push 成功後に commit) としては結果的に正しいが、`commits` + 新 operation を一括 push しその結果を `synchronize` するため、**既存の未送信コミットも一緒に送られる**。ドキュメント化されていない。

---

## 2. @phenylene/interfaces の主要型

`@phenylene/interfaces` は実行時コードを持たず (`lib/index.js` は空相当)、型のみ。`src/index.ts` は 39 本の `export *` (自己参照の `./index` を含む)。**ここでの型変更は全パッケージ + 全利用者のコンパイルに波及するため基本的に must keep**。

| 型 | 定義 | 形 / 役割 | 要否 |
|---|---|---|---|
| `GeneralTypeMap` | `type-map.ts:58-63` | `{ entities: GeneralEntityRestInfoMap; customQueries: GeneralCustomMap; customCommands: GeneralCustomMap; auths: GeneralAuthCommandMap }` | must keep |
| TypeMap ヘルパ (entity) | `entity-rest-info-map.ts` | `EntityNameOf` :207, `EntityRestInfoMapOf` :101, `RequestEntityMapOf` :108, `ResponseEntityMapOf` :117, `EntityRestInfoOf` :124, `RequestEntityOf` :137, `ResponseEntityOf` :150, `EntityExtraParamsOf` :163, `EntityExtraResultOf` :185, `ReqRes` :79, `GeneralEntityMap` :28 | must keep |
| TypeMap ヘルパ (auth) | `auth-command-map.ts` | `AuthCommandMapOf` :36, `UserEntityNameOf` :55, `NonUserEntityNameOf` :62, `AuthCredentialsOf` :70, `AuthSessionOf` :87, `AllSessions` :109, `ResponseAuthUserOf` :127 | must keep |
| TypeMap ヘルパ (custom) | `custom-map.ts` | `CustomQueryMapOf` :52, `CustomQueryNameOf` :65, `CustomQueryParamsOf`/`ResultValueOf`/`ExtraParamsOf`/`ExtraResultOf` :73-127、command 版 :146-232 | must keep |
| `RestApiClient<TM>` | `client.ts:499-504` | `RestApiEntityClient<EntityRestInfoMapOf<TM>> & CustomClient<...> & AuthClient<...> & RestApiHandler<TM>`。`find/findOne/get/getByIds/pull/insertOne/insertMulti/insertAndGet/insertAndGetMulti/updateById/updateMulti/updateAndGet/updateAndFetch/push/delete`(:186-306)、`runCustomQuery/runCustomCommand`(:416)、`login/logout`(:469)、`handleRequestData`。各メソッドは末尾に `sessionId?: string \| null` を取る | must keep (`redux` ミドルウェアがこの形に依存) |
| `GeneralRestApiClient` | `client.ts:511` | 型パラメータ無し版 | should keep |
| `PushCommand<EN, EP>` | `command.ts:89-96` | `{ entityName: EN; id: string; operations: GeneralUpdateOperation[]; versionId: string \| null; extra?: EP }` | must keep (ワイヤ形式) |
| `PushCommandResult<E, ER>` | `command-result.ts:61-81` | `{n, hasEntity: 0, operations, versionId: string, prevVersionId: string\|null, extra?} \| {n, hasEntity: 1, entity: E, versionId, prevVersionId, extra?}` (判別キー `hasEntity` は `0\|1` の数値) | must keep (ワイヤ形式) |
| `PullQuery<EN, EP>` | `query.ts:34-41` | `{ entityName; id; versionId: string \| null; extra? }` | must keep |
| `PullQueryResult<E, ER>` | `query-result.ts:29-39` | `PulledPullQueryResult {pulled: 1, operations, versionId: string\|null, extra?} \| SingleQueryResult {entity, versionId, extra?, pulled?: undefined}` (判別キー `pulled`) | must keep |
| `IdQuery`, `IdUpdateCommand` | `query.ts`, `command.ts:59-68` | `IdUpdateCommand = {entityName; id; operation; filter?; extra?}` (redux の commit 系の payload) | must keep |
| `LoginCommand` / `LogoutCommand` | `command.ts:150-168` | `{entityName, credentials, extra?}` / `{sessionId, userId, entityName, extra?}` (**logout は `userId` も必須**) | must keep |
| `LoginCommandResult` | `command-result.ts:89-99` | `{session, user: E\|null, versionId: string\|null, extra?}` | must keep |
| `VersionDiff<EN>` | `versioning.ts:26-31` | `{ entityName: EN; id: string; prevVersionId: string; versionId: string }` (op を含まない)。`EN` に default `string` (TODO で削除予定) | must keep (WebSocket ワイヤ形式。`updateMulti` 系は実行時に `operation` 余剰フィールドが付く: `rest-api/src/create-version-diff.ts:121`) |
| `VersionDiffPublisher` / `VersionDiffSubscriber` / `VersionDiffListener` | `versioning.ts:57-65` | `publishVersionDiff(vd)` / `subscribeVersionDiff(listener)` | should keep (スケールアウト用の差し替え点) |
| `EntityMetaInfo` / `EntityVersion` | `versioning.ts:7-23` | `{versions: {id, op: string}[]; locked?: {timestamp, clientHeadVersionId, ops: string[]}}` — DB に保存される `_PhenylMeta` | **must keep** (永続データ形式。変更には移行が必要) |
| `PushValidation` | `versioning.ts:72-76` | `(command, entity, masterOperations?) => void` (throw で拒否) | should keep |
| `LocalState` 系 | `local-state.ts` | `LocalEntityInfo` :18, `LocalEntityInfoById` :25, `LocalEntityState` :29, `UnreachedCommit` :33, `LocalState` :39, `LocalStateOf` :53, `GeneralLocalState` :58 | must keep |
| Action 系 | `action.ts` | `AssignAction`, `ReplaceAction`, `ResetAction`, `UseEntitiesAction`, `CommitAction`, `PushAction`, `RePushAction`, `CommitAndPushAction`, `DeleteAction`, `FollowAction`, `FollowAllAction`, `LoginAction`, `LogoutAction`, `PatchAction`, `PullAction`, `PushAndCommitAction`, `ResolveErrorAction`, `SetSessionAction`, `UnfollowAction`, `UnsetSessionAction`, `OnlineAction`, `OfflineAction` と各 `*Of<TM,...>`、`ActionWithTypeMap`/`GeneralAction` | must keep |
| Definition 系 | `entity-definition.ts`, `user-definition.ts`, `custom-query-definition.ts`, `custom-command-definition.ts`, `functional-group.ts` | `GeneralDefinition { authorize?, normalize?, validate?, wrapExecution? }`、`UserDefinition.authenticate` 必須、`FunctionalGroup<TM> = Partial<{users, nonUsers, customQueries, customCommands}>` | must keep (サーバー拡張の入口) |
| `OlderFunctionalGroup` ほか | `older-functional-group.ts` | どこからも参照されない旧形式 | may change |
| エラー型 | `error.ts` | `ServerErrorType` = BadRequest/Unauthorized/Forbidden/NotFound/InternalServer、`LocalErrorType` = NetworkFailed/InvalidData/CodeProblem、`PhenylError`、`ErrorResponseData {type:"error", payload: ServerError}` (`response-data.ts:301`) | must keep (`NetworkFailed` は redux が分岐に使用) |
| `HttpClientParams` | `http-client.ts:1-11` | `{url, sessionId?, modifyPath?}`。**`sessionId` は宣言されているが `PhenylHttpClient` は読まない** (`http-client/src/index.ts:61-65` は `url`/`modifyPath` のみ) | should keep (型) / 実装は may change |

---

## 3. その他パッケージの公開 export

### 3.1 @phenylene/http-client

| export | 内容 | 要否 |
|---|---|---|
| `default` `PhenylHttpClient<TM>` (`http-client/src/index.ts:37`) | `extends PhenylRestApiClient<TM>`。`new PhenylHttpClient({ url, modifyPath? })`。`handleRequestData` (`:66`) が `encodeRequest` → `fetch(url + modifyPath(path) + qs, {method, headers, body})` → `decodeResponse`。`fetch` の reject は `createLocalError(e, "NetworkFailed")` に変換して throw (`:81`)。`requestText(path, params?)` (`:101`付近) は任意パスの text 取得 | must keep |
| 継承される API | `find/findOne/get/getByIds/pull/insert*/update*/push/delete/runCustomQuery/runCustomCommand/login/logout` (`utils/src/phenyl-rest-api-client.ts`)。サーバーが `type:"error"` を返すと `createServerError(payload)` を throw | must keep |

**named export は無い** (default のみ)。

### 3.2 @phenylene/rest-api

| export | 内容 | 要否 |
|---|---|---|
| `default` `PhenylRestApi<TM>` (`rest-api/src/index.ts:1-2`) | `new PhenylRestApi(functionalGroup, { entityClient, sessionClient?, versionDiffPublisher? })` (`phenyl-rest-api.ts:55-74`)。公開メンバー: `entityClient`, `sessionClient`, `versionDiffPublisher`, `client` (getter), `handleRequestData(reqData)`, `createDirectClient()` | must keep |
| 非公開 | `DefinitionExecutor` 群 (`definition-executor.ts`)、`createVersionDiff` は index から出ない | may change |

エラー応答の形: authorize false → `{type:"error", payload: ServerError(type:"Unauthorized")}` (HTTP 401)、validate 失敗 → `BadRequest` (400) だがメッセージにタイポ (`validationError.mesage`, `:109-112`。**Phase 5 で修正 (D7)**: `"Validation Failed. <message>"`)、Definition 未登録 → `NotFound` (404)。**must keep** (ステータスコードとエラー型は利用者が分岐に使う)。

### 3.3 @phenylene/central-state

`central-state/src/index.ts`:

| export | 内容 | 要否 |
|---|---|---|
| `PhenylEntityClient<M>` | `new PhenylEntityClient(dbClient, { validatePushCommand? })`。`EntityClient<M>` 実装。ロック/バージョニング/`pull`/`push` | must keep |
| `PhenylEntityClientOptions` | `{ validatePushCommand?: PushValidation<M> }` | must keep |
| `PhenylSessionClient<AM>` | `new PhenylSessionClient(dbClient)`。`get/create/set/delete`。予約 entity 名 `_PhenylSession` | must keep (`_PhenylSession` は永続データ名) |
| (非 export) `Versioning` | static ヘルパ。`createPullQueryResult`, `createPushCommandResult` など | may change (index から出ていない。ただし挙動はワイヤ形式を決める) |
| 既定 `validatePushCommand` | `masterOperations == null` を拒否 (`entity-client.ts:373-383`) | should keep (挙動。緩めるなら互換性への影響を検討) |

DB 側の保存形式: `_PhenylMeta.versions` は直近 100 件 (`$slice: -100`, `versioning.ts:176`)、`op` は `JSON.stringify(operation)`。push 中は `_PhenylMeta.locked` が付く。**must keep (永続データ)**。

### 3.4 @phenylene/mongodb

> 2026-12-18 追記（スナップショット後の変更）: MongoDB Node.js ドライバを 4.17 → 7.10 に更新（ADR-0013、`migration.md`）。

| export | 内容 | 要否 |
|---|---|---|
| `connect(url, dbName, mongoClientOptions?)` | `MongoDbConnection` を返す。第 3 引数はドライバの `MongoClientOptions` | should keep（引数の形。オプションの型はドライバのメジャーに従って変わる） |
| `PhenylMongoDbClient` / `createEntityClient` / `PhenylMongoDbEntityClient` / `createPhenylClients` | `DbClient` / `EntityClient` の MongoDB 実装。`watch()` はドライバの `ChangeStream` を返す | must keep |
| 保存形式 | `id` を `_id` に保存。24 桁の小文字 16 進は `ObjectId`、それ以外は文字列のまま。読み出し時に `id`（文字列）へ戻す | must keep (永続データ) |

ドライバの型（`MongoClientOptions`、`Collection`、`ChangeStream`）を公開しているため、ドライバのメジャー更新は利用者にとって型の破壊的変更になる。サーバーとの互換性はドライバのバージョンで決まる（MongoDB 8.0 の正式対応はドライバ 6.9 以上）。

---

## 4. HTTP ワイヤプロトコル (http-rules)

> **Phase 5 以降、この節の取り決めはゴールデンテストで固定している**: `modules/express/test/wire-protocol.golden.test.ts`
> （ケースは `wire-protocol/cases.ts`、期待値は `wire-protocol/expected.ts`）。全メソッドと代表的なエラーについて、
> `PhenylHttpClient` が送る request と、express の 2 つの middleware・`@phenylene/http-server` が返すステータス・JSON 本文を固定する（3 フロントで一致）。
> 期待値の変更は wire の変更であり、`migration.md` に行を足す。Phase 5 で変えたのは D7・D9・D35・D36 の 4 点（`migration.md`「Phase 5」）。5.0.0 ではほかに D45（クエリ文字列の非文字列値を 400 で拒否。`migration.md`「クエリ文字列の非文字列値の拒否」）を変えた。
> テストで確認した事実（この節の推測を置き換える）:
>
> - insert 系 4 メソッド（insertOne / insertMulti / insertAndGet / insertAndGetMulti）はすべて **201**。Phase 5 までは insertOne / insertMulti が 200 だった（D35。Phase 5 で修正、ワイヤの破壊的変更。`migration.md`「Phase 5」）。
> - エラー本文は `{type:"error", payload:{ok:0, at:"server", type, message, stack, detail}}`。`PhenylRestApi` を通った失敗は
>   `detail.writeResult`（`"notApplied"` / `"unknown"`、ADR-0009）を持つ。デコード失敗（パス深さ超過など）は持たない。
>   型を持たない `Error` は `BadRequest`（400）、それ以外のクラスは `InternalServer`（500）に推定される（既定の push 検証の失敗は 400）。
> - logout: 未知の sessionId でも `{ok:1}`（200。memory-db で実行確認、mongodb も削除件数を見ないため同じ）。`PhenylSessionClient#delete` は存在を確認しない。
>   **これを意図した挙動とする（冪等。Phase 5 で決定）**: 期限切れ・削除済みの session での logout も成功する。400（`"sessionId not found"`、`writeResult: "unknown"`）は `sessionId` が無い（null）場合だけ（実行確認。ゴールデンテストで固定）。
> - 複数 op の push の `prevVersionId` は push 前ではなく最後の op の直前の version（D12。**変更しないと決定**。理由は下記 §5-10）。
> - Phase 6（ADR-0012、追加のみ）: `operationIds` 付きの push は応答に `appliedOperationIds` / `duplicateOperationIds` を持ち、重複を飛ばした場合は `hasEntity: 1`。
>   `PhenylRestApi` の `respondWithOperationIds: false`（記録モード。ローリングデプロイ用）では、重複排除は同じだが応答にこの 2 つのフィールドが無い。
>   重複排除できない ID の並びは 400 `BadRequest`（`writeResult: "unknown"`）、不正な `operationIds` は 400（`"notApplied"`）。`operationIds` の無い push は従来と同じ（既存ケースは無変更）。
> - updateMulti / updateAndFetch では、更新された全 Entity が同じ新 versionId を持つ。
> - 単一 DELETE（本文なし）にも `Content-Type: application/json` が付く。`?sessionId=` は `authorization` ヘッダより優先される。
> - content-type: express の 2 つの middleware は `application/json; charset=utf-8`、`@phenylene/http-server` は `application/json`。
>   Phenyl が付ける応答ヘッダは 3 フロントとも `content-type` と `content-length` だけ（`date`・`connection`・`keep-alive`・express の `etag`・`x-powered-by` を除く。POST・PUT・エラーで確認）。
>   `PhenylHttpClient` が付ける request ヘッダは `encodeRequest` のもの（`Content-Type`・`authorization`）だけ（fetch 実装の既定ヘッダを除く）。
> - 本文が JSON として不正な POST は `InternalServer`（500。`SyntaxError` は素の `Error` ではないため）で、デコード失敗なので `writeResult` を持たない。
> - `/api/` 以外のパス: express の 2 つの middleware は `next()`（express 既定の 404 HTML）、`@phenylene/http-server` は `ServerLogic` 既定の 404 テキスト。
> - クエリ文字列の値はすべて単一の文字列でなければならない（D45。5.0.0 で変更、ワイヤの破壊的変更。`migration.md`「クエリ文字列の非文字列値の拒否」）。
>   同じキーの繰り返し（`?sessionId=a&sessionId=b`。3 フロントと `@phenylene/lambda-adapter` で配列になる）は、どのキーでも 400 `BadRequest`（デコード失敗なので `writeResult` を持たない）。
>   express の qs が入れ子にする括弧付きキー（`?d[x]=1`、Phenyl が読まない `?x[]=1` も。繰り返していなくても）も express の 2 つの middleware では 400。`@phenylene/http-server`（Node の querystring）と API Gateway は入れ子にしないため、`"d[x]"` という名前の未知のキーとして無視される。
>   `ServerLogic` 経由（`createPhenylMiddleware`・http-server・lambda-adapter）では `/api/` 以外のパスでも同じ 400 になる。`PhenylHttpClient` が送るクエリは `d` の 1 キーだけ（ゴールデンテストで確認）。

エンコード: `http-rules/src/encode-request.ts`、デコード: `decode-request.ts`、ステータス: `get-status-code.ts`。全 API パスは `/api` 始まり (`isApiRequest` = `path.slice(0,5) === "/api/"`, `encode-request.ts:219-221`)。`ServerLogic`/`PhenylHttpClient` は `modifyPath` でプレフィックスを変換可能。パス深さは最大 `/api/<a>/<b>` (3 セグメント以上は throw, `decode-request.ts:374-378`)。

共通事項:

- セッション: クライアントは **`authorization: <sessionId>`** ヘッダ (`Bearer ` などのスキーム無し)。サーバーは `?sessionId=` クエリ優先、次にヘッダ (`decodeSessionId` `:344-353`)。
- GET/DELETE のペイロードは **クエリ文字列 `d=<JSON>`** (`createQsParams` `encode-request.ts:227-231`。`undefined` は `null` にシリアライズ)。`PhenylHttpClient` が `encodeURIComponent` する。POST/PUT のペイロードは JSON ボディ (`Content-Type: application/json`)。
- 成功 JSON: `{type: <method>, payload: <Result>}`。エラー JSON: `{type: "error", payload: ServerError}` (`ErrorResponseData`)。ステータス: insert 系 (`insertOne`/`insertMulti`/`insertAndGet`/`insertAndGetMulti`) 201、エラーは BadRequest 400 / Unauthorized 401 / Forbidden 403 / NotFound 404 / その他 500、それ以外 200 (`get-status-code.ts`)。Phase 5 までは 201 の判定が存在しない type `"insert"` を見ていたため、`insertOne`/`insertMulti` は 200 だった (D35)。`PhenylHttpClient` はステータスを見ない (`decodeResponse` は本文だけを読む)。
- レスポンスは `content-type: application/json` + `content-length` (`encode-response.ts`)。

| 操作 | メソッド / パス | ペイロードの運び方 | 要否 |
|---|---|---|---|
| `find` | GET `/api/<entity>/find` | `d` = `WhereQuery` JSON | must keep |
| `findOne` | GET `/api/<entity>/findOne` | `d` | must keep |
| `get` | GET `/api/<entity>/<id>` | クエリ無し。**`d` が空 (キー無し) の GET は id 取得とみなす** (`decode-request.ts:86-94`) | must keep |
| `getByIds` | GET `/api/<entity>/getByIds` | `d` = `{ids}` | must keep |
| **`pull`** | GET `/api/<entity>/pull` | `d` = `PullQuery` JSON `{entityName,id,versionId,extra?}` | must keep |
| `insertOne`/`insertMulti` | POST `/api/<entity>/insertOne` / `insertMulti` | ボディ `{entityName, value}` / `{values}`。パスが `/api/<entity>` のみの場合は `value`/`values` の有無で判定 (`:151-156`) | must keep |
| `insertAndGet` / `insertAndGetMulti` | POST `/api/<entity>/insertAndGet` / `insertAndGetMulti` | ボディ | must keep |
| `updateById` | PUT `/api/<entity>/updateById` (パス省略 `/api/<entity>` や `/api/<entity>/<id>` も可: 認識できない第 2 セグメントは id 扱いで `operation` 必須, `:232-261`) | ボディ `IdUpdateCommand` | must keep |
| `updateMulti` / `updateAndGet` / `updateAndFetch` | PUT `/api/<entity>/<method>` | ボディ | must keep |
| **`push`** | PUT `/api/<entity>/push` | ボディ `PushCommand` JSON `{entityName,id,operations,versionId,operationIds?,extra?}`。応答 `{type:"push", payload: PushCommandResult}`（`operationIds` を送った場合だけ `appliedOperationIds` / `duplicateOperationIds` が付く。Phase 6、ADR-0012） | must keep（`operationIds` は追加のみ） |
| `delete` (単一) | DELETE `/api/<entity>/<id>` | ボディ無し。`payload.id` を持つ command のみ | must keep |
| `delete` (複数) | DELETE `/api/<entity>/delete` | `d` = MultiDeleteCommand。ペイロード空だと delete 扱いにならず throw (`:282-309`) | must keep |
| `runCustomQuery` | GET `/api/<queryName>` | `d` = `{name?, params, extra?}` (`name` は URL と不一致なら throw) | must keep |
| `runCustomCommand` | POST `/api/<commandName>` | ボディ `{name?, params, extra?}` | must keep |
| **`login`** | POST `/api/<userEntityName>/login` | ボディ `LoginCommand` `{entityName, credentials, extra?}`。応答 `{type:"login", payload:{session, user, versionId}}` | must keep |
| **`logout`** | POST `/api/<userEntityName>/logout` | ボディ `LogoutCommand` `{sessionId, userId, entityName, extra?}`。応答 `{type:"logout", payload:{ok:1}}`。未知・削除済みの sessionId でも 200 `{ok:1}`（冪等。ゴールデンテストで固定）。`sessionId` が無い（null）場合だけ 400 | must keep |

その他の取り決め:

- **衝突する名前**: 第 2 セグメントが予約語 (`find`, `findOne`, `getByIds`, `pull`, `login`, ...) と同じ id の entity は、GET (`get`) や DELETE (単一) で曖昧になる。`/` を含む id もパス深さ制限で扱えない (推測)。
- 非 API パス (`/api/` 以外) は `ServerLogic` の `customRequestHandler` (既定 404 テキスト) へ (`server-logic.ts:80-101`)。api-explorer は `/explorer` をここで受ける。
- クエリ文字列: `EncodedHttpRequest.qsParams` は文字列値のみ。アダプタは HTTP フレームワークが解析したクエリを `UncheckedHttpRequest`（`qsParams: unknown`）として `ServerLogic#handleRequest` に渡し、`toQueryStringParams`（http-rules）が検査する。`decodeRequest` も最初に同じ検査をする。文字列以外の値は 400 `BadRequest`。
- `express` ミドルウェアの既定 `pathRegex` は `^/api/.*$` (`createPhenylApiMiddleware`) / `^/api/.*$|^/explorer($|/.*$)` (`createPhenylMiddleware`)。ボディ上限は `6mb` (`express/src/index.ts:30,52`)。

### WebSocket (VersionDiff 配信) の取り決め

`interfaces/src/websocket.ts`:

- クライアント → サーバー: `{reqData: GeneralRequestData, tag}` または `{subscription: {method:"subscribe", payload:{entityName,id}, sessionId?}, tag}`。
- サーバー → クライアント: `{resData, tag}` / `{subscriptionResult:{entityName,id,result:boolean,ttl?}, tag}` / `{versionDiff}` (tag 無し、購読者へのプッシュ) / `{error, tag}` (`tag` は常に `null`: `websocket-server.ts:69,73,119` のシャドウイングバグ)。
- 要否: メッセージ形式は **must keep**、タイムアウト等の内部値は may change。

---

## 5. 互換性に関する重要な発見 (要約)

1. 公開名は `createRedux` (`createPhenylRedux` は非公開)。README・docs はどちらも説明しておらず、README の使用例は reducer をルートに置いており **そのままでは動作しない** (実行確認)。
2. dispatch の戻り値は二種混在: `assign/replace/reset` は同期で action、他の `phenyl/*` は Promise<assign action>。`logout` と `pull` だけ失敗時に reject され、他の通信系は `state.error` に入る (resolve される)。利用者が `await dispatch(...)` の resolve だけで成功判定していると、`push` 等の失敗を見逃す (state.error を見る必要がある)。
3. `VersionDiff` は op を持たず、`patch` は origin を更新しないで versionId だけ進める (テストで固定)。サーバー側の `updateMulti` 系だけ実行時に `operation` 余剰プロパティを付ける。型と実態が不一致。
4. サーバーの既定 push 検証は `versionId: null` / 古すぎる versionId を拒否する。`PushCommandResult.hasEntity: 1` (フル entity 返却) は custom validator 時のみ到達可能で、かつ `_PhenylMeta` が混入する (実行確認)。 **Phase 5 で `_PhenylMeta` の混入を修正 (D9)。**
5. `ActionCreator.setSession(session, user)` は user を state に登録しない (実行確認)。`ActionCreator.patch` は存在しない。
6. `HttpClientParams.sessionId` は型にあるが実装は無視する。
7. 永続データ形式 (`_PhenylMeta.versions` 100 件・`op` の JSON 文字列・`_PhenylMeta.locked`・`_PhenylSession` entity) とワイヤ形式 (§4) は、型定義よりも変更コストが高い。
8. `websocket-client` の `package.json` `types` は存在しないパス (`lib/esm/index.d.ts`) を指しているので、TypeScript 利用者は現状型を得られない可能性が高い (確認済み: ファイル不在。TS の解決結果は未実行のため 推測)。 **ADR-0018 で修正 (D15)**: `types` は `lib/index.d.ts`、`exports` の条件ごとの宣言を `@arethetypeswrong/cli` で検査する。
9. サーバーは単一 op の push で、マージ済み op (ロック解除の `$unset: {"_PhenylMeta.locked": ""}` を含む) をそのまま `_PhenylMeta.versions[].op` に保存する (`central-state/src/entity-client.ts:293-304`)。以後の `pull`/`push` の `hasEntity: 0` / `pulled: 1` 応答で、その op が `operations` としてクライアントへ返る (実行確認: `{"$set":{"name":"y"},"$unset":{"_PhenylMeta.locked":""}}`)。つまり内部メタデータ操作がワイヤに漏れる。クライアントは origin に適用するため `_PhenylMeta.locked` の `$unset` が走るが、origin に `_PhenylMeta` が無ければ実質無害 (確認済み: sp2 の `$unset` は存在しないパスに対して何もしない。`_PhenylMeta` を持つ origin (D9 の経路) でも `locked` は既に無いので変化しない)。新規クライアント/サーバー実装は、この op を受け取っても壊れないこと (または送らないこと) を取り決める必要がある。 **Phase 5 で修正 (D36)**: 新しい version には push された op だけを保存し、修正前に保存された version も読み出し時に `$unset` の `"_PhenylMeta.locked"` を除いて返す。
10. 複数 op の push では結果の `prevVersionId` が「push 前のバージョン」ではなく中間バージョンになる (実行確認)。`VersionDiff.prevVersionId` も同様のため、`phenyl/patch` の `prevVersionId` 一致判定が外れ得る。 **Phase 5 では変更せず、ゴールデンテストで固定した**: 現行の `@phenylene/sync-client` は push の `prevVersionId` を使わず、push の VersionDiff は operation を持たないため `patch` で適用されない。一方 v4.2.0 の `@phenyl/redux` は `prevVersionId` が一致すると versionId だけを進める (D4) ため、push 前の version に直すと旧クライアントで origin と versionId の乖離が複数 op の push でも起きるようになる。 **変更しないと決定 (Phase 5)**: (1) v4.2.0 クライアントの D4 が発動して状態がずれる、(2) push の VersionDiff は operation を持たないため、正しい `prevVersionId` を受け取っても新旧どちらのクライアントも差分を適用できない（versionId を進めるだけでは正しくならない）、(3) 1 push = 1 version にするかを含め Phase 6 の新プロトコル（operation ID）で扱う。
11. `getStatusCode` は `type` が `"insert"` / `"insertAndGet"` / `"insertAndGetMulti"` のときだけ 201 を返していた。実際の type は `insertOne`/`insertMulti` なので 200 (実行確認: `getStatusCode({type:"insertOne"})` → 200、`insertAndGet` → 201)。 **Phase 5 で 4 つの insert メソッドすべてを 201 に修正 (D35)**。ワイヤの破壊的変更なのでメジャーバージョンでリリースする (`migration.md`「Phase 5」)。
