# ADR-0009: リクエストのタイムアウトと「結果不明」の push

- Status: Implemented（Phase 2）
- Date: 2026-12-18
- Related: ADR-0003, ADR-0004, ADR-0007

## Context

`SyncEngine` は同一 Entity の通信（push / commitAndPush / pushAndCommit / repush / pull / delete と、push 後の追従 pull）を
`KeyedQueue` で直列化している（H3/H4/H11 の修正）。そのため settle しない request が一つあると、その Entity の後続の通信がすべて止まる
（head-of-line blocking。`synchronization.md` §8）。Transport の `PhenylHttpClient` にはタイムアウトがない。

タイムアウトを入れると、push の扱いが問題になる。応答が来ないことは「送信失敗」ではない。サーバーは適用したかもしれない（H7）。
これを既存の送信失敗（`NetworkFailed` → `unreachedCommits` → repush）と同じに扱うと、適用済みの commit を再送して二重適用する。
一方、現行プロトコルには Operation ID が wire に無い（ADR-0004。ADR-0007 の ID はクライアント内部のみ）。
そのため後から pull しても「その commit がサーバーで適用されたか」は判定できない。pull 応答の origin に含まれていても、どの commit 由来かは分からない
（同じ内容の操作を他のクライアントが送ったかもしれない）。さらに、タイムアウトした request が pull の後にサーバーへ届くこともある。

「結果不明」を解消できるのは次の二つだけである。

1. 元の `transport.push` の promise が（遅れて）settle し、その結果が適用の有無を示すこと。示すのは次の二つだけである。
   - 正しい形（`PushResult`）の成功応答: `SyncTransport` の契約により「適用した」。
   - サーバーが返した error（`at: "server"` でサーバーの error type を持つ PhenylError。`PhenylRestApiClient` がエラー応答を復号して作るもの。`isServerError`）のうち、
     `InternalServer` 以外: 「適用していない」。`InternalServer` は書き込みの後にも起こり得る（下記「InternalServer」）ため、何も示さない。
   クライアント側で作られた失敗（`NetworkFailed`、502 / 504 の HTML 本文を JSON として読めなかった `PhenylHttpClient` の `SyntaxError`、Phenyl の応答でない本文など）や
   形の不正な成功応答は、何も示さない。タイムアウトした後では、サーバーが適用した後に応答だけが失われた可能性が高いため、これらでは結果不明を解消しない。
   （時間内の `NetworkFailed` は従来どおり送信失敗として扱い、適用済みである可能性は H7 として残る。）
2. 系譜（lineage）が変わること（follow / followAll / setSession・login / unfollow / delete / logout / reset）。アプリが Entity を作り直した場合にあたり、
   その後は新しい系譜の commit を扱う。

## Decision

`SyncEngineOptions.requestTimeoutMs`（`createClient` / `createRedux` の同名オプション）を opt-in で追加する。既定値は無し（従来どおり）。
指定しない場合はタイマーも競争（`Promise.race`）も使わず、transport を従来どおり呼ぶ（応答処理を関数に切り出したため、操作の promise の settle が数 microtask 遅れることはある。既存テストは無変更で通る）。正の有限数でなければ constructor が `RangeError` を投げる。

対象は Entity のキューに入る request（push 系、pull、delete、push 後の追従 pull（N1 / N2 / drop-pull））。login / logout はキューに入らず
head-of-line blocking を起こさないため、対象外とする。

### push のタイムアウト

- 操作はその時点で終わる。キューを解放し、tag を `network.requests` から除き、操作の promise を resolve する。
- `state.error` に、`PUSH_RESULT_UNKNOWN_ERROR_PREFIX`（"The result of the push is unknown: "）で始まる error を push の tag で記録する。
  `type` は `InvalidData` とし、`NetworkFailed` にはしない。アプリの「ネットワーク失敗なら再送」の扱いに乗せないためである。
  不正な push 応答を「適用されたか不明」とする既存の扱いと同じ型になる。
  系譜が変わっていた場合は記録しない（従来の破棄規則と同じ）。
- commits は残す。`unreachedCommits` には追加せず、`offline` にもしない（送信失敗ではないため）。
- 結果が分かる（上記 1）まで、その Entity は push しない。push / commitAndPush / pushAndCommit / repush は request を送らず、
  同じ prefix の error（"an earlier push of this entity timed out ..."）を記録する。commitAndPush の commit はローカルに残り、pushAndCommit の操作は commit されない。
  repush のエントリは残す。ブロックの条件は、「同じ系譜（generation）」または「現在の `commitIds` に送った ID が含まれる」のいずれかである。
  - 系譜で判定するのは、push が常に commits の先頭から送るからである。また pushAndCommit の操作は commits に入らないため、ID では捕まえられない。
  - ID でも判定するのは、reset 後に保存済みの状態を復元した場合（系譜は変わるが、同じ commit が同じ ID で戻る）にも再送しないためである。
- pull は止めない（head-of-line blocking の解消が目的のため）。ただし、pull では結果不明は解消しない。サーバーが適用済みだった場合、
  pull した origin にその操作が入り、commits にも残る。そのため**遅れた応答が来るまで、head ではその操作が二重に見える**（ローカル表示のみ。サーバーでは一回）。
- 遅れた応答は、その Entity のキューのタスクとして処理する。結果を示す応答（上記 1）は、時間内の応答とまったく同じ処理（`handlePushResponse`）にかける。
  - 成功: 送った commit を ID で確定し（確定済み ID レジストリにも記録）、差分を origin に適用する。間に pull 等で versionId が動いていれば stale として扱い、
    commit を除いて pull する（ADR-0003）。系譜が変わっていれば応答を破棄し、ID だけ記録して N2 の追いつき pull をする。
  - サーバーの error: 時間内の失敗と同じく error を記録する。commits は再び push できる。
  - 結果が分かった場合、その Entity について記録した結果不明の error（タイムアウト・その後に拒否した push・クライアント側の遅れた失敗のもの）が
    `state.error` に残っていれば、Entity が他の結果不明の push / delete でブロックされていない限り消す（他の error は消さない）。
    どの error がその Entity についてのものかは、メッセージの部分一致ではなく、Entity ごとに持つ最新の結果不明の error の tag で判定する（メモリのみ。`state.error` は一つなので最新の tag で足りる。どの記録が拒否の原因だったかは問わない。
    例: push のタイムアウト → delete のタイムアウト → 拒否された push → push の遅れた成功 → delete の遅れた成功、では最後に拒否の error が消える）。
    時間内に処理した push の応答の後も同じ判定をする（push を送れた＝ブロックされていない。例: follow していない id の delete がタイムアウトした後に
    その Entity を follow して push が成功すると、delete の結果不明の error が消える）。消したら、または Entity がブロックされていなければ、その tag は忘れる（ブロックしていない記録が上限で忘れられたときも、Entity の記録が無くなれば忘れる）。
  - どちらの場合も、ブロックはその時点で解除される。tag は既に無いため、書き込みで writer が例外を投げた場合は既存の「tag が無い場合」の規則に従う
    （同じセッションなら `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` の error を記録し、logout / reset 後なら記録しない）。誰も await していないため、reject はしない。
- 結果を示さない遅れた応答（クライアント側で作られた失敗・形の不正な応答）は、ブロックを残し、`unreachedCommits` にも入れない（repush で再送しない）。
  系譜が同じなら、`PUSH_RESULT_UNKNOWN_ERROR_PREFIX` の error（元の error の message を含む）を記録する。
- 応答が永遠に来ない場合（または結果を示さない応答しか来ない場合）は、アプリが Entity を再取得して follow し直す（系譜が変わり、ブロックが外れる）まで push できない。
  これは意図した制限である。現行プロトコルには、「適用されたか」を自動で決める安全な方法がない。
- ブロックの記録はメモリのみで、目安は 1000 件。超えたときは、もうブロックしていない記録（Entity が unfollow 済み、または系譜が変わり送った ID も commits に無い）だけを古いものから忘れる。
  まだブロックしている記録は件数を超えても忘れない（確定済み ID レジストリと同じ方針）。アプリを再起動すると失われる（H7 と同じく Phase 6 で扱う）。
  reset で Entity が消えた間（unfollow 扱い）に件数を超えると、その記録は忘れられ得る。その後に保存済みの状態を復元すると再送を防げない（まれ）。
- reset 後の復元の保護は、送った commit の ID（信頼できる Operation ID）による。ID の無い状態（旧バージョンが書いた状態、legacy ID）から送った push は
  ID を `ids = []` として記録するため、系譜が変わった後の復元は保護しない（同じ系譜の間だけブロックする）。

### InternalServer: サーバーの error でも結果不明

サーバーの `InternalServer` は、書き込みが済んだ後にも返り得る。例: `PhenylEntityClient#push` が全操作を書いた後のトランザクション終了（ロック解除の
`updateAndGet`）の失敗、ロールバックの失敗、書いてから読む DbClient（mongodb の `updateAndGet` は `updateOne` の後に `get` する）の読み込みの失敗。
従来は、時間内の push がこの error で失敗すると commits を残して再び push できたため、二重適用の危険があった。そこで次のようにする
（`requestTimeoutMs` の有無によらない。既定の経路の挙動変更）。

- 時間内の push（push / commitAndPush / pushAndCommit / repush）が `InternalServer` で失敗した場合は、タイムアウトと同じく結果不明として扱う。
  `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` の error（"the server failed with an internal error (...)"、`InvalidData`）を push の tag で記録し、
  commits は残し、`unreachedCommits` には入れず、その系譜（と送った ID を持つ commits）の push を拒否する。応答はもう来ないので、
  **ブロックは follow し直すまで解けない**（結果を示さない遅れた応答と同じ）。pushAndCommit の操作は commit しない。系譜が変わっていた場合は記録しない。
- 時間内の delete が `InternalServer` で失敗した場合も同様に、delete の結果不明（`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`）として、その系譜の push を拒否する。
- タイムアウトした push / delete の遅れた応答が `InternalServer` の場合は、結果を示さない応答として扱う（ブロックを残す。以前は解除していた）。
- `isServerError`（公開の判定関数）の意味は変えない（`InternalServer` も「サーバーの error」）。engine 内部では `InternalServer` 以外のサーバーの error だけを
  「適用していない」証拠とする。
- サーバー側: `PhenylEntityClient#push` は、操作を書き始めた後の失敗（トランザクション終了の失敗、ロールバックの失敗）を、DbClient が何を投げたかによらず
  `InternalServer` にする（素の `Error` は REST 層で `BadRequest` として返り、「適用していない」と読まれてしまうため）。
  書き込みの前の失敗（検証、ロック取得の失敗、ロールバックに成功した失敗）は従来どおりの型で返る。
  `PhenylRestApi` も、request の実行後の VersionDiff の配信（`versionDiffPublisher`）の失敗を `InternalServer` にする。
  限界: 独自の DbClient・独自の定義（`wrapExecution` 等で実行後に投げる場合を含む）が、適用後に `InternalServer` 以外の error を返した場合は
  「適用していない」と扱われる（二重適用の危険は残る。H7）。
  逆に、適用していない `InternalServer`（DB の一時的な障害など）でもブロックする（安全側。follow し直して再取得してから push する）。

### pull のタイムアウト

pull は reject する（`type: "NetworkFailed"`。message は `REQUEST_TIMEOUT_ERROR_PREFIX` で始まる）。遅れた応答は無視する（従来の stale 応答と同じく適用しない）。
push 後の追従 pull がタイムアウトした場合は、追従 pull の失敗として扱う（`FOLLOW_UP_PULL_ERROR_PREFIX` の error。push 自体は成功している）。

### delete のタイムアウト

`DELETE_RESULT_UNKNOWN_ERROR_PREFIX` で始まる error（`InvalidData`）を記録し、Entity は follow したまま操作を終える。
結果が分かる（成功応答、またはサーバーの error）まで、その系譜（generation）の push / commitAndPush / pushAndCommit / repush は送信せず、
同じ prefix の error を記録する（サーバーが削除していれば push は無意味であり、NotFound を待つより先に止める）。
遅れた応答はキューのタスクとして処理する。クライアント側で作られた失敗・`InternalServer` では結果不明のまま（ブロックは続く。同じ prefix の error を記録する。
follow していない Entity の delete でも、系譜が変わっていなければ記録する。時間内の失敗と同じ）。

delete の成功で unfollow するのは、**時間内でも遅れても、送信時と同じ系譜の場合だけ**とする（`requestTimeoutMs` の有無によらない）。
以前は、時間内の成功は途中で follow し直した Entity も unfollow していた。follow し直した後の commits を失うため、push の応答と同じ系譜規則に揃えた。
その代わり、サーバーでは削除済みの Entity が follow されたまま残り、その後の push / pull は `NotFound` で失敗する（アプリが unfollow する）。
失敗の error は、系譜が変わっていない場合に記録する（follow していない Entity の delete の失敗も含む。従来どおり）。遅れた成功は、記録した delete の結果不明の error を消す。

### Transport 自身のタイムアウト

この扱いは engine の `requestTimeoutMs` に限られる。Transport が自分のタイムアウトで reject した場合（特に `NetworkFailed` で）、engine からは通常の送信失敗に見え、
`unreachedCommits` に入って repush で再送される（H7 の二重適用の危険）。タイムアウトは Transport ではなく `requestTimeoutMs` で設定すること。

### サーバーの push ロック待ちとの関係

`PhenylEntityClient#push` は Entity をロックしてから適用する。ロックが取れない間は指数バックオフで 5 回まで試す
（200 ms × (2^(n-1) + 乱数) の待ちを最後の試行の後には入れないので、待ちは 4 回、最悪およそ 3.0〜3.8 秒。その後 `Cannot acquire lock` で失敗する）。
`requestTimeoutMs` はこれより長くすること。短いと、ロック待ちの push が結果不明になり、その Entity の push が止まる。
存在しない Entity への push は、ロック待ちをせず即座に `NotFound` で失敗する（以前はロック競合と区別できず、約 6.6 秒待ってから `BadRequest` で失敗していた。
memory-db / mongodb の `updateAndGet` / `updateById` は、filter に合わないだけの場合に `NotFound` ではなく `BadRequest` を投げる）。
filter に合わないだけの場合にも `NotFound` を投げる `DbClient`（以前の `@phenyl/memory-db` / `@phenyl/mongodb`、独自の DbClient）のために、
`acquireLock` は `NotFound` を受けたら `dbClient.get` で存在を確かめ、Entity があればロック競合として再試行する（無ければ `NotFound` を即座に返す。
`get` が `NotFound` 以外で失敗した場合は存在するとみなして再試行する）。
`acquireLock` は `NotFound` 以外の error（DB の接続エラーなども）はロック競合とみなして再試行する（従来どおり。最悪で上記の時間の後に `Cannot acquire lock` になる）。

## Consequences

- head-of-line blocking を opt-in で解消できる。既定の挙動は、delete の系譜規則（送信後に follow し直した Entity を成功応答で unfollow しない）と、
  `InternalServer` で失敗した push / delete を結果不明として扱うこと（上記「InternalServer」）を除いて変わらない
  （Redux 経由・`createClient` 経由の既存テストは無変更で通る）。
- 「結果不明」がアプリから見える（error の prefix）。アプリはこの error を受けて再 commit してはいけない（二重適用になる）。
- 結果不明の間、その Entity は push できない。結果を示す応答が来なければ follow し直すしかない（クライアント側の遅れた失敗でも解除しない。安全側に倒す）。pull はできるが、サーバーが適用済みだった場合は head に二重に見える。
- 根本解決は ADR-0004（Operation ID の wire 対応とサーバー側の重複排除）である。これが実現すれば、タイムアウトした push を同じ ID で安全に再送でき、ブロックは不要になる。
- テスト: `modules/client/test/request-timeout.test.ts` と `modules/redux/test/spec/request-timeout.test.ts`（Redux 経由のオプション）。
  前者は、タイムアウト後の遅れた成功・サーバーの error・クライアント側の失敗（`SyntaxError` / `NetworkFailed` / Phenyl でない本文）・形の不正な応答、
  応答前の再 push、pull を挟んだ場合、pushAndCommit の再試行、再 follow、reset 後の復元、pull / 追従 pull / delete のタイムアウト、
  delete の結果不明による push の拒否、delete の系譜規則、解消済みの結果不明 error の消去、error の判定関数を扱う。
  `modules/client/test/unknown-pushes.test.ts` は記録の上限（ブロック中の記録を忘れない）を、
  `modules/memory-db/test/push-lock.test.ts` / `modules/mongodb/test/push-lock.test.ts` はロック待ちと NotFound の区別を扱う。
  filter の不一致を NotFound で返す DbClient と、書き込み後の失敗が `InternalServer` になることは memory-db の方だけが扱う。
  VersionDiff の配信の失敗が `InternalServer` になることは `request-timeout.test.ts` が扱う。
  `InternalServer` の扱いと Entity ごとの tag は `request-timeout.test.ts` の `InternalServer: ...` と `stale result-unknown errors with several blockers (N2)` で扱う。
