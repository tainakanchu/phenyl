# ADR-0016: 同期の DevTools（観測イベントと `@phenyl/devtools`）

- Status: Implemented（Phase 6）
- Date: 2026-12-19
- Related: ADR-0009（結果不明の push / delete）、ADR-0011（Redux-backed client）、ADR-0012（Operation ID による重複排除）、
  ADR-0014（永続化）、ADR-0015（競合の分類と通知）

## Context

同期の挙動（どの操作が Entity のキューで待ったか、どの request がいつ送られ何を返したか、タイムアウト、結果不明のブロック、
lineage の更新による応答の破棄、重複排除）は engine の内部にあり、アプリの開発者から見えるのは LocalState と `state.error`、
`*WithOutcome`、`onSyncEvent` だけだった。Redux を使うアプリは Redux DevTools で `phenyl/*` action を見られるが、
action は request の単位ではない（一つの `phenyl/push` が push・追いつきの pull・書き込みを含む）。`createClient` のアプリには
Redux store が無いので、何も見えない。

要件:

- `createClient` と Redux-backed client（`createReduxPhenylClient`）の両方で、request 単位の事象を観測できる。
- 観測は挙動を変えない（request・書き込み・action・タイミングが同じ）。使わないときの費用はほぼ無い。
- セッション ID・資格情報・Entity の本文を既定で記録しない。
- React Native でも使える（DOM 非依存）。UI 依存を増やさない。

## Decision

### engine の観測チャネル（`onDevtoolsEvent`、追加のみ）

`SyncEngine` に `DevtoolsHub` を持たせ、`PhenylClient.onDevtoolsEvent(listener)` / `getDevtoolsSnapshot()` で公開する。
Redux-backed client は middleware の engine のものを読む（connection の任意のメンバー。古い `@phenyl/redux` の middleware では
何も来ず、snapshot は空）。事象（`DevtoolsEvent`）:

| `type` | 内容 | 発生箇所 |
|---|---|---|
| `operation`（`start` / `run` / `end`） | Entity のキューに入る通信操作（push・commitAndPush・pushAndCommit・repush の各エントリ・pull・delete・resolveUnknown）。`start` の `queued` は先行する操作を待つか、`end` の `failed` は promise が reject したか | キューへの投入、タスクの開始、キューの `finally` |
| `request`（`sent` / `settled` / `timeout`） | transport の呼び出し（push / pull / delete / login / logout）。`sent`: `baseVersionId`、push の操作数・Operation ID・ID を wire に載せたか。`settled`: 成否、整形したエラー（`writeResult` の印を含む）、結果の形（`hasEntity`・操作数・`versionId`・`appliedOperationIds` / `duplicateOperationIds`）。`timeout`: `requestTimeoutMs` | transport の呼び出しと、その promise の settle |
| `lineage` | Entity（`entityName` なしは全体: logout / reset）の lineage の更新 | `Lineages` |
| `unknownBlock`（`set` / `cleared`） | 結果不明の push / delete の登録と解除（`resolvedByResend`: 再送で確定） | `UnknownPushes` |
| `registry` | サーバーが適用したと分かった Operation ID の記録（ADR-0007） | `recordConfirmed` |
| `outcome` | 操作の outcome（追跡していない tag も含む） | `report` |
| `sync` | ADR-0015 の事象（同じ順序の流れに入れる） | `SyncEventHub` |

`getDevtoolsSnapshot()` は engine のメモリ上の記録（結果不明のブロック、送信中の push、重複排除の証明）の読み取り専用の写し。
ブロックは LocalState に無いので、事象の履歴（リングバッファから落ちうる、後から付けた recorder は過去を知らない）ではなく
この写しから Entity ごとの状態を作る。

永続化（ADR-0014）は engine の外にあるので、`createPersistence` の戻り値に任意の `onDevtoolsEvent`（`save` / `clear` の
`start` / `done` / `failed`）を加える。復元は client より前に起きるので、recorder に `RestoreReport` を渡す（`recordRestore`）。

### 挙動を変えない（タイミング）

- listener が無いとき、engine は事象を組み立てず、時刻も読まない（`active` を見てから作る）。transport の呼び出しは
  そのまま、キューは `entityQueue.run` そのまま。
- engine は時刻を扱わない（所要時間は recorder が自分の時計で `sent` と `settled` の差から求める）。
- engine の流れに await・`.then`・書き込みを足さない。request の `settled` は transport の promise に**別の枝**として付けた
  反応で観測し、engine が await する promise は transport のものそのまま。操作の `end` はキューの既存の `finally` から呼ぶ。
  別の枝は `Promise.prototype.then` で付け、中ですべての例外を捕まえ、枝の終わりも `.catch` するので、未処理の reject を
  作らない。transport が**ネイティブの promise でない thenable** や **`Promise` のサブクラス**を返したときは枝を付けない
  （`then` を呼ぶと遅延評価の thenable は request をもう一度始めうる。サブクラスでは `Promise.prototype.then` が派生 promise を
  サブクラスのコンストラクタ（species）で作るので、遅延評価のサブクラスは request をもう一度始めるか、executor を呼ばない
  コンストラクタなら例外を投げる。`then` を上書きしたサブクラス自身は settle しないこともある）: その request には `settled` が
  無い（`sent` とタイムアウトだけ）。枝を付けるのは `Promise` そのもののインスタンス（プロトタイプが `Promise.prototype`）だけ。
- 計測（事象の組み立て・エラーの要約・結果の要約）は例外を engine に出さない: 要約は全域関数（null プロトタイプの
  エラー、例外を投げる getter でも投げない）で、計測の各箇所は捕まえて `onSyncListenerError` に報告する。
  listener の有無で操作の結果・`state.error`・promise が settle するまでの tick 数が変わらないことをテストで確かめる。
- 事象はキューに積み、engine が読み取った状態を持っていない時点で配る: 書き込みの直後（ADR-0015 と同じ `writer` の `finally`）、
  操作の終わり、request の settle、それ以外は事象自身のマイクロタスク。listener が engine の読み取りと書き込みの間で
  動くこと（そこで別の操作を始めること）は無い。永続化の事象も同様にマイクロタスクで配る（保存の途中で listener が
  `flush()` を呼んでも adapter が並行に呼ばれない）。
- listener の例外は `onSyncListenerError`（既定は `console.error`）に報告し、操作は続く。

証明はテストで行う: `@phenyl/redux` の同期シナリオ（sync-reliability、両 front-end の比較）とランダム差分テスト
（fast-check）を、すべての client front-end に recorder を付けて（もう一つは例外を投げる listener・recorder の購読者・
Redux DevTools 拡張も付けて）実行し、**計測していない Redux 経路**と最終 LocalState・サーバー状態・request 列
（差分テストでは各ステップの状態）が一致することを確かめる（`modules/devtools/test/harness-*.test.ts`、
`differential-with-recorder.test.ts`）。これらは `requestTimeoutMs` を使わないので、タイムアウトした push / pull / delete と
遅れた応答は、recorder の有無で各ステップの結果を比べる別のテストで確かめる（`timeouts-with-recorder.test.ts`）。
キューの操作に余分なマイクロタスクを 1 つ入れる変更は、同期シナリオの比較で検出された（確認済み。ランダム差分テストは
この変更では失敗しなかった）。

### プライバシー

- engine の事象は、セッション ID、login の command（資格情報）、login / logout の結果を**含めない**。エラーは
  `SyncErrorSummary`（`type` / `at` / `message` / `writeResult`。stack と `detail` は含めない）。
- エラーの `message` の文（サーバーやアプリのデータを引用しうる）は、recorder では `includeData` のときだけ残す。既定では
  `type` / `at` / `writeResult` / `actionTag` と、ライブラリ自身のエラーの分類 `kind`（`pushResultUnknown` /
  `deleteResultUnknown` / `pushResultWriteUnknown` / `followUpPull` / `requestTimeout` / `validationFailed`。メッセージの
  既知の接頭辞で判定）だけ（`RecordedErrorSummary`。request・outcome・persistence・sync の事象と `getState().error`・
  `export()` のすべて）。生の listener（`onDevtoolsEvent`）には engine の `SyncErrorSummary` がそのまま渡る。
- Entity の本文と操作は `data` の下にだけ置く（参照のまま。生の listener は自分で扱う）。
- `createSyncRecorder` は既定で `data` を捨て、`includeData: true` のときだけ JSON でコピーして残す。LocalState も整形する
  （`SanitizedLocalState`: versionId・commit 数・Operation ID・unreachedCommits の件数・通信中の request 数・オンラインか・
  `state.error` の `type` / `at` / `actionTag` / `kind`（`message` は `includeData` のときだけ）・セッションの有無。本文（origin / head / commits）は
  `includeData` のときだけ）。`getState()` は LocalState ごとに一度だけ計算する（同じ LocalState なら同じオブジェクト）。
  セッション ID は `includeData` でも残さない。復元の `issues[].dropped`（本文やセッションを含みうる）は記録せず、
  `problem`（データについてのエラーメッセージを含みうる）は `includeData` のときだけ記録する（既定は `path` だけ）。
- recorder の購読者と Redux DevTools 拡張の例外は報告（`reportListenerError`）するだけで client に投げない（Redux store は
  購読者の例外を `dispatch` から投げ、engine の書き込みの失敗になるため）。
- Redux DevTools への送信・Web パネル・`export()` はすべて recorder の整形済みの値を使う。

### `@phenyl/devtools`

devDependency として入れる想定の新パッケージ。アプリが呼ばない限り何も動かない（`sideEffects: false`、import しただけでは
何も購読しない）。依存は `@phenyl/client`（型と、実行時の import: `reportListenerError`、エラーの述語
`isPushResultUnknownError` など）で、React は任意の peer。

| entry | 内容 | 環境 |
|---|---|---|
| `@phenyl/devtools` | `createSyncRecorder(client, { limit, includeData, persistence, restoreReport, now })`: リングバッファの timeline（`getEvents`、変わるまで同じ凍結配列）、Entity ごとの同期状態（`getEntities`: versionId・commits 数・unreachedCommits・送信中・結果不明のブロック・競合）、`subscribe` / `clear` / `export()`（`format: 1`）/ `dispose`。`connectReduxDevtools(client, { name })` | React を読まない。DOM 非依存（RN・Node 可） |
| `@phenyl/devtools/react` | `usePhenylDevtools(recorder)`: timeline と Entity の状態（`useSyncExternalStore`）。アプリ内のデバッグ画面用 | DOM 非依存（RN 可） |
| `@phenyl/devtools/web` | `<PhenylDevtoolsPanel recorder />`: Entity の状態の表と最近の事象。スタイル依存なし | react-dom のみ |

`export()` の形式（`format: 1`）: `{ format, exportedAt, limit, includeData, droppedCount, events, entities, state, snapshot }`。
`events` の各要素は事象に `seq`（記録順、`clear` で戻らない）・`time`・`durationMs`（request の `settled` / `timeout`、操作の
`end`）・`waitedMs`（操作の `run`: キューで待った時間）を加えたもの。形式を変えるときは `format` を上げる。

### Redux DevTools

- `createClient` のアプリ: `connectReduxDevtools(client, { name })` が Redux DevTools 拡張（グローバルの
  `__REDUX_DEVTOOLS_EXTENSION__`、または `extension` オプション）に接続し、recorder の各事象を
  `phenyl/devtools/<type>[/<method>][/<phase>]` action として、LocalState の変化を `phenyl/devtools/state` として、
  整形した LocalState とともに送る。拡張が無ければ何もしない（`connected: false`。RN・Node・本番で安全）。
  拡張の `connect` は recorder を作る前に呼び、例外を投げた（報告する）・connection を返さなかったときも `connected: false` で、
  何も作らず購読もしない。
  グローバルの参照は typeof で守った一箇所だけ。
- **読み取り専用**: time travel（jump / skip / reorder）・import・dispatch・persist は無効にし、拡張からのメッセージは
  購読しない（無視する）。engine の状態（キュー・lineage・ブロック）は巻き戻せないため。
- Redux のアプリ: store の DevTools には既に `phenyl/*` action が見える。request 単位の事象を加えたいときは、
  `createReduxPhenylClient(store)` に対して `connectReduxDevtools` を呼ぶ（別のインスタンスとして表示される）か、
  `onDevtoolsEvent` の中でアプリの action を dispatch する（phenyl は事象のための action を dispatch しない: ADR-0015 と同じ）。

## Consequences

- 追加のみ: ワイヤプロトコル・LocalState・Redux の action・`state.error`・outcome は変わらない。`Persistence.onDevtoolsEvent` は
  インターフェースでは任意のメンバー（独自の `Persistence` 実装はそのまま型が合う）。
- 事象はプロセス内のメモリだけ。`export()` は利用者が明示的に取り出す。
- `request` の `settled` は engine が応答を処理する前に配られることがある（応答の到着の記録）。処理の結果は後に続く
  `outcome` / `registry` / `unknownBlock` / `sync` と LocalState で分かる。
- タイムアウトした request の遅れた応答も `settled` として記録される（`timeout` の後）。
- ネイティブの promise でない thenable や `Promise` のサブクラス（遅延評価のものを含む）を返す transport の request には
  `settled` が記録されない。
- 生の listener（`onDevtoolsEvent`）には `data` が参照で渡る。保持する場合はコピーする（recorder はコピーする）。
- 内部の追いつき・検証の pull も `request` として現れる（`operation` は公開された操作の単位）。
