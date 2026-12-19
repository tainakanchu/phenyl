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
- ID は wire には出さない（Phase 6 まで）。`PushCommand` は変えない。（Phase 6 で `PushCommand.operationIds` として送るようになった。ADR-0012）
- ID の生成は副作用なので sync-core（純粋関数）には入れず、エンジン側で生成して sync-core には引数として渡す。
- `unreachedCommits` は将来 ID ベースに置き換える（件数は互換性のため併存）。

## Consequences

- LocalState の形式は「追加のみ」の変更で、旧形式の状態はそのまま読める。新形式を旧バージョンで読んだ場合 `commitIds` は無視される（ただし旧バージョンが commits を変更すると長さがずれるため、補完処理は長さ不一致も扱う）。
- N3、H8 / N4 を ID 判定で解消できる見込み。
- Phase 6 で同じ ID を `PushCommand` の optional フィールドとして送れば、サーバー側重複排除（H7 の解決）に接続できる。✅ ADR-0012 で実装。

## Implementation notes（Phase 2 で実装）

- **データ**: `LocalEntityInfo.commitIds?: string[]`、`UnreachedCommit.commitIds?: string[]`（いずれも optional・追加のみ）。
  `PushCommand`（wire）は変えない。
- **sync-core（純粋）**: `commit(s, op, id)`、`planPush` は `ids` も返す、`applyPushResult(s, { baseVersionId, operations, ids }, result)`。
  state と送信の両方に ID があれば ID で照合する（先頭一致を ID で判定。stale 経路では、送信した信頼できる ID を持つ commit を位置によらず除く）。
  どちらかに ID が無い場合は従来どおり参照一致 → deep equal。ID の無い state からは ID の無い state が返る（differential test の分類は不変）。
- **legacy ID**: `ensureCommitIds(s, makeId)` は、`commitIds` が無い・長さが `commits` と違う場合に `"legacy-"` で始まる ID を振る。
  legacy ID は一意だが「同じ commit を二度補完すると別の ID になる」ため、**別物と判定する根拠にはしない**（legacy が絡む比較は deep equal に戻る）。
  公開 `LocalStateUpdater.commit` / `revert` は、その Entity の `commitIds` が揃っていれば整列を保ち（`commit` は新しい legacy ID を `$push`、
  `revert` は除いた commit と同じ位置の ID を除く。ID-F1: 他の commit の ID、特に確定済み ID レジストリにある ID を保つ）、揃っていなければ `$unset` する
  （検証レビュー N1(a)。以前は `revert` → `commit` で長さだけが戻り、整列の崩れた ID が残った）。`commit` の ID を信頼できる ID にしないのは、
  出力（値）が 2 回 dispatch されると同じ ID の commit が 2 つでき、1 回の確定で両方が除かれ得るため。
  それでも、長さを保ったまま整列が崩れる変更（旧バージョンが `revert` してから `commit` する、アプリが LocalState を自分で書き換える等）は長さでは検出できない。多重防御として、
  **既知の (ID, 操作) と矛盾する ID**（送信した ID・確定済み ID と同じ ID が、その操作と参照一致・deep equal・JSON コピー同士の deep equal のいずれでも等しくない commit に付いている）を見つけた時点で、
  その state の ID を一切信用しない（ID では何も確定せず deep equal に戻り、遷移結果からは `commitIds` を外す → 次の読み込みで legacy ID が振り直される）。
  矛盾が観測されない整列崩れ（ID が別の commit に付いていても、その commit が送信・確定済みの操作と deep equal）は従来の deep equal と同じ扱いになる。
  JSON コピー同士の比較を入れたのは、JSON の往復で値が変わる操作（`Date`、`undefined` を含む等）が、永続化から復元した後に自分の ID と「矛盾」して
  全 ID が信用されなくなり、確定済みの commit を deep equal で照合できずに再送していたため（検証レビュー N1。以前この注記は「deep equal に戻るだけ」としていたが、
  それは二重適用を意味した）。JSON 化できない操作（BigInt・循環参照）では deep equal の判定（矛盾）を残す: 誤った「矛盾」は ID 導入前の deep equal の挙動に戻るだけだが、
  誤った「一致」は ID だけで送っていない commit を除き得る（消失）ため。
- **生成**: `SyncEngine` / `createClient` / `createRedux`・`createMiddleware` の `createOperationId` オプション
  （既定は `crypto.randomUUID()`、無ければ `crypto.getRandomValues()` の 22 文字、それも無ければ時刻 + プロセス内カウンタ + `Math.random()`。
  `randomStringWithTimeStamp()` は時刻を計算しながら `Math.random()` の文字だけを返すため使わない。action の tag 生成に使われているので変更はしない）。
  Redux の tag は `ActionCreator` が生成するため、`createTag` 相当のオプションは Redux には設けない。
  ID は engine が生成し、Redux の action payload は変えない。`LocalStateUpdater` の公開 API のシグネチャは変えない（engine は内部の builder を使う）。
  出力は `commit` / `revert` に `entities.<name>.<id>.commitIds` のキー（`$push` / `$set` / `$unset` のいずれか）が加わるだけ（追加のみ。上記、docs/migration.md）。
  push / repush は network request の書き込みと同じ assign で legacy ID を永続化する。
- **確定済み ID レジストリ**: engine はサーバーが適用したことが分かっている push の信頼できる ID を、送った操作と組にして Entity ごと（`entityName` + `id`）にメモリに保持する。
  上限は Entity ごとに直近 1000 件だが、**追加中の push の ID と、その Entity の commits に残っている ID は追い出さない**（上限を超えて持つことがある）。
  Entity の数は既定 1000 に制限し、超えたら記録が最も古い Entity から忘れるが、追加中の Entity と LocalState に commits のある Entity は忘れない（検証レビュー N4）。
  別の Entity にコピーされた commit（`phenyl/replace` 等）はその Entity では確定済みとみなさない。
  commit が確定済みとみなされるのは、ID が一致し**かつ操作が記録した操作と等しい**（参照一致・deep equal・JSON コピー同士の deep equal）場合だけ。ID が一致して操作が違う commit があれば、その state の ID は信用しない（何も除かない）。
  記録するのは、形の正しい成功応答（`hasEntity` に応じて `entity` / `operations` があり、`versionId` が文字列か null）を受けた時点（書き込みの前。書き込みが着地しなくても残る: F1）と、
  系譜規則で破棄した成功応答（reset をまたいだ N3 など）。形の正しくない応答は「適用されたか不明」として何も記録せず、commits を残して error を記録する（破棄した系譜の応答なら記録しない）。
  push / commitAndPush / pushAndCommit / repush は送信内容を決める前に、レジストリにある ID の commit を除き、その Entity を pull する
  （stale 応答後と同じ `pullUntilApplied` で、1 回の assign。pull が失敗しても除去し、「push 成功・後続 pull 失敗」の error を tag で記録）。
  除去の書き込みが着地しなかった場合は送信しない。公開の pull も、応答を適用するときにレジストリにある commit を除く（head が二重に数えない）。
  除去後の push の `until` は、除去後に残っている commits の先頭から数える（送るのは高々 `until` 件）。
  除去の pull が失敗して記録した「push 成功・後続 pull 失敗」の error は、同じ操作（同じ tag）で同じ Entity の push が適用されたときに消す（その error で tag も一致する場合のみ。repush の別 Entity のエントリでは消さない）。
  その対応（tag → Entity）は、その操作がその Entity について終わった時点（repush は全エントリの終了時）と logout / reset で忘れる（検証レビュー N4）。
  - push 応答の書き込みの効果が観測できない（`phenyl/replace` で tag が既に無い）まま writer が例外を投げた場合、error の message に
    `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` を付ける（検証レビュー N3）。push はサーバーで適用済みなので、アプリはこの error で再 commit してはならない。
  - push の送信中にその Entity の commits を書き換える・取り消すことはサポートしない（検証レビュー N2。二重適用・消失があり得る。ID 導入前と同じ。
    docs/synchronization.md §7）。
  - レジストリはメモリのみ: アプリの再起動で空になる。再起動をまたぐ「応答消失後の再送」（H7）は Phase 6 のプロトコル拡張（ID を wire に載せたサーバー側重複排除）で扱う。
  - logout / reset をまたいでも消さない: ID は commit ごとに一意なので、どこから戻ってきた commit（reset 後の `phenyl/replace` 等）でも、
    その ID を持つ commit はサーバーが適用した当の commit であり、再送してはならない。サーバーの事実であってセッションの状態ではない。
- **unreachedCommits**: NetworkFailed で失敗した push は送信した commit の ID を記録する（既存エントリに無い ID のみ。`commitCount` はその数）。
  repush は ID で残っている commit を送り（先頭からその最後の commit までの prefix）、ID が全て無くなったエントリは送信せずに除く。
  ただし除くのは state の ID が揃っていて信用できる（この読み込みで legacy に振り直しておらず、legacy ID も含まない）場合だけで、
  そうでなければ（公開 `LocalStateUpdater.commit` で legacy ID が加わった・`commitIds` が外れた、旧バージョンが書いた等）エントリの `commitCount` 件を先頭から送る（従来の件数ベース）。
  `commitIds` の無いエントリ（旧バージョンが書いたもの、永続化されていない legacy ID）は従来どおり件数で扱う。
  follow / followAll / setSession・login（user あり）はその Entity のエントリを除く（N4。Phase 6 から、setSession・login は user の Entity に commits があれば除かない: ADR-0014）。

