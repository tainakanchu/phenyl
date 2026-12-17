# ADR-0003: 送信後に versionId が変わった応答は origin に適用せず「要 pull」とする

- Status: Accepted
- Date: 2026-12-17

## Context

現行プロトコルでは push の応答は「クライアントが送った versionId からの差分 operations」または「Entity 全体」である。
push の送信後、応答到着までに pull / VersionDiff / 別の push の応答によって
ローカルの `versionId` と `origin` が進んでいる場合、差分応答をそのまま `origin` に適用すると
同じ操作が二重に適用される（`$inc` / `$push` で値が壊れる）。

一方、push 応答が返ったという事実は「送信した operations がサーバーで適用済み」であることを意味する。
これらを未確定 commit として残すと、次の push で再送され、サーバー側で二重適用される。

## Decision

応答到着時に `state.versionId !== sent.baseVersionId`（または送信した operations が commits の先頭と一致しない）場合:

- 送信済み operations を commits から取り除く（サーバー適用済みのため）。
- `origin` と `versionId` は変更しない。
- 結果に `needsPull: true` を返し、呼び出し側（Redux middleware / client）が pull を行う。

pull 応答についても、送信時の `baseVersionId` と現在の `versionId` が異なる場合は適用しない（古い応答による巻き戻り・二重適用の防止）。

## Consequences

- 一時的に head からその操作が「見えなくなる」可能性がある（次の pull で回復する）。整合性を UX より優先する（プロジェクト優先順位 1）。
- 呼び出し側は `needsPull` を無視してはならない。
