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

## Notes（Phase 1 レビュー後の追記）

- Redux middleware は stale な push 応答を受けると、まず pull を行い、commit の除去と pull 結果を 1 回の assign で反映する。
  これにより上記「一時的に見えなくなる」は pull が成功する限り発生しない。
  pull 応答自体が stale（pull 中に VersionDiff で versionId が進んだ）の場合は、現在の versionId から再 pull する（合計 3 回まで、N1）。
  pull が失敗した場合、または上限まで stale だった場合のみ、commit の除去を反映して push の tag で `state.error` に記録し、次の pull 成功まで残る。
- stale 判定で送信 ops を deep equal で照合する規則は、同一系譜（アプリが follow / reset で状態を置き換えていない）を前提とする。
  系譜が変わった応答は呼び出し側（middleware の generation 規則）が破棄し、sync-core に渡さない。
  破棄したのが成功応答で Entity がまだ follow 中の場合、middleware は新しい系譜で pull する（N2。N1 と同じく stale なら最大 3 回まで再試行）。
  ただし logout / reset をまたいだ場合は、追従 pull もエラー記録も行わない（LocalState が初期化されるため、前のセッションの応答を新しい状態に持ち込まない）。
  logout を経ない別セッション ID への切り替えは境界としない（状態と follow 中の Entity は引き継がれ、サーバー上の Entity の状態はセッションに依存しないため、現在のセッションで pull して追いつく）。
- 追従 pull の失敗は push 自体の失敗と区別できるよう、メッセージを `FOLLOW_UP_PULL_ERROR_PREFIX`（"Push succeeded, but the follow-up pull failed: "）で始める。アプリはこの場合に commit をやり直してはならない（二重適用になる）。
- `applyVersionDiff`（patch）が返す `needsPull` は、middleware では意図的に使わない（自動 pull しない）。
  実サーバーの VersionDiff の多くは operation を持たず、受信のたびに pull すると通信が増えるため、pull の要否はアプリの判断とする（従来どおり）。
