# @phenylene/central-state
central-state is handling entity and abstraction layer from DB. It's independent from DB like mongo or memory.

## Installation

```sh
npm install @phenylene/central-state
```

## push の重複排除（Phase 6、ADR-0012）

`PhenylEntityClient#push` は `PushCommand.operationIds`（任意。`operations` と同じ長さの ID）を受け取ると、各 version に `opId` を記録し、
既に記録された ID がコマンドの先頭部分ならその操作を飛ばして残りだけを適用する。応答には `appliedOperationIds` / `duplicateOperationIds` が付き、
何かを飛ばした場合は Entity 全体（`hasEntity: 1`）を返す。先頭部分でない既知の ID・別の操作に付いた既知の ID・（version が 100 件を超えて切り捨てられた後の）
窓の外の base は、何も適用せず `BadRequest`（`detail.writeResult: "unknown"`）で拒否する。`operationIds` の無い push は従来どおり。詳細は `docs/adr/0012-*.md`。

複数ノードをローリングデプロイする間は、`PhenylRestApi` を `respondWithOperationIds: false`（記録モード: 記録と重複排除はするが応答に ID を載せない）で
動かし、全ノードが新しい版になってから既定の `true` に切り替える（`docs/migration.md` の Phase 6）。
