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

## Phase 1.5 — ツールチェーン刷新（独立 PR 群）⬜

変更理由: 同期アルゴリズムの変更と分離するため（ADR-0005）。Phase 1 の回帰テストが揃った後に行う。

1. Node 20+ / TypeScript 5.x
2. pnpm workspace
3. Vitest
4. ESLint 9 / Prettier 3
5. Changesets
6. ESM + CJS デュアル出力
7. CI（GitHub Actions）: build / type-check / test / mongodb は service container で実行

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
