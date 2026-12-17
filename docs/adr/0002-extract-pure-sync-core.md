# ADR-0002: Redux 非依存の純粋な同期コア `@phenyl/sync-core` を抽出する

- Status: Accepted
- Date: 2026-12-17

## Context

同期ロジック（commit / push 結果の反映 / pull / rebase / VersionDiff の適用）は
`modules/redux/src/middleware.ts` と `local-state-updater.ts` に散在しており、
以下の問題がある（詳細は `docs/synchronization.md`）。

- ロジックが「LocalState 全体に対する sp2 操作を生成する」形で書かれており、Redux の `phenyl/assign` を前提にしている。
- `await` 前後で `this.state` を読み直すため、遷移が「どの時点の状態に対する計算か」が暗黙的。
- 単体テストにはサーバーまたは Redux Store が必要。

## Decision

- 新パッケージ `@phenyl/sync-core` を作り、1 Entity 分の同期状態 `EntitySyncState<E>`（既存 `LocalEntityInfo` と構造的に同一: `origin / versionId / commits / head`）に対する純粋関数として同期規則を定義する。
- 依存は `sp2` と `fast-deep-equal` のみ。Redux / React / HTTP / `@phenyl/interfaces` に依存しない。
- 状態更新は必ず sp2 の `update()` で行う（独自の演算子実装をしない）。
- 遷移関数は「送信時に何を送ったか（`baseVersionId` と送信した operations）」を引数に取り、応答到着時の状態と突き合わせる。これにより応答の到着順に依存した誤適用を検出できる。
- 既存 `LocalEntityInfo` と同一形状を保つことで、Redux 側は変換なしでアダプターとして利用できる。LocalState の永続化形式も変わらない。

## Alternatives

- Redux middleware の中でバグだけ直す: 再発防止にならず、新クライアントで二重実装が生じるため却下。
- 内部状態を新しい形（Operation ID 付き commit 等）に変える: LocalState 形式の互換性を壊すため Phase 1 では見送り。Phase 2 で `EntitySyncState` を内部的に拡張する余地を残す（ADR-0004）。

## Consequences

- 同期規則をサーバーなしで単体テスト・Property-based テストできる。
- Redux 版と将来の framework-agnostic client が同じ規則を共有する。
- `head === null` を「commit なし」とする旧来の規約は維持する（互換性のため）。
