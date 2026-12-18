# ADR-0007: クライアント内部の Operation ID を LocalState に持たせる

- Status: Accepted
- Date: 2026-12-18
- Related: ADR-0002, ADR-0003, ADR-0004

## Context

commit の同一性は現在「参照一致 → deep equal」で判定し、系譜（generation / epoch）で誤認を防いでいる。
それでも次の問題が残る（`synchronization.md` §8, §9）。

- N3: `phenyl/reset` 直後に `phenyl/replace(保存済み状態)` を行うと、送信中の commit が復元されて再送され、サーバーで二重適用される。
- H8 / N4: `unreachedCommits` が件数（`commitCount`）で管理されており、再 follow 後に古いエントリが残る、別の commit を指す、などが起きる。
- redux-persist 等で永続化・復元すると参照が失われ、判定が deep equal のみに頼る。
- Phase 6 のプロトコル拡張（サーバー側重複排除、ADR-0004）には、クライアントが操作ごとに安定した ID を持っている必要がある。

選択肢:

1. LocalState の `LocalEntityInfo` に optional な `commitIds?: string[]` を追加する。
2. ID をエンジン内部のメモリ（WeakMap 等）のみに持つ（復元後は失われる）。
3. Phase 6 まで導入しない。

## Decision

選択肢 1 を採用する。

- `LocalEntityInfo` に `commitIds?: string[]` を追加する。`commits` と同じ長さ・同じ順序で、各 commit のクライアント生成 ID を持つ。
- sp2 の `UpdateOperation`（`commits` の要素）自体の形式は変えない。
- ID の無い既存データ（旧バージョンで永続化された状態）は読み込み時・最初の遷移時に補完する。補完した ID は「同一性が確認できない」ものとして扱い、従来どおり deep equal + 系譜で判定する。
- ID は wire には出さない（Phase 6 まで）。`PushCommand` は変えない。
- ID の生成は副作用なので sync-core（純粋関数）には入れず、エンジン側で生成して sync-core には引数として渡す。
- `unreachedCommits` は将来 ID ベースに置き換える（件数は互換性のため併存）。

## Consequences

- LocalState の形式は「追加のみ」の変更で、旧形式の状態はそのまま読める。新形式を旧バージョンで読んだ場合 `commitIds` は無視される（ただし旧バージョンが commits を変更すると長さがずれるため、補完処理は長さ不一致も扱う）。
- N3、H8 / N4 を ID 判定で解消できる見込み。
- Phase 6 で同じ ID を `PushCommand` の optional フィールドとして送れば、サーバー側重複排除（H7 の解決）に接続できる。
