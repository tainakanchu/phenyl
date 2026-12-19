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

「結果不明」を解消できるのは次の四つだけである。

1. 元の `transport.push` の promise が（遅れて）settle し、その結果が適用の有無を示すこと。示すのは次の二つだけである。
   - 正しい形（`PushResult`）の成功応答: `SyncTransport` の契約により「適用した」。
   - サーバーが返した error（`at: "server"` でサーバーの error type を持つ PhenylError。`PhenylRestApiClient` がエラー応答を復号して作るもの。`isServerError`）のうち、
     `detail.writeResult: "notApplied"` の印があるもの、または印が無く `InternalServer` 以外のもの: 「適用していない」（`isNotAppliedError`）。
     `"unknown"` の印があるものと、印の無い `InternalServer` は何も示さない（下記「サーバーの印と InternalServer」）。
   クライアント側で作られた失敗（`NetworkFailed`、502 / 504 の HTML 本文を JSON として読めなかった `PhenylHttpClient` の `SyntaxError`、Phenyl の応答でない本文など）や
   形の不正な成功応答は、何も示さない。タイムアウトした後では、サーバーが適用した後に応答だけが失われた可能性が高いため、これらでは結果不明を解消しない。
   （時間内の `NetworkFailed` は従来どおり送信失敗として扱い、適用済みである可能性は H7 として残る。）
2. 系譜（lineage）が変わること（follow / followAll / setSession・login / unfollow / delete / logout / reset。setSession・login は、ブロックしている結果不明の push がある user の Entity の系譜を変えない: ADR-0014）。アプリが Entity を作り直した場合にあたり、
   その後は新しい系譜の commit を扱う。
3. サーバーが応答を返し終えた（request の処理が終わった）後の pull が、送信時の versionId をそのまま返すこと（下記「pull による確認」）。
4. アプリが明示的に `resolveUnknown` を呼ぶこと（下記「明示的な出口」）。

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
- 結果を示さない遅れた応答（クライアント側で作られた失敗・形の不正な応答・結果を示さないサーバーの error）は、ブロックを残し、`unreachedCommits` にも入れない（repush で再送しない）。
  系譜が同じなら、`PUSH_RESULT_UNKNOWN_ERROR_PREFIX` の error（元の error の message を含む）を記録する。
  サーバーが応答したもの（形の不正な応答・結果を示さないサーバーの error）は、その後 pull で確認する（下記「pull による確認」）。
- follow / followAll で Entity を follow し直すと（系譜が変わりブロックが外れる）、その Entity について記録した結果不明の error も消す（書き込みの後に判定する）。
- 応答が永遠に来ない場合（またはクライアント側で作られた失敗しか来ない場合）は、アプリが `resolveUnknown` を呼ぶか、Entity を再取得して follow し直す
  （系譜が変わり、ブロックが外れる）まで push できない。応答が来ていない request はまだ適用され得るため、pull では解除しない。
  これは意図した制限である。現行プロトコルには、この場合に「適用されたか」を自動で決める安全な方法がない。
- ブロックの記録はメモリのみで、目安は 1000 件。超えたときは、もうブロックしていない記録（Entity が unfollow 済み、または系譜が変わり送った ID も commits に無い）だけを古いものから忘れる。
  まだブロックしている記録は件数を超えても忘れない（確定済み ID レジストリと同じ方針）。アプリを再起動すると失われる（H7 と同じく Phase 6 で扱う。✅ ADR-0012: 重複排除するサーバーでは、再起動後の再送は同じ ID で飛ばされる）。
  reset で Entity が消えた間（unfollow 扱い）に件数を超えると、その記録は忘れられ得る。その後に保存済みの状態を復元すると再送を防げない（まれ）。
- reset 後の復元の保護は、送った commit の ID（信頼できる Operation ID）による。ID の無い状態（旧バージョンが書いた状態、legacy ID）から送った push は
  ID を `ids = []` として記録するため、系譜が変わった後の復元は保護しない（同じ系譜の間だけブロックする）。

### サーバーの印と InternalServer

`InternalServer` は、書き込みの前の失敗（authorize の `TypeError`、DB の接続エラーでロールバックに成功した push など）にも、書き込みの後の失敗
（`PhenylEntityClient#push` のトランザクション終了やロールバックの失敗、書いてから読む DbClient の読み込みの失敗）にも返る。
`guessServerErrorType` は `Error` の派生クラス（`MongoError`、`TypeError` など）をすべて `InternalServer` にするため、型だけでは区別できない。
そこで、知っている側（サーバー）が error に印を付け、クライアントはそれを読む。印は error の `detail.writeResult` に入れる（`"notApplied" | "unknown"`）。
`detail` に追加するだけで type も message も変えないので、印を知らない旧クライアントには従来どおりに見える。`detail` は `toJSON` → JSON → `createServerError` を経ても残る。

サーバー側（`@phenyl/utils` の `markWriteResult` / `markedServerErrorJSON` / `writeResultOf`）:

- `PhenylRestApi#handleRequestData`: 実行の前に投げられたもの（request の検証、session、名前の解決、authorize、normalize、validate）は
  すべて `"notApplied"`。読み取り専用の method（find / findOne / get / getByIds / pull / runCustomQuery）の失敗も `"notApplied"`。
  それ以外の method の実行の失敗（throw、または `wrapExecution` が返した `type: "error"` の応答）は、`DefinitionExecutor#run` が
  `wrapExecution` に渡す実行のコールバック（`executeOwn`）の呼び出しを追跡して判定する:
  - 一度も呼ばれなかった（`wrapExecution` が実行前に `Forbidden` などを投げた）: `"notApplied"`。
  - 呼ばれた push / delete: 呼び出しがすべて終わるのを待ってから（まだ書き込み中の実行がある間に答えると、確認の pull がその書き込みより先に届き、
    「適用していない」と誤って判定して二重適用になるため）、どの呼び出しも push / delete で、`"notApplied"` の印付きで失敗していれば `"notApplied"`
    （ロールバックされた push を `wrapExecution` が別の `Error` に包んで投げ直した場合など。push / delete は `PhenylEntityClient` が失敗のたびに
    印を付け直すので、共有された error のインスタンスに残った古い印を信用せずに済む。印は呼び出しごとの method で判定し、push の `wrapExecution` が
    `updateById` などを呼んだ場合、その error の印は信用しない）。それ以外は `"unknown"`（実行後の素の `Error` が
    「適用していない」`BadRequest` に読まれないため）。
  - 呼ばれたそれ以外の method: 呼び出しの終わりを待たずに、すぐに `"unknown"` で答える（読み取り専用の method は `"notApplied"`）。
    クライアントが pull で確認するのは push / delete だけなので、待つ必要がない。
  - 投げられた error 自体が `"unknown"` の印を持っていれば `"unknown"`。判定の後のコールバックの呼び出し（`wrapExecution` が遅らせた実行）は
    実行せず、`"notApplied"` の error で reject する（成功を答えた後の呼び出しは拒否しない。`wrapExecution` がその reject を待たなくても
    unhandled rejection にはならない）。
  - 印は投げられた error ではなく応答の payload（`markedServerErrorJSON` が作る wire 形式の複製）に付ける。独自の `toJSON` を持つ error や、
    `detail` が plain object でない error でも JSON を経て印が残り（`detail` が object にならない場合は `detail.value` に入れる）、
    複数の request が同じ error のインスタンスを投げても、前の request の印は残らない（`createServerError` が従来どおり設定する `ok` / `at` /
    `type` / `toJSON` を除き、投げられた error は変更しない）。direct client（`PhenylRestApiDirectClient`。`ServerLogic.restApiClient`、
    `PhenylRestApi#createDirectClient`）は、payload に（列挙されない symbol で）残した元の error から、同じクラス（`instanceof` が成り立つ）で
    独自のプロパティ（`code` など）を持つ、印を付けた複製を投げる（`errorOfResponsePayload`）。HTTP 経由では payload から作った `Error` のまま。
    複製の制約: `stack` は元の値をそのまま持つ。`#private` フィールドに触れるメソッド・getter は複製では例外になり、`Error.isError` / `util.types.isNativeError` は false。`DOMException` など内部スロットを持つホストのエラーは複製できないため、payload から作った `Error` を投げる。
  - push / delete で `wrapExecution` が実行を待たずに失敗した場合、応答は実行が終わるまで返らない（タイムアウトを実装する wrapper は、
    そのタイムアウトでは応答を早められない）。それ以外の method は `wrapExecution` が失敗した時点で答える。
- `markWriteResult` は `"unknown"` の印を保ち、`"notApplied"` の印は `"unknown"` で上書きする（共有された error のインスタンスが、書き込み後の
  失敗で「適用していない」と読まれないため）。
- `PhenylEntityClient#push`: ロック取得までの失敗（`NotFound`、`Cannot acquire lock`）とロールバックに成功した失敗（検証の失敗を含む）は `"notApplied"`
  （error の型は変えない。DB のドライバの error なら `InternalServer` のまま）。ロールバックの失敗とトランザクション終了の失敗は、`InternalServer` にして `"unknown"`。
- `PhenylEntityClient#delete`: DbClient の失敗は `"unknown"`、`NotFound` は `"notApplied"`。
- VersionDiff の配信（`versionDiffPublisher`）の失敗は request を失敗にしない（同期の throw も、返した promise の reject も捕まえてログに出し、結果を返す）。
  適用済みの request が失敗に見えると、クライアントはそれが適用されたことを知れないため。

クライアント側（`@phenyl/client`）:

- `"notApplied"` の印、または印が無く `InternalServer` 以外のサーバーの error: 失敗（`failed`）。commits は残り、再び push できる。
- `"unknown"` の印: 結果不明。タイムアウトと同じくブロックする（`PUSH_RESULT_UNKNOWN_ERROR_PREFIX` / `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` の error を tag で記録し、
  commits は残し、`unreachedCommits` には入れない。pushAndCommit の操作は commit しない）。その後、下記の pull による確認をする。
- 印の無い `InternalServer`（印を付けない旧サーバー）: 結果不明として同じく扱い、pull で確認する（無条件にはブロックし続けない）。
- 形の不正な push 応答（サーバーは応答したが `PushResult` でない）も同じく結果不明としてブロックし、pull で確認する（以前は記録するだけでブロックしていなかった）。
- 判定関数として `isNotAppliedError`（「適用していない」証拠か）と `writeResultOf`（印）を公開する。`isServerError` の意味は変えない。

### pull による確認

サーバーが適用した操作は一つごとに version を一つ進める。そのため、サーバーが応答を返し終えた（request の処理が終わった）後の pull が
送信時の versionId（push の `versionId`。delete では送信時の Entity の versionId）をそのまま返せば、その request は何も適用していない。

- 時間内の結果不明（`"unknown"` の印、印の無い `InternalServer`、形の不正な応答）と、タイムアウトした request の遅れた応答のうち同じ種類のものは、
  記録を「応答済み」にして、すぐに pull（`versionId` は送信時のもの）を一回送る（Entity のキューの中。`requestTimeoutMs` があればそれに従う）。
  pull の結果はローカル状態に適用しない（確認だけ）。
  - 送信時の versionId が返った: ブロックを外し、失敗として扱う（outcome は `failed`、`state.error` にはサーバーの error、形の不正な応答なら
    「pull で適用されていないと分かった」error を tag で記録する）。commits は再び push できる。
  - 別の versionId: 結果不明のまま（outcome は `unknown`）。**他のクライアントの書き込みでも versionId は変わるため、その場合も結果不明のままになる**（安全側）。
    確認は、クライアントが push の基にした versionId がサーバーの最新だったことを前提にする。クライアントが遅れていた（送信前に他のクライアントが
    書き込んでいた）場合は、後の pull でも送信時の versionId は返らないため、`resolveUnknown` か follow し直しでしか解けない。
  - pull が失敗した: 結果不明のまま。
  - delete で pull が `NotFound`: 削除された（自分の delete とは限らないが、どちらでも Entity は無い）。unfollow し、outcome は `confirmed`。
  - delete で pull が成功した: versionId によらず削除されていない（クライアントが遅れていても確認できる）。解除し、失敗として扱う。
  - 失敗として扱う場合、outcome の error はサーバーの error の複製に `"notApplied"` の印を付けたもの（`isNotAppliedError` が true。
    形の不正な応答の場合はクライアントの `InvalidData` の error で、`isNotAppliedError` は false）。
- その後にアプリが呼んだその Entity の pull でも同じ判定をする（pull を送った時点で「応答済み」だった記録だけ。送信時の versionId が返れば記録を外し、
  delete の記録で `NotFound` なら unfollow して pull は resolve する）。解除したら、その Entity について記録した結果不明の error も消す。
- **応答がまだ来ていない（タイムアウトしただけの）request は pull では解除しない**。その後にサーバーに届いて適用され得るため。
- 応答が届いた時点で系譜が変わっていた request は、その場では確認しない（記録は残り、後の pull で確認され得る）。

### 明示的な出口: resolveUnknown

`client.resolveUnknown({ entityName, id }, "retry" | "discard")`（Redux: `actions.resolveUnknown(...)` = `phenyl/resolveUnknown`、React: `useResolveUnknown`）。
Entity のキューで実行する。

- `"retry"`: その Entity の結果不明の記録をすべて外し、その Entity についての結果不明の error を消す。commits は残り、再び push できる
  （アプリは二重適用の危険を受け入れる）。
- `"discard"`: 同じく外した上で、それらの push が送った commits を除き（Operation ID で。送ったすべての操作の ID が信頼できる ID でない場合（legacy ID が混ざる場合を含む）は、同じ系譜なら先頭から送った数だけ）、Entity を pull する
  （pull が失敗すれば `pull` と同じく reject する。commits は除いたまま）。アプリはそれらが適用されない可能性を受け入れる。
- 結果不明の記録があれば、どちらも系譜を新しくする（記録が無ければ error を消すだけで、系譜は変えず pull もしない）。応答がまだ来ていない request の遅れた成功は古い系譜の応答として扱われ、送った ID を確定済みとして記録し追いつきの pull をする
  （`"retry"` の後に commits が残っていても、次の push はそれを ID で除いて pull する。再送しない）。
- ブロックの記録はプロセス内のメモリにだけある。アプリを再起動すると失われ、ブロックも外れる（H7 と同じく Phase 6 で扱う。✅ ADR-0012: 重複排除するサーバーでは、その後の再送は同じ ID で飛ばされる。証明のある engine は結果不明の push を次の push で再送して確定する）。

### delete の結果不明

delete は冪等なので、結果不明の delete で push を無期限に止める必要はない。結果不明の間はその系譜の push を拒否するが、
pull による確認（`NotFound` → 削除された → unfollow。Entity がある → versionId によらず削除されていない → 解除して失敗）、`resolveUnknown`、follow し直しのいずれかで解ける。

### 限界

- 独自の DbClient・独自の定義が、適用後に印を付けずに、execute の外（authorize / validate など）で投げた場合は「適用していない」と扱われる。
  execute の中で投げた印の無い error は `"unknown"` になる。
- `wrapExecution` が実行を呼んだ後の、適用していない失敗（実行の結果を見てから `Forbidden` を投げたなど）は `"unknown"` になる。
  pull による確認は、**クライアントが push の基にした versionId がサーバーの最新だった場合にだけ**解除できる。クライアントが遅れていた
  （他のクライアントが先に書き込んでいた）場合、pull は送信時の versionId を返せないため確認できず、`resolveUnknown` か follow し直しでしか解けない。
- 確認の pull は読み取りなので、DbClient が読み取りをセカンダリに送る設定（mongodb の `readPreference` が `secondary` など）では、
  pull が古いデータ（送信時の versionId）を返し、適用済みの push を「適用していない」と判定し得る（二重適用）。確認にはプライマリから読む設定で使うこと。
- 形の不正な（`PushResult` でない）成功応答を「サーバーが応答し終えた」とみなして pull で確認するのは、その本文をサーバー（の request 処理）が返した場合にだけ正しい。
  途中の proxy 等が、サーバーの処理中に成功ステータスで別の本文を返した場合は、確認の pull の後に適用され得る（まれ。HTML などの読めない本文はクライアント側の失敗として扱い、確認しない）。
- `isNotAppliedError` / `writeResultOf` は outcome の error に使う。`state.error` は `{ type, at, message, actionTag }` だけを持つため印は残らない
  （`state.error` に記録されたサーバーの error は、push / delete については常に「適用していない」）。
- login は、サーバーがログインした後に結果の書き込みを組み立てられなかった場合も `confirmed`（`followUpError` 付き。`state.error` にも記録）とする（push と同じ）。

### pull のタイムアウト

pull は reject する（`type: "NetworkFailed"`。message は `REQUEST_TIMEOUT_ERROR_PREFIX` で始まる）。遅れた応答は無視する（従来の stale 応答と同じく適用しない）。
push 後の追従 pull がタイムアウトした場合は、追従 pull の失敗として扱う（`FOLLOW_UP_PULL_ERROR_PREFIX` の error。push 自体は成功している）。

### delete のタイムアウト

`DELETE_RESULT_UNKNOWN_ERROR_PREFIX` で始まる error（`InvalidData`）を記録し、Entity は follow したまま操作を終える。
結果が分かる（成功応答、またはサーバーの error）まで、その系譜（generation）の push / commitAndPush / pushAndCommit / repush は送信せず、
同じ prefix の error を記録する（サーバーが削除していれば push は無意味であり、NotFound を待つより先に止める）。
遅れた応答はキューのタスクとして処理する。クライアント側で作られた失敗・結果を示さないサーバーの error では結果不明のまま（ブロックは続く。同じ prefix の error を記録する。
follow していない Entity の delete でも、系譜が変わっていなければ記録する。時間内の失敗と同じ）。結果を示さないサーバーの error の場合は、その後 pull で確認する（上記）。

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
  結果を示さないサーバーの error（`"unknown"` の印、印の無い `InternalServer`）と形の不正な応答で失敗した push / delete を結果不明として扱うこと
  （pull で確認する。上記「サーバーの印と InternalServer」）を除いて変わらない。新しいサーバーと組み合わせれば、既定の経路でブロックするのは
  サーバーが `"unknown"` と印を付けた場合（実行の後の失敗）に限られ、その pull で送信時の versionId が返れば解ける。クライアントが遅れていた場合は
  `resolveUnknown` か follow し直しが必要になる。
- 「結果不明」がアプリから見える（error の prefix）。アプリはこの error を受けて再 commit してはいけない（二重適用になる）。
- 結果不明の間、その Entity は push できない。結果を示す応答も pull による確認も無ければ、`resolveUnknown` か follow し直しで解く（クライアント側の遅れた失敗でも解除しない。安全側に倒す）。pull はできるが、サーバーが適用済みだった場合は head に二重に見える。
- 根本解決は ADR-0004（Operation ID の wire 対応とサーバー側の重複排除）である。これが実現すれば、タイムアウトした push を同じ ID で安全に再送でき、ブロックは不要になる。
- テスト: `modules/client/test/request-timeout.test.ts` と `modules/redux/test/spec/request-timeout.test.ts`（Redux 経由のオプション）。
  前者は、タイムアウト後の遅れた成功・サーバーの error・クライアント側の失敗（`SyntaxError` / `NetworkFailed` / Phenyl でない本文）・形の不正な応答、
  応答前の再 push、pull を挟んだ場合、pushAndCommit の再試行、再 follow、reset 後の復元、pull / 追従 pull / delete のタイムアウト、
  delete の結果不明による push の拒否、delete の系譜規則、解消済みの結果不明 error の消去、error の判定関数を扱う。
  `modules/client/test/unknown-pushes.test.ts` は記録の上限（ブロック中の記録を忘れない）を、
  `modules/memory-db/test/push-lock.test.ts` / `modules/mongodb/test/push-lock.test.ts` はロック待ちと NotFound の区別を扱う。
  filter の不一致を NotFound で返す DbClient と、`detail.writeResult` の印は memory-db の方だけが扱う。
  REST 層の印と VersionDiff の配信の失敗は `modules/rest-api/test/write-result.test.ts`、印の wire の往復は `modules/utils/test/write-result.test.ts`、
  印の読み取り・pull による確認・`resolveUnknown`・follow による error の消去は `modules/client/test/write-result.test.ts`、
  Redux の `phenyl/resolveUnknown` は `modules/redux/test/spec/request-timeout.test.ts`、`useResolveUnknown` は `modules/react/test/network-hooks.test.tsx` が扱う。
  `InternalServer` の扱いと Entity ごとの tag は `request-timeout.test.ts` の `InternalServer: ...` と `stale result-unknown errors with several blockers (N2)` で扱う。
