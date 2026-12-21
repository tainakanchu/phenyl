# 目標アーキテクチャ

このドキュメントは刷新後の Phenyl の構造を定義する。**実装済み** と **構想（未実装）** を明確に区別する。
現行構造は `current-architecture.md`、同期規則の詳細は `synchronization.md` を参照。

| 記号 | 意味 |
|---|---|
| ✅ | 実装済み（このリポジトリにコードとテストがある） |
| 🚧 | 設計のみ（未実装） |

## 1. レイヤー構成

```mermaid
graph TD
  subgraph Shared
    sp2[sp2<br/>update operators]
    interfaces["@phenylene/interfaces<br/>TypeMap / wire types"]
  end
  subgraph Client side
    core["✅ @phenylene/sync-core<br/>pure transitions"]
    engine["✅ @phenylene/sync-client SyncEngine<br/>per-entity queue / side effects"]
    store["✅ Store interface<br/>createLocalStore"]
    client["✅ createClient / entity()"]
    react["✅ @phenylene/react hooks"]
    devtools["✅ @phenylene/devtools<br/>recorder / DevTools bridge"]
    redux["@phenylene/redux<br/>(adapter)"]
    transport["🚧 Transport<br/>HTTP / WS / in-memory"]
  end
  subgraph Server side
    restapi["@phenylene/rest-api"]
    central["@phenylene/central-state"]
    db["memory-db / mongodb"]
  end

  core --> sp2
  engine --> core
  engine --> store
  engine --> transport
  client --> engine
  react --> client
  devtools --> client
  redux --> engine
  transport --> interfaces
  restapi --> central --> db
  central --> sp2
```

依存方向の規則:

1. `sync-core` は `sp2` と `fast-deep-equal` 以外に依存しない（Redux / React / HTTP / `@phenylene/interfaces` 非依存）。
2. 副作用（通信・時刻・ID 生成・永続化）は `sync engine` 以上の層にのみ存在する。
3. Redux / React はアダプターであり、同期規則を持たない。

## 2. Core（✅ Phase 1 で一部実装）

1 Entity の同期状態に対する純粋関数群。

```ts
type EntitySyncState<E> = {
  origin: E                     // サーバーで確定した状態（versionId 時点）
  versionId: string | null | undefined
  commits: GeneralUpdateOperation[] // 未確定のローカル操作（順序付き）
  head: E | null                // update(origin, ...commits)。commits が空なら null（旧規約）
  commitIds?: string[]          // commits の Operation ID（同じ長さ・順序。ADR-0007）
}
```

既存の `LocalEntityInfo` と構造的に同一であり、Redux の LocalState をそのまま扱える。

| 関数 | 役割 |
|---|---|
| `follow` | サーバーから取得した Entity で状態を初期化 |
| `commit` | ローカル操作を積む（Operation ID は引数で受け取る） |
| `planPush` | push すべき operations（と ID）と送信時の `baseVersionId` を決める |
| `applyPushResult` | push 応答を反映（確定した commit だけを取り除く。ID があれば ID で照合） |
| `applyPullResult` | pull 応答を反映（未確定 commit を再適用） |
| `applyVersionDiff` | WebSocket 等の VersionDiff を反映 |

各関数は「送信時に何を送ったか」を引数に取り、応答到着時の状態と照合する（ADR-0002, ADR-0003）。

### プロンプト案の `transition(state, event)` について

単一の `transition(state, event)` に統合するのは Phase 2 の sync engine で行う。
Phase 1 では関数を分けておく方がテストと読解が容易であり、event union は engine 側で
これらの関数に振り分けるだけの薄い層になる想定。

## 3. Sync Engine（✅ Phase 2 で抽出。一部 🚧）

Core を使って副作用を実行する層。責務:

- **同一 Entity の通信の直列化**（push / pull / delete を entity ごとのキューで順に実行）。
  ローカル commit はキューと無関係に即時反映される。
- 送信スナップショット（`baseVersionId`, 送信 operations）の保持と応答時の照合。
- `needsPull` を受けた自動 pull。
- セッション世代（session epoch）の管理: logout / reset 時に世代を進め、旧世代の応答を破棄する。
- ✅ タイムアウトした push は「結果不明」として扱う（opt-in の `requestTimeoutMs`、ADR-0009）。commits は残すが、遅れた応答が来るか follow し直すまで再送しない。
  ✅ 結果不明の確定・冪等な再送は Phase 6（ADR-0012）: 重複排除するサーバーでは、同じ Operation ID で再送して確定する。
- ✅ 競合の分類と通知（Phase 6、ADR-0015）: engine は既に観測している結果（push / pull の応答・失敗、VersionDiff）を分類し、
  `samePath`（変更パスの重なり。自分の操作のエコーは除く）/ `rebased` / `deleted` / `unauthorized` / `invalid` / `unknown` の事象を
  対応する書き込みの直後に配る（`onSyncEvent`）。現在の競合は Entity ごとにメモリに持つ（`getConflicts` / `subscribeConflicts`。LocalState・action は増えない）。
  勝者は決めない（LWW にしない）: サーバーの受信順がそのまま結果。パスの計算・重なり・分類は sync-core の純関数（`changedPaths` / `overlappingPaths` / `classifyRebase`）。
- ✅ 開発用の観測（Phase 6、ADR-0016）: `onDevtoolsEvent` / `getDevtoolsSnapshot` で、キューで待った操作・request の送信と結果・タイムアウト・
  lineage の更新・結果不明のブロック・確定 ID・outcome・競合の事象を配る。観測だけで、request・書き込み・タイミングは変えない
  （listener が無ければ何も作らない。engine の流れに await を足さず、事象は engine が状態を読み取っていない時点で配る）。
  セッション ID・資格情報は含めず、本文と操作は `data` の下だけ。利用者向けの道具は `@phenylene/devtools`（§6）。

実装（Phase 2）: `@phenylene/redux` の `MiddlewareHandler` にあった同期ロジックを、挙動を変えずに
`@phenylene/sync-client` の `SyncEngine<TM, W>` へ移動した。Redux middleware はこれを呼ぶ薄いアダプターで、
同期ロジックは二重に持たない。

```ts
type SyncTransport<TM> = Pick<RestApiClient<TM>, "push" | "pull" | "login" | "logout" | "delete">
interface SyncWriter<W> {
  apply(ops: GeneralUpdateOperation[]): W // 同期的に状態を更新する（空配列でも呼ばれる。通知するかは Store の選択: ADR-0008）
  reset(): W
}
new SyncEngine<TM, W>({ transport, getState, writer })
```

- engine の各操作は action ではなく payload（と network request の tag）を受け取り、`writer` の戻り値
  `W` をそのまま返す（Redux では `phenyl/assign` / `phenyl/reset` action）。
- 送るものがない push は `push(payload, tag, notPushed)` の `notPushed()` の戻り値を返す
  （Redux アダプターは元の `phenyl/push` action を `next` に流す）。アプリケーション自身の
  reset は `reset(write)` で、lineage を破棄してから `write()` を呼ぶ。
- 状態の読み取りから書き込みまでの間に await を挟まない規則、per-entity キュー、lineage / epoch の規則は
  移動前と同一（`synchronization.md` §3, §7）。
- セッション境界は logout / reset のみ（setSession / login は境界ではない。`synchronization.md` 参照）。
- `LocalStateUpdater` / `LocalStateFinder` も `@phenylene/sync-client` に移り、`@phenylene/redux` は同じ API で再 export する。

## 4. Store（✅ Phase 2。Redux store を状態保持先とする client は ✅ Phase 3）

```ts
interface Store<S> {
  getState(): S
  subscribe(listener: () => void): () => void
}

// ✅ engine が書き込む単体 Store（@phenylene/sync-client の createLocalStore）
interface LocalStore<TM> extends Store<LocalStateOf<TM>> {
  apply(ops: GeneralUpdateOperation[]): LocalStateOf<TM> // sp2 update、同期
  reset(): LocalStateOf<TM>
}
```

- 書き込み口は `setState(updater)` ではなく sp2 operation の `apply(ops)` とした（ADR-0008）。engine の書き込みは
  Redux（`phenyl/assign` → reducer の `update`）と単体 Store で同じ operation・同じ `update` を通る。
  `createInitialState` も `@phenylene/sync-client` に置き、`@phenylene/redux` は再 export する。
- ✅ `useSyncExternalStore` 互換: `getState` は同一状態に対して同一参照を返す。
- ✅ 書き込みは同期的で、listener は状態設定後に呼ばれる。変化のない書き込み（operation なし・結果が deep equal）は
  同一参照のまま通知しない。書き込まれなかった部分は参照を保つ（structural sharing。sp2 の結果に対し deep equal な部分は前の参照を再利用する）。
- ✅ listener からの再入書き込みを許す。通知は再帰せず、通知中に変化があれば全 listener をもう一巡する（通知の取りこぼしなし、ループが終わる限りスタックを消費しない）。
  毎回変化を書き込む listener は通知を終わらせない（無限ループ。Redux で毎回 dispatch する subscriber と同じ）。
- ✅ listener の例外は書き込み側に伝えない: 例外を投げた listener があっても残りの listener と後続の巡回は続き（全 listener が最終状態を見る）、
  `apply` / `reset` は正常に戻る。例外は通知が終わってから投げられた順に `onListenerError`（`createLocalStore(initial, { onListenerError })`）へ渡す。
  既定（`reportListenerError`）は `console.error`（どの実行環境でも致命的でない）。
  `globalThis.reportError` はブラウザでは致命的でない標準の報告手段だが、テスト環境（vitest 上の jsdom / happy-dom など）では
  テスト失敗として扱われることがあり、React Native などでの扱いも環境依存なので、opt-in の `reportListenerErrorToHost`
  （`reportError` が無ければ `console.error`）とする。
  以前の既定（`queueMicrotask` で非同期に再 throw）は Node では `uncaughtException` でプロセスが終了し、React Native の release build でも致命的なので、
  opt-in の `rethrowListenerError`（`queueMicrotask` が無い環境では `setTimeout`）として export する。
  `onListenerError` 自体が投げた例外も書き込み側に伝えず、元の listener の例外とともに `reportListenerError` で報告し、残りの例外の処理を続ける。
  engine は操作の途中で書き込むので、
  書き込みが適用済みの操作（`client.commit()` 等）が listener の例外で reject しないようにするため。Redux 経由では
  Redux 自身の契約どおり（subscriber の例外は `dispatch` に伝わる）で、変えていない。engine は書き込みの例外を「適用後」（その書き込み自身の効果、
  すなわち network request の tag の増減が状態に残っている）と「適用前」に区別し、適用後の例外では操作を続け、`state.error` に記録せず、操作の終了後にその例外で reject する（synchronization.md §7）。
- ✅ `reset()` は `createInitialState()`（空の LocalState）に戻す。`createLocalStore(initial)` の `initial` ではない。
- ✅ Entity 単位の購読は `subscribe` + 参照比較（`client.entity(name, id).subscribe` は info の参照が変わったときだけ呼ぶ）。専用の購読木は必要になるまで作らない。
  `client.entity(name, id)` は同じ Entity に同じ handle を返す（`subscribe` 等が参照として安定）。
- ✅ Redux 互換期間は Redux store を唯一の状態保持先とする client（`createReduxPhenylClient`、§7、ADR-0011）を使う。
  `getState` は phenyl の slice（`reduxStore.getState()[storeKey]`）、`subscribe` は slice の参照が変わったときだけ通知する。
  新 Hooks と既存 `connect` / `useSelector` が同じ状態を見る。

- ✅ 永続化（ADR-0014）: 永続化するのは `entities`（`head` を除く）・`unreachedCommits`・選んだ場合の `session` だけ。
  `toPersistedState(state, { session })` が版つきのスナップショット（`{ format: 1, state }`）を作り、`restoreLocalState(snapshot)` が検証して
  `LocalState` に戻す（純粋・例外を投げない。`network` は初期値、`error` なし、`head` は再計算、壊れた部分は捨てて report に記録）。
  `createPersistence({ adapter, store, session, throttleMs })` は Store を購読し、durable な部分が変わったときだけ、throttle して一度に一つずつ保存する
  （書き込みを止めない、last write wins、`flush()`）。adapter（`load` / `save` / `clear?`）はアプリが用意する（例は client の README）。

## 5. Client / Transport（✅ client API・Transport）

```ts
const client = createClient<TypeMap>({ transport: phenylHttpClient, store: createLocalStore<TypeMap>() })
const user = client.entity('user', userId)
await user.pull()
user.commit({ $set: { name: 'Alice' } })
await user.push()
```

- ✅ `createClient` は Redux アダプターと同じ `SyncEngine` を `createLocalStore` に書き込ませるだけで、同期ロジックを持たない。
  メソッドは engine の操作（Redux の action と同じ集合）を payload で受け取り、tag は内部で生成する。戻り値は操作完了で resolve する `Promise<void>`（`W` は外に出さない）。
- ✅ 同期の信頼性シナリオ（`modules/redux/test/spec/sync-reliability*.test.ts`、118 件）のうち 116 件を Redux 経由と
  `createClient` + `createLocalStore` 経由の両方で流し、最終 LocalState・サーバー状態・送信リクエスト列が一致することを検証している
  （`modules/redux/test/sync-helper.ts` の `it`。両経路を毎回最後まで流し、失敗した経路をすべて報告する。
  id / versionId / tag は既知の位置から集めた値だけを出現順のプレースホルダーに正規化）。
  操作の戻り値の検証は `expectAssignResult` / `expectResolvedResult` で経路ごとに分ける
  （Redux は `phenyl/assign` 等の action、`createClient` は `undefined` で resolve）。
  残り 2 件は Redux 経由のみ（`itReduxOnly`）: `phenyl/replace` を使うもの（client に相当する操作がない）と、
  キュー待ちの空 push が dispatch した action そのもの（`next(action)`）で resolve することを確かめるもの。
  サーバーと制御可能な transport は `modules/client/test/sync-env.ts` にあり、両パッケージのテストが使う。
- ✅ Transport は既存 `RestApiClient<TM>` の部分集合 `SyncTransport<TM>`（push / pull / login / logout / delete）。既存 REST API サーバーとの互換性を最優先する。
  - `PhenylHttpClient`（`@phenylene/http-client`）はそのまま `SyncTransport` を満たす（`modules/redux/test/integration/transport-equivalence.test.ts` の型テスト）。
  - ✅ `createInMemoryTransport(restApi, { latencyMs })`（`@phenylene/sync-client/in-memory`。テスト・オフラインデモ用）: 同じプロセスの `PhenylRestApi` に、HTTP と同じ符号化
    （`@phenylene/http-rules` の `encodeRequest` → JSON 往復 → `ServerLogic` → `decodeResponse`）で届ける。JSON にならない値・サーバーエラーは HTTP と同じ形になる。
    同じシナリオを `PhenylHttpClient` + 実 HTTP サーバーと流し、結果・エラー・サーバー状態が一致することを検証している（同テスト）。
  - ✅ opt-in のリクエストタイムアウト `requestTimeoutMs`（engine / `createClient` / `createRedux`）。応答の返らない request による head-of-line blocking を解消する。
    push のタイムアウトは「送信失敗」ではなく「結果不明」: commits を残し、`unreachedCommits` に入れず、遅れた応答を処理するまで（または follow し直すまで）
    その Entity を push しない。遅れた応答は時間内の応答と同じ処理にかける。pull のタイムアウトは単に失敗（ADR-0009）。
- ✅ 再起動・オフラインからの復帰（ADR-0014）: `client.resume()` が commits のある Entity をすべて通常の push で送る（送信中に終わった commit も含む。
  信頼できる ID があれば ID 付き。重複排除するサーバーでは 1 回だけ適用、旧サーバーでは H7 が残る）。`resumeOnOnline` で `online()` から呼ぶ。
  `createPersistedClient` は load → restore → client → 保存開始をまとめる（読めないスナップショットは上書きせずに reject）。
- WebSocket は VersionDiff の受信経路として扱う。現行の VersionDiff は push / id update の場合 `operation` を含まないため、
  受信時は「pull のきっかけ」として扱うのが基本（`synchronization.md` 参照）。
  ✅ `subscribeVersionDiffs(source, client | engine, { pullOnNeedsPull, onError })`: `VersionDiffSubscriber`（`PhenylWebSocketClient` 等）の diff を `patch` に流し、
  opt-in で、適用できず versionId が遅れたままの Entity を pull する（Entity ごとに合流）。
- ✅ 競合の通知と解決の補助（ADR-0015）: `onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict`、`keepLocal` / `discardLocal` / `retryPush`
  （既存の操作の組み合わせ。Redux-backed client も同じ API で、middleware の engine の事象を読む）。

## 6. React Integration（✅ Phase 4 `@phenylene/react`。Redux-backed client 経由の利用も ✅ Phase 3）

```tsx
const { PhenylProvider, useEntity, useQuery } = createPhenylHooks<TypeMap, PhenylClient<TypeMap>>()
const user = useEntity('user', userId)          // 購読のみ
useQuery(c => fetchAndFollow(c, userId), [userId]) // 取得は明示的
if (!user.data) return <Loading />
<TextInput value={user.data.name} onChangeText={name => user.commit({ $set: { name } })} onBlur={() => user.push()} />
```

- ✅ 購読（通信しない）: `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`。すべて `useSyncExternalStore`。
  `useEntity` は `client.entity(name, id)` の handle（同じ Entity に同じ handle）の `subscribe` / `info` を使い、その Entity の info の参照が変わったときだけ再 render する。
  selector 系は snapshot を状態の参照ごとにキャッシュし、結果が `isEqual` なら前回の参照を返す（`useEntities` は構造共有した配列）。
- ✅ 通信（明示的）: `useQuery(fn, deps)`（effect 内で実行、古い実行の結果は捨てる。結果は現在の `deps` を key に導出し、前の `deps` の結果は見せない）/
  `useCommand(fn)`（`[run, state]`、`run` は reject しない）。client の push / delete / login は失敗で reject せず `state.error` に記録するので、
  `useCommand` で包んでも失敗は `success` になる。呼び出しごとの成否は `usePush` / `useDelete`（client の `pushWithOutcome` / `deleteWithOutcome` の結果: ADR-0010）。結果不明の Entity は `useResolveUnknown` で明示的に解く（ADR-0009）。
  競合は `useConflicts(entityName?, id?)` で購読する（ADR-0015）。
  `SyncTransport` に find / customQuery が無く client も transport を公開しないので、`fn` は client を受け取る利用者の関数とする。
- ✅ Hooks が依存するのは `PhenylReactClient<TM>`（`getState` / `subscribe` / `entity`）だけ（ADR-0010）。`PhenylClient` はこれを満たし、
  Redux store を状態保持先とする `ReduxPhenylClient`（§7、ADR-0011）もこれを満たし、`PhenylClient` と同じ公開 API（`*WithOutcome` / `resolveUnknown`）を持つ。
  Hooks のテストは両方の client で実行する（`modules/react/vitest.redux.config.mts`）。
- ✅ `createPhenylHooks<TM, C>()` で Entity 名の検査と Entity 型の推論（型テストあり）。
- ✅ React Native 互換: `src` は DOM API / `react-dom` を使わない（DOM 型なしの build、oxlint、テストで検査）。実機での確認は 🚧。
- ✅ React 18 / 19 の両方でテストを実行する（`modules/react-react18`）。
- ✅ DevTools（`@phenylene/devtools`、ADR-0016）: `createSyncRecorder`（engine の事象の timeline と Entity ごとの同期状態、整形済みの書き出し）、
  `connectReduxDevtools`（`createClient` のアプリを Redux DevTools 拡張で見る。読み取り専用）、`usePhenylDevtools`（`@phenylene/devtools/react`、RN 可）、
  Web 用の `PhenylDevtoolsPanel`（`@phenylene/devtools/web`）。React は任意の peer で、主 entry は React を読まない。
- 購読と取得を分けることで、オフライン時・Redux 併用時の挙動を単純に保つ。

## 7. Redux 互換（Phase 1 で着手、Phase 3 で完了）

- 公開 API 名は `createRedux`（内部実装 `createPhenylRedux` の別名 export。`modules/redux/src/index.ts`、`compatibility.md` 参照）。
- Phase 1: middleware が計算に `sync-core` を使うよう置き換え（✅）。action の形式・dispatch の戻り値・LocalState 形式は維持。
- Phase 3: middleware を sync engine の上の薄いアダプターにする（✅ Phase 2 で `SyncEngine` を抽出し、middleware は action の振り分けのみになった）。
- ✅ Phase 3: Redux store を状態保持先とする client（ADR-0011）。

```tsx
const phenylRedux = createRedux<TypeMap>({ client: httpClient })
const store = createStore(combineReducers({ phenyl: phenylRedux.reducer, ...others }), applyMiddleware(phenylRedux.middleware))
const client = phenylRedux.connect(store) // = createReduxPhenylClient<TypeMap>(store, { storeKey: "phenyl" })
<Provider store={store}><PhenylProvider client={client}>...</PhenylProvider></Provider>
```

  - 同期ロジックは middleware が store ごとに持つ engine だけ。client の操作（`entity(...).commit` / `push` / `pushWithOutcome` / ...）は
    `ActionCreator` の従来の action を `store.dispatch` する。phenyl middleware より前の middleware（logger 等）は `phenyl/commit` / `phenyl/push` を、
    後ろの middleware・reducer（と `applyMiddleware` の内側に置いた DevTools）は engine の書き込み `phenyl/assign` を見る。どちらも直接 dispatch した場合と同じ action 列（テストで比較）。
  - client は生成時に内部 action `phenyl/@@connect` を dispatch し、同じ storeKey の phenyl middleware がそれを `next` に渡さずに
    その store の engine の outcome 追跡（`trackOutcome` / `takeOutcome`）を返す。`*WithOutcome` は action の tag を追跡してから dispatch し、完了後に outcome を読む。
  - `getState` / `subscribe` は §4。Entity の handle は `PhenylClient` と同じ `createEntityHandles`（`@phenylene/sync-client`）。
  - 既存の action 形式・dispatch の戻り値・LocalState・reducer は変わらない（追加のみ）。

## 8. Server（🟡 Phase 5）

既存概念（EntityDefinition, UserDefinition, CustomQuery, CustomCommand, FunctionalGroup, Authorization, VersionDiff）を維持する。
認可・検証はサーバーの責務のまま。Phase 6 のプロトコル拡張（operation ID）はサーバー側の重複排除を伴う（✅ ADR-0012: `PushCommand.operationIds`、`_PhenylMeta.versions[].opId`）。

- **wire プロトコルはゴールデンテストで固定する**（`modules/express/test/wire-protocol.golden.test.ts`、期待値は `wire-protocol/expected.ts`）。
  3 つのフロント（express の 2 つの middleware、`@phenylene/http-server`）は同じ `PhenylRestApi` の応答を同じステータス・本文で返す
  （ヘッダは異なる: express は content-type に `charset=utf-8` を付ける）。期待値の変更は wire の変更であり、`migration.md` に行を足す。
- 層: フロント（HTTP ↔ `EncodedHttpRequest`）→ `http-rules`（decode / encode、`getStatusCode`）→ `PhenylRestApi`（session → executor の
  authorize → normalize → validate → `DefinitionExecutor#run`。失敗には `detail.writeResult` を付ける、ADR-0009）→ `PhenylEntityClient`
  （`_PhenylMeta` の付与・除去、push のロックと rollback）→ `DbClient`（memory-db / mongodb）。デコード失敗は `PhenylRestApi` に届かず、
  `writeResult` の無いエラーになる。
- `_PhenylMeta` はサーバー内部の情報で、応答には出さない（D9 で `hasEntity: 1` を修正）。version の `op` は push された operation そのもの
  （ロック解除などのサーバー内部の操作は含めない。D36。修正前に保存された version は読み出し時に除く）。保存形式（直近 100 件・JSON 文字列）は変えない。
- 複数 operation の push は operation ごとに version を作る（1 version にまとめると保存データの意味が変わるため、Phase 6 で operation ID と合わせて検討）。

## 9. プロンプト（初期設計案）へのレビュー

| 論点 | 指摘 | 対応 |
|---|---|---|
| `createRedux` の戻り値 | 依頼書の例の `{ actions, reducer, middleware }` と一致する。ただし README の例は reducer を store のルートに置いており、middleware が `getState()[storeKey]` を読むため動かない | `combineReducers({ phenyl: reducer })` を前提に互換性を定義する |
| WebSocket VersionDiff | push / id update の VersionDiff は `operation` を持たない | VersionDiff は pull のトリガーとして扱う |
| Last Write Wins 回避 | 現行サーバーは versionId による競合検出をせず、受け取った操作を常に最新 Entity に適用する（サーバー側 rebase）。クライアントだけで「同一プロパティ競合」を強制的に扱うことはできない | クライアントでは rebase 時の衝突 **検出と通知** まで。拒否を伴う競合解決はプロトコル拡張（Phase 6）として扱う |
| 二重適用防止 | 「応答消失後の再送」は現行プロトコルでは判定不能 | 制約を明示（ADR-0004）、結果不明状態を API に出す |
| Operation ID を Phase 6 に置く順序 | Core の内部表現に影響するため、クライアント内部の ID（wire に出さない）は Phase 2 で導入すべき | ロードマップを修正 |
| `transition(state, event)` 一本化 | Phase 1 から event union にすると Redux 互換の検証が難しくなる | 関数単位で抽出し、engine 側で統合 |
| Store の Entity 単位購読 | 最初から専用の購読機構を作るのは過剰 | selector + 参照比較で開始し、計測してから最適化 |
| ツールチェーン刷新 | 同時に行うと差分検証が困難 | 分離（ADR-0005） |
| WebSocket と HTTP の競合 | 現行 VersionDiff の多くは `operation` を持たないため「適用」できない | VersionDiff は pull トリガーとして扱う |
