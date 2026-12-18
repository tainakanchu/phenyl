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

1. 元の `transport.push` の promise が（遅れて）settle すること。`SyncTransport` の契約では resolve は「適用した」を意味する。reject は時間内の reject と同じく
   「適用していない」として扱う（ただし、`NetworkFailed` の reject が実際には適用済みである可能性は、時間内の場合と同じく H7 として残る）。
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
- 遅れた応答を処理するまで、その Entity は push しない。push / commitAndPush / pushAndCommit / repush は request を送らず、
  同じ prefix の error（"an earlier push of this entity timed out ..."）を記録する。commitAndPush の commit はローカルに残り、pushAndCommit の操作は commit されない。
  repush のエントリは残す。ブロックの条件は、「同じ系譜（generation）」または「現在の `commitIds` に送った ID が含まれる」のいずれかである。
  - 系譜で判定するのは、push が常に commits の先頭から送るからである。また pushAndCommit の操作は commits に入らないため、ID では捕まえられない。
  - ID でも判定するのは、reset 後に保存済みの状態を復元した場合（系譜は変わるが、同じ commit が同じ ID で戻る）にも再送しないためである。
- pull は止めない（head-of-line blocking の解消が目的のため）。ただし、pull では結果不明は解消しない。サーバーが適用済みだった場合、
  pull した origin にその操作が入り、commits にも残る。そのため**遅れた応答が来るまで、head ではその操作が二重に見える**（ローカル表示のみ。サーバーでは一回）。
- 遅れた応答は、その Entity のキューのタスクとして、時間内の応答とまったく同じ処理（`handlePushResponse`）にかける。
  - 成功: 送った commit を ID で確定し（確定済み ID レジストリにも記録）、差分を origin に適用する。間に pull 等で versionId が動いていれば stale として扱い、
    commit を除いて pull する（ADR-0003）。系譜が変わっていれば応答を破棄し、ID だけ記録して N2 の追いつき pull をする。
  - 失敗: 時間内の失敗と同じく error を記録する（`NetworkFailed` なら `unreachedCommits` / offline も）。commits は再び push できる。
  - 成功した場合、タイムアウト時に記録した結果不明の error（同じ tag）がまだ `state.error` に残っていれば消す（他の error は消さない）。
  - どちらの場合も、ブロックはその時点で解除される。tag は既に無いため、書き込みで writer が例外を投げた場合は既存の「tag が無い場合」の規則に従う
    （同じセッションなら `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` の error を記録し、logout / reset 後なら記録しない）。誰も await していないため、reject はしない。
- 応答が永遠に来ない場合は、アプリが Entity を再取得して follow し直す（系譜が変わり、ブロックが外れる）まで push できない。
  これは意図した制限である。現行プロトコルには、「適用されたか」を自動で決める安全な方法がない。
- ブロックの記録はメモリのみで、最大 1000 件とする（古いものから忘れる）。アプリを再起動すると失われる（H7 と同じく Phase 6 で扱う）。

### pull のタイムアウト

pull は reject する（`type: "NetworkFailed"`。message は `REQUEST_TIMEOUT_ERROR_PREFIX` で始まる）。遅れた応答は無視する（従来の stale 応答と同じく適用しない）。
push 後の追従 pull がタイムアウトした場合は、追従 pull の失敗として扱う（`FOLLOW_UP_PULL_ERROR_PREFIX` の error。push 自体は成功している）。

### delete のタイムアウト

`DELETE_RESULT_UNKNOWN_ERROR_PREFIX` で始まる error（`InvalidData`）を記録し、Entity は follow したまま操作を終える。
遅れた応答はキューのタスクとして処理する。系譜が同じなら、成功時は unfollow し、失敗時は error を記録する。

### Transport 自身のタイムアウト

この扱いは engine の `requestTimeoutMs` に限られる。Transport が自分のタイムアウトで reject した場合（特に `NetworkFailed` で）、engine からは通常の送信失敗に見え、
`unreachedCommits` に入って repush で再送される（H7 の二重適用の危険）。タイムアウトは Transport ではなく `requestTimeoutMs` で設定すること。

## Consequences

- head-of-line blocking を opt-in で解消できる。既定の挙動は変わらない（Redux 経由・`createClient` 経由の既存テストは無変更で通る）。
- 「結果不明」がアプリから見える（error の prefix）。アプリはこの error を受けて再 commit してはいけない（二重適用になる）。
- 結果不明の間、その Entity は push できない。応答が来なければ follow し直すしかない。pull はできるが、サーバーが適用済みだった場合は head に二重に見える。
- 根本解決は ADR-0004（Operation ID の wire 対応とサーバー側の重複排除）である。これが実現すれば、タイムアウトした push を同じ ID で安全に再送でき、ブロックは不要になる。
- テスト: `modules/client/test/request-timeout.test.ts` と `modules/redux/test/spec/request-timeout.test.ts`（Redux 経由のオプション）。
  前者は、タイムアウト後の遅れた成功・失敗、応答前の再 push、pull を挟んだ場合、pushAndCommit の再試行、再 follow、reset 後の復元、
  pull / 追従 pull / delete のタイムアウトを扱う。
