# ロードマップ

状態: ✅ 完了 / 🟡 着手中 / ⬜ 未着手

初期案（プロジェクト依頼書 §10）からの変更点は「変更理由」に記す。

## Phase 0 — 現状分析 ✅

- ✅ モジュールの責務・依存関係の把握（`current-architecture.md`）
- ✅ 既存テストの実行（mongodb は `mongod` 不在のため未実行。api-explorer-client は Node 22 でビルド不可）
- ✅ 公開 API の棚卸し（`compatibility.md`）
- ✅ 同期アルゴリズムの分析と不具合の再現テスト（`synchronization.md`, `modules/redux/test/spec/sync-reliability*.test.ts`）

## Phase 1 — Core 抽出 🟡

- ✅ `@phenyl/sync-core` パッケージ（純粋関数。依存は `sp2` と `fast-deep-equal` のみ）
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
6. ✅ ESLint → oxlint（`lint` は検査のみ、`lint:fix` を追加）。🟡 Prettier 3 は未着手（2.3.1 のまま。ツリーが未整形のため一括整形は別 PR）
7. 🟡 CI（GitHub Actions）: pnpm + `.node-version`、lint / type-check / test（Node 26 + 22）、mongodb は service container と `MONGODB_URL`。Actions 上では未検証
8. ⬜ Changesets
9. ⬜ ESM + CJS デュアル出力
10. ⬜ api-explorer-client の扱い（Vite 移行するか、凍結のままか）

## Phase 2 — Client 刷新 ⬜

- Store インターフェース（`getState` / `subscribe` / `setState`）
- Sync engine（entity 単位キュー、送信スナップショット、`needsPull` 処理、session epoch）
- **クライアント内部の Operation ID**（wire には出さない）
  変更理由: commit の同一性判定（現在は prefix 比較）を ID ベースにし、Phase 6 のプロトコル拡張に備える。
- Transport 抽象と既存 `PhenylHttpClient` アダプター、in-memory transport（テスト用）
- `createClient` / `client.entity()`

## Phase 3 — Redux 互換 ⬜

- Redux store を `WritableStore` として包むアダプター
- middleware を sync engine 上の薄い層へ
- 互換性テスト（action 形式・dispatch 戻り値・LocalState 構造・エラー格納）
- 新旧 differential test の拡充（シナリオ・ランダム操作列）

## Phase 4 — React Integration ⬜

- `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus` / `useQuery` / `useCommand`
- React Native での動作確認
- Redux からの段階的移行ガイド

## Phase 5 — Server 刷新 ⬜

- server 内部の整理（definition-executor / central-state）
- MongoDB adapter（CI で実行可能にする）
- 旧プロトコル互換性テスト（HTTP の request / response のゴールデンテスト）

## Phase 6 — 次世代同期プロトコル ⬜

- Operation ID の wire 対応とサーバー側重複排除（ADR-0004）
- 冪等な再送、結果不明 push の確定
- 永続化（オフライン）と再起動復帰
- 競合の分類と通知（同一プロパティ / 削除済み / 認可拒否 / 検証拒否 / 結果不明）
- DevTools
