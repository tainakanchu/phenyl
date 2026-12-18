# ADR-0007: クライアント内部の Operation ID を LocalState に持たせる

- Status: Implemented（Phase 2）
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

## Implementation notes（Phase 2 で実装）

- **データ**: `LocalEntityInfo.commitIds?: string[]`、`UnreachedCommit.commitIds?: string[]`（いずれも optional・追加のみ）。
  `PushCommand`（wire）は変えない。
- **sync-core（純粋）**: `commit(s, op, id)`、`planPush` は `ids` も返す、`applyPushResult(s, { baseVersionId, operations, ids }, result)`。
  state と送信の両方に ID があれば ID で照合する（先頭一致を ID で判定。stale 経路では、送信した信頼できる ID を持つ commit を位置によらず除く）。
  どちらかに ID が無い場合は従来どおり参照一致 → deep equal。ID の無い state からは ID の無い state が返る（differential test の分類は不変）。
- **legacy ID**: `ensureCommitIds(s, makeId)` は、`commitIds` が無い・長さが `commits` と違う場合に `"legacy-"` で始まる ID を振る。
  legacy ID は一意だが「同じ commit を二度補完すると別の ID になる」ため、**別物と判定する根拠にはしない**（legacy が絡む比較は deep equal に戻る）。
  長さを保ったまま整列が崩れる変更（旧バージョンが `revert` してから `commit` する等）は検出できない。
- **生成**: `SyncEngine` / `createClient` の `createOperationId` オプション（既定は `crypto.randomUUID()`、無ければ `randomStringWithTimeStamp()`）。
  ID は engine が生成し、Redux の action payload は変えない。`LocalStateUpdater` の公開 API の出力も変えない（engine は内部の builder を使う）。
  push / repush は network request の書き込みと同じ assign で legacy ID を永続化する。
- **確定済み ID レジストリ**: engine はサーバーが適用したことが分かっている push の信頼できる ID をメモリに保持する（直近 1000 件）。
  記録するのは、応答が sync-core で適用可能だった時点（書き込みの前。書き込みが着地しなくても残る: F1）と、系譜規則で破棄した成功応答（reset をまたいだ N3 など）。
  push / commitAndPush / pushAndCommit / repush は送信内容を決める前に、レジストリにある ID の commit を除き、その Entity を pull する
  （stale 応答後と同じ `pullUntilApplied` で、1 回の assign。pull が失敗しても除去し、「push 成功・後続 pull 失敗」の error を tag で記録）。
  除去の書き込みが着地しなかった場合は送信しない。
  - レジストリはメモリのみ: アプリの再起動で空になる。再起動をまたぐ「応答消失後の再送」（H7）は Phase 6 のプロトコル拡張（ID を wire に載せたサーバー側重複排除）で扱う。
  - logout / reset をまたいでも消さない: ID は commit ごとに一意なので、どこから戻ってきた commit（reset 後の `phenyl/replace` 等）でも、
    その ID を持つ commit はサーバーが適用した当の commit であり、再送してはならない。サーバーの事実であってセッションの状態ではない。
- **unreachedCommits**: NetworkFailed で失敗した push は送信した commit の ID を記録する（既存エントリに無い ID のみ。`commitCount` はその数）。
  repush は ID で残っている commit を送り（先頭からその最後の commit までの prefix）、ID が全て無くなったエントリは送信せずに除く。
  `commitIds` の無いエントリ（旧バージョンが書いたもの、永続化されていない legacy ID）は従来どおり件数で扱う。
  follow / followAll / setSession・login（user あり）はその Entity のエントリを除く（N4）。

