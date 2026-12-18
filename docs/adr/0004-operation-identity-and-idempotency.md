# ADR-0004: 操作の同一性と冪等性は現行プロトコルでは保証できないことを明示する

- Status: Superseded by ADR-0012（Phase 6 で実装）
- Date: 2026-12-17

## Context

現行プロトコル（`PushCommand = { entityName, id, versionId, operations }`）には操作 ID がない。
サーバー（`central-state` の `PhenylEntityClient.push`）は versionId による競合検出も重複排除も行わず、
受け取った operations をそのままサーバー上の最新 Entity に適用する。

このため次のケースはクライアント単独では確実に判定できない（`docs/synchronization.md` 参照）。

- サーバー保存成功後に応答が失われた（タイムアウト・切断）push の再送
- 同一 Entity への並行 push

## Decision

- Phase 1 では、クライアント側で回避できるもの（同一 Entity の push 直列化、古い応答の破棄）を実装・設計する。
- 「結果不明」の push は自動再送してよいものではない、という制約をドキュメントと API で明示する（現行 `repush` は二重適用し得る）。
- 確実な冪等性は Phase 6 のプロトコル拡張とする。案:
  - クライアントが operation ごとに ID（UUID）を生成し、`PushCommand.operationIds?: string[]` として送る（追加フィールドのため旧サーバーは無視できる）。
  - サーバーは `_PhenylMeta.versions[].opId` に記録し、既知の opId を含む push を「適用済み」として扱う。
  - `PushCommandResult` に `appliedOperationIds` を追加する。
- sp2 の `UpdateOperation` 自体の形式は変えない（ID は operation の外側に持つ）。

## 実装（Phase 6）

案は ADR-0012 で実装した。案との違い: `opId` は `_PhenylMeta.versions[]` に記録し、既知の ID が**コマンドの先頭部分**の場合だけ飛ばして残りを適用する
（それ以外のパターン・窓の外の base は何も適用せず `"unknown"` で拒否）。応答には `appliedOperationIds` に加えて `duplicateOperationIds` を付け、
何かを飛ばした場合は Entity 全体を返す。クライアントは信頼できる ID（ADR-0007）だけを送り、サーバーが重複排除することを応答で確かめてから結果不明の push を再送する。

## Consequences

- Phase 1〜5 の間、非冪等操作の「結果不明」状態はアプリケーションに通知する必要がある。
- サーバー・クライアント双方の段階的アップデートが可能（新フィールドは optional）。
