# ロードマップ

状態: ✅ 完了 / 🟡 着手中 / ⬜ 未着手

初期案（プロジェクト依頼書 §10）からの変更点は「変更理由」に記す。

## Phase 0 — 現状分析 ✅

- ✅ モジュールの責務・依存関係の把握（`current-architecture.md`）
- ✅ 既存テストの実行（mongodb は `mongod` 不在のため未実行。api-explorer-client は Node 22 でビルド不可）
- ✅ 公開 API の棚卸し（`compatibility.md`）
- ✅ 同期アルゴリズムの分析と不具合の再現テスト（`synchronization.md`, `modules/redux/test/spec/sync-reliability*.test.ts`）

## Phase 1 — Core 抽出 🟡

- ✅ `@phenylene/sync-core` パッケージ（純粋関数。依存は `sp2` と `fast-deep-equal` のみ）
- ✅ ユニットテスト・Property-based テスト・型テスト
- ✅ Redux middleware の計算を `sync-core` に置き換え（action / LocalState 形式は維持）
- ✅ 旧実装との差分テスト（differential test）
- ✅ 同一 Entity の通信直列化（middleware 内の KeyedQueue）
- ✅ 遅延応答の破棄: middleware 内の Entity ごとの generation（follow / followAll / setSession・login / unfollow / delete 成功 / logout / reset で更新）。世代が変わった後の push / pull の応答・失敗、delete の失敗は何も確定・記録しない（`phenyl/replace` は対象外）
- ✅ stale push の後続 pull を先に行い、commit 除去と pull 結果を 1 回の assign で反映（中間状態の巻き戻り表示なし）
- ✅ repush: Entity 不在のエントリは破棄、送るものが無いエントリは送信せず除去。unfollow / delete 成功で該当エントリを除去

## Phase 1.5 — ツールチェーン刷新（独立 PR 群）🟡

変更理由: 同期アルゴリズムの変更と分離するため（ADR-0005）。Phase 1 の回帰テストが揃った後に行う。
バージョンと順序は ADR-0006 で確定（Node 26 / TS 7 / pnpm / Vitest / oxlint）。各ステップでテスト名・結果の集合をベースラインと比較済み。

1. ✅ テストサーバーのポート固定（8080）解消（`listen(0)`。redux の `--runInBand` 不要に）
2. ✅ pnpm workspace（pnpm 12、`workspace:^`、`pnpm import` で解決バージョン維持、api-explorer-client は除外・凍結）
3. ✅ Vitest 5.1（`isolatedModules` 有効化、`"vitest"` から明示 import）
4. ✅ Node 26（開発）/ 公開パッケージは `engines.node >=20`
5. ✅ TypeScript 6.0（target ES2022、node16、CJS 出力維持、型のみの修正）→ ✅ TypeScript 7.0
6. ✅ ESLint → oxlint（`lint` は検査のみ、`lint:fix` を追加）。✅ Prettier 3（一括整形は設定変更と別のコミット。`.git-blame-ignore-revs` に登録）
7. ✅ CI（GitHub Actions）: pnpm + `.node-version`、lint / type-check / test（Node 26 + 22）、mongodb は Nix flake の dev shell（mongodb-ce 8.3.17、Nix store キャッシュ）。Actions 上で全ジョブ成功を確認（キャッシュなし / ありの 2 回）
8. ✅ Changesets（lerna-lite を置き換え。全パッケージを一つの `fixed` グループで公開、公開は手動。ADR-0017、`docs/release.md`）
9. ✅ ESM + CJS デュアル出力（`tsc` 2 回、`lib/` = CommonJS・`lib/esm/` = ES modules、状態を持つ client / react / redux は ESM から CommonJS を再 export。ADR-0018）
10. ⬜ api-explorer-client の扱い（Vite 移行するか、凍結のままか）

## Phase 2 — Client 刷新 ✅

変更理由: Phase 1 の結果、sync engine に当たる機能（通信直列化、系譜、stale 応答、N1/N2 の追従 pull）は Redux middleware 内に完成していた。
新しいエンジンを別に書くと「Redux と新 API で同期ロジックを重複させない」要件に反するため、middleware から**抽出**する。
これにより当初 Phase 3 の中心だった「middleware を engine 上の薄い層へ」が前倒しで完了する。

- ✅ `@phenylene/sync-client` に `SyncEngine` を抽出（既存テスト無変更で全件 pass、テスト名・結果集合も一致）。Redux middleware は薄いアダプター
- ✅ Store インターフェース（`getState` / `subscribe`）と単体 Store `createLocalStore`（sp2 で LocalState を更新、同期的に通知、再入可能、変化なしなら同一参照）。書き込み口は `apply(ops)`（ADR-0008）
- ✅ `createClient` / `client.entity()`
- ✅ 同じシナリオを Redux 経由と `createClient` 経由で流し、結果一致を検証（重複実装が無いことの確認）。118 件中 116 件が両経路、2 件は Redux 固有（`phenyl/replace` と `next(action)` の同一性）（Phase 2 完了時点。現在は 169 件中 129 件が全経路、40 件が Redux 固有。Phase 3 で Redux-backed client を 3 経路目に追加）
- ✅ クライアント内部の Operation ID（`commitIds`、ADR-0007）。commit の同一性を ID で判定し、確定済み ID レジストリで N3・F1（push 応答の書き込みが着地しない場合）の再送を防ぎ、unreachedCommits を ID ベースにして H8/N4 を解消。レジストリはメモリのみ（アプリ再起動をまたぐ再送は H7 と同じく Phase 6）
- ✅ Transport: 既存 `RestApiClient` の部分集合 `SyncTransport`（`PhenylHttpClient` はそのまま満たす。型テスト）。`createInMemoryTransport`（テスト・オフラインデモ用。HTTP と同じ符号化と JSON 往復、`PhenylHttpClient` + 実 HTTP サーバーとの一致を検証）。opt-in の `requestTimeoutMs` で head-of-line blocking を解消し、タイムアウトした push は「結果不明」として再送しない（ADR-0009）。`subscribeVersionDiffs`（VersionDiff を `patch` に流し、opt-in で pull）

## Phase 3 — Redux 互換 ✅

- ✅ Redux store を状態保持先とする client `createReduxPhenylClient(store, { storeKey })` / `createRedux(...).connect(store)`（ADR-0011）。
  `PhenylClient` と同じ公開 API（`PhenylReactClient` を満たし、`*WithOutcome` / `resolveUnknown` も持つ）で、Hooks をそのまま使える
  - 同期ロジックは middleware の engine 一つ。操作は従来の action を `store.dispatch` する（phenyl middleware より前の middleware は `phenyl/commit` / `phenyl/push` を、後ろの middleware・reducer は `phenyl/assign` を見る。どちらの action 列も直接 dispatch と同じことをテスト）
  - engine へは probe action（`phenyl/@@connect`）で到達し、outcome は dispatch した action の tag で engine から読む
  - `getState` は phenyl の slice、`subscribe` は slice の参照が変わったときだけ通知（他の reducer の action で通知しない。slice の参照が保たれるので再 render もしない）
- ✅ `@phenylene/react` のテストを `createClient` と Redux-backed client の両方で実行（React 18 でも）。`usePush` の confirmed / failed / unknown、`useResolveUnknown`、in-memory サーバーとの通しの流れを含む
- ✅ 既存の action 形式・dispatch 戻り値・LocalState は変更なし（API は追加のみ）
- ✅ 互換性テストの拡充（action 形式・dispatch 戻り値・LocalState 構造・エラー格納。`compatibility-golden.test.ts`）
- ✅ 同期シナリオを 3 経路目（Redux-backed client 経由）でも実行し、Redux 経由の結果（最終 LocalState・サーバー状態・リクエスト列）と一致を検証。
  Redux 固有でないシナリオ 129 件すべてが全経路で一致（Redux 固有の `itReduxOnly` 40 件は Redux 経由のみ）。
  Redux-backed client は 2 通りで流す: action の tag をシナリオの tag に置き換える経路と、client 自身の tag のまま流し、tag の対応表で
  LocalState・リクエスト列を読み替えて比較する経路（request や `state.error.actionTag` が別の action の tag になる不具合を検出できる）。これにより `setSession` が `versionId` を落としていた不具合を発見・修正（`ActionCreator.setSession` に `versionId` を追加）
- ✅ 接続の頑健化: phenyl より前の middleware が `next` の戻り値を捨てる・async でも接続できる（`next` を遅らせる場合は原因を示して throw）、
  reducer 未配置は生成時に throw、connection は `Symbol.for` の brand で判定（`@phenylene/redux` の二重読み込みでも可）、Redux Toolkit の既定 middleware で警告なし。
  dispatch の戻り値の connection を登録簿より優先（probe を別の store に転送する middleware があっても自分の engine に繋がる）、
  戻り値がなく登録が食い違えば「ambiguous connection」で throw、`globalThis` に書けない環境では戻り値だけで接続
- ✅ 新旧 differential test の拡充（シナリオ・ランダム操作列。`redux/test/differential/random-operation-sequences.test.ts`）
  - fast-check で、実 in-memory サーバー上の 2 Entity に対する commit / push / commitAndPush / pushAndCommit / pull / repush / 再 follow（サーバーが持っていたスナップショット）/
    unfollow / patch（サーバーが作った VersionDiff）/ サーバー側の他者更新 / 応答の配送・保留（任意順）・NetworkFailed のランダム操作列を生成
  - (a) Redux・`createClient`・Redux-backed client（client 自身の tag）の 3 経路で、各ステップの LocalState・各操作の settle・サーバー状態・リクエスト列が一致
  - (b) 各ステップで不変条件（origin = versionId のサーバースナップショット、head = update(origin, ...commits)、トークンの二重適用なし、commit の消失なし）、
    最後に通信を出し切って収束（commits なし、origin / versionId がサーバーと一致、全トークンがサーバーにちょうど 1 回）
  - (c) 凍結した v4.2.0 middleware と同じ操作列を並走させ、最初に食い違ったステップまでに既知のバグ分類（H2・H3/H4/H11・H6・H8・H9）の前提が
    成立していることを検査（成立していない食い違いは失敗）。約 3 分の 2 の操作列はどの前提も成立せず、全ステップで一致する。
    分類は前提であって診断ではない（H3/H4/H11 は同一 Entity の通信の重なり全般で、§7 の「待機した push は開始時点の commits を読む」も含む。H6 は generation 規則 [A] を含む。H8（unreachedCommits の件数管理）も既知の不具合として含める）。
    H1'・H5 はこの生成器が全体応答を引き起こさないため未到達（pure レベルは `legacy-vs-core.test.ts`）
  - 既定 100 回（数秒）。`PHENYL_PROPERTY_RUNS` / `PHENYL_PROPERTY_SEED` で回数・seed を指定（seed はログに出る）

## Phase 4 — React Integration 🟡

- ✅ `@phenylene/react`: `PhenylProvider` / `usePhenylClient` / `createPhenylHooks<TM, C>()`（型付き。未知の Entity 名は型エラー）
- ✅ `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`（購読のみ、`useSyncExternalStore`、キャッシュ済み snapshot と等価比較で余分な再 render なし）
- ✅ `useQuery` / `useCommand`（通信は明示的。effect 内で実行、古い結果は捨てる）
- ✅ Hooks は最小の client インターフェース `PhenylReactClient` に依存（ADR-0010）。Redux-backed client（Phase 3、ADR-0011）もこれを満たす
- ✅ テスト: 再 render 回数、StrictMode、console.error で失敗、in-memory サーバーとの follow → commit → push → pull、型テスト
- 🟡 React Native: DOM 非依存を build・lint・テストで検査。実機 / RN renderer での動作確認は未実施
- ✅ Redux からの段階的移行ガイド（`migration.md`。Redux-backed client で Hooks を併用し、最後に `createClient` へ差し替える）

## Phase 5 — Server 刷新 🟡

- ✅ 旧プロトコル互換性テスト（HTTP の request / response のゴールデンテスト。`modules/express/test/wire-protocol.golden.test.ts`）
  - http-rules の全メソッド（find / findOne / get / getByIds / pull / insertOne / insertMulti / insertAndGet / insertAndGetMulti /
    updateById / updateMulti / updateAndGet / updateAndFetch / push / delete（単一・複数）/ runCustomQuery / runCustomCommand / login / logout）と、
    代表的なエラー（BadRequest / Unauthorized / Forbidden / NotFound / InternalServer、`detail.writeResult` の notApplied / unknown、デコード失敗・不正 JSON 本文、`sessionId` の無い logout）を 43 ケース
  - 3 つのフロント（express の `createPhenylApiMiddleware` / `createPhenylMiddleware`、`@phenylene/http-server`）+ memory-db で実 HTTP サーバーを立て、
    ステータスと JSON 本文が全フロントで一致し、固定した期待値（`wire-protocol/expected.ts`）と一致することを検査。サーバーが生成する id と stack のみ正規化
  - `PhenylHttpClient` が送る request（method・URL・クエリ・全ヘッダ（fetch 実装の既定を除く）・本文）が期待値と一致することを記録サーバーで検査
  - 応答ヘッダ名（server / express 自身のものを除く）を POST・PUT・エラーで、いくつかの応答の本文を生のバイト列で固定。不正 JSON 本文・`/api` 以外のパスも固定
  - 既存の奇妙な挙動は現状のまま固定し `ODDITY` と注記（DELETE 単一に Content-Type、updateMulti の全 Entity が同じ versionId、
    複数 op push の中間 prevVersionId（D12）、不正 JSON 本文が 500、フロントごとの content-type の charset 差）
- ✅ wire 応答が変わるバグ修正（`migration.md`「Phase 5」）: 検証エラーのメッセージ（D7。投げた error のクラス・プロパティ・`toJSON` を保つ）、
  `hasEntity: 1` の `_PhenylMeta` 漏れ（D9）、insertOne / insertMulti を 201 に（D35。**ステータスが変わる破壊的変更: メジャーバージョンでリリース**）、
  単一 op push のロック解除 `$unset` が version の op に入り pull / push で返る（D36。旧サーバーが保存した version も読み出し時に除く）
- 🟡 server 内部の整理（definition-executor / central-state）: Executor 生成の共通化、push の rollback の切り出し（挙動変更なし）。大きな再構成はしない
- ✅ MongoDB adapter のテストを CI で実行（ローカルと同じ Nix flake の dev shell で mongod を起動。`CONTRIBUTING.md`）
- ✅ MongoDB Node.js ドライバ 4.17 → 7.10.1 を 1 メジャーずつ更新（ADR-0013。Atlas の 8.0 移行に必要な 6.9 以上を満たす。`@phenylene/mongodb` は `engines.node >=20.19.0`）。テストと CI を MongoDB 6.0 / 7.0 / 8.0 / 8.3 の matrix に（flake の `.#mongodb-<系列>`）
- ✅ 決定済み（変更しない。`migration.md`「Phase 5 で変えないと決めたもの」）: 複数 op push の中間 `prevVersionId`（D12。旧クライアントの D4 のため。Phase 6 で改めて検討し、現状維持と決定）、
  未知 session の logout が 200（冪等を意図した挙動とし、文書を修正）

## Phase 6 — 次世代同期プロトコル ✅

- ✅ Operation ID の wire 対応とサーバー側重複排除（ADR-0012。ADR-0004 を実装）: `PushCommand.operationIds`（追加のみ）、`_PhenylMeta.versions[].opId`、
  既知の ID が先頭部分なら飛ばして残りを適用（それ以外・窓の外は `"unknown"` で拒否）、応答の `appliedOperationIds` / `duplicateOperationIds`。memory-db / mongodb でテスト、golden に追加
- ✅ 冪等な再送、結果不明 push の確定: クライアントは信頼できる ID だけを全部か無しで送り（`operationIdDedup`）、重複排除を応答で確かめた後は結果不明の push を次の push で同じ ID で再送して確定する。
  H7（応答消失後の repush）とアプリ再起動後の再送は新サーバーで 1 回だけ適用（ランダム差分テストの重複排除モードで H7 の例外を外し、1000 回 × 3 seed で確認）
  レビュー後の修正: 再送は証明を得た後に同じ base から送った push だけ、ID の無い再送応答でも解消、ローリングデプロイ用の記録モード
  （`PhenylRestApi` の `respondWithOperationIds: false`）、`weak-` の fallback ID は `"auto"` で送らない
- ✅ 永続化（オフライン）と再起動復帰（ADR-0014。追加のみ）: durable（`entities`・`unreachedCommits`・opt-in の `session`）と per-process
  （`network.requests`・`isOnline`・`error`・engine のメモリ上の記録）を区別。`toPersistedState` / `restoreLocalState`（版つき形式、検証・修復し例外を投げない、
  `head` を再計算、封筒の無い旧来の LocalState も読む。property test）、`createPersistence`（adapter、throttle、一度に一つの保存、`flush`）、
  `createPersistedClient`、`client.resume()` / `resumeOnOnline`（Redux-backed client にも `resume`）。
  実 in-memory サーバーでの再起動テスト: 送信中・結果不明・NetworkFailed の後でも重複排除するサーバーでは 1 回だけ適用、旧サーバーの二重適用（H7）は既知の制限として固定
- ✅ 競合の分類と通知（同一プロパティ / 削除済み / 認可拒否 / 検証拒否 / 結果不明。ADR-0015。追加のみ）: 勝者を決めず（LWW にしない）、サーバーの受信順をそのまま結果として、
  観測した事象を Entity ごとに `samePath`（変更パスの重なり、`paths`）/ `rebased` / `deleted` / `unauthorized`（`unauthenticated` / `forbidden`）/ `invalid` / `unknown` に分類して通知する。
  sync-core の純関数（全 sp2 演算子の変更パス、セグメント単位の重なり、自分の操作のエコーの除去。property test: 重ならない操作は可換）、
  `onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict`（メモリのみ。LocalState・action・request は増えない）、
  解決の補助 `keepLocal` / `discardLocal` / `retryPush`、`useConflicts`。実 in-memory サーバーで `createClient` と Redux-backed client の両方、React 18 でもテスト
- ✅ DevTools（ADR-0016。追加のみ）: engine の観測チャネル `onDevtoolsEvent` / `getDevtoolsSnapshot`（キューで待った操作、request の送信・結果・タイムアウト、
  lineage の更新、結果不明のブロック、確定 ID のレジストリ、outcome、競合の事象。永続化の保存は `Persistence.onDevtoolsEvent`）。
  listener が無ければ何も作らず、engine の流れに await・書き込みを足さない（事象は書き込みの直後・操作の終わり・自身のマイクロタスクで配る）。
  新パッケージ `@phenylene/devtools`: `createSyncRecorder`（リングバッファ、Entity ごとの同期状態、`export()` の `format: 1`、
  セッション ID なし・本文は `includeData` のときだけ）、`connectReduxDevtools`（`createClient` のアプリ用、読み取り専用、拡張が無ければ何もしない）、
  `usePhenylDevtools`（RN 可）、`PhenylDevtoolsPanel`（`@phenylene/devtools/web`）。
  同期シナリオとランダム差分テストを全 client front-end に recorder（と例外を投げる listener・購読者・拡張）を付けて流し、計測しない Redux 経路と一致することを確認
  （タイムアウトの経路は recorder の有無で各ステップを比較する別テスト）。React 18 でもテスト
- ✅ 現状維持（決定済み）: 複数 op の push の中間 `prevVersionId`（D12。Phase 5 で Phase 6 に送ったもの: `compatibility.md` §5-10、`migration.md`「Phase 5 で変えないと決めたもの」）。
  変えない理由: v4.2.0 のクライアントの patch のバグ（D4）が中間の版を前提にしており、push の VersionDiff は操作を運ばないので直しても新しいクライアントに得が無い
