# ADR-0015: 競合の分類と通知

- Status: Implemented（Phase 6）
- Date: 2026-12-19
- Related: ADR-0002（純粋な sync-core）、ADR-0003（古い応答の扱い）、ADR-0009（結果不明の push / delete）、ADR-0011（Redux-backed client）、
  ADR-0012（Operation ID による重複排除）、ADR-0014（永続化）

## Context

当初の要求（§5.4）は、同期で起きる事象を次のように区別し、すべてを Last Write Wins で片付けないことである:

- (a) 自動で rebase できる変更
- (b) 同じプロパティへの競合
- (c) 削除済み Entity への変更
- (d) Authorization による拒否
- (e) Validation による拒否
- (f) 結果不明の操作

現行のプロトコルでは、サーバーは push された操作を**最新版の上に適用する**（サーバー側 rebase。`versionId` による競合検出はしない）。
push 応答の `operations`（masterOps）は、push の base から最新版までの他者の操作である。クライアントは pull / push の結果の上に
未送信の commits を載せ直す（sync-core）。つまり (a) と (b) は現状すでに「サーバーの受信順」で解決されていて、区別されていないのは
**それをアプリに伝える手段**だった。(c)〜(f) は `state.error`（一つの枠）、`*WithOutcome` の outcome、`isFollowUpPullError` などの
述語で個別に読めたが、Entity ごとの構造化された分類はなかった。

## Decision

### 通知であって解決ではない

ライブラリは勝者を決めない。サーバーの受信順（push は他者の操作の後に適用される）がそのまま結果であり、ライブラリは
「自分の操作が他者の並行な操作と同じパスに触れた」ことを**通知**するだけである。どう扱うか（そのままにする・ローカルを捨てる・
修正の commit をする）はアプリが選ぶ。LWW のような自動解決を入れない理由:

- サーバー側 rebase の意味（受信順）を変えずに済む。ワイヤプロトコル・Redux の action・LocalState の形は変えない。
- 「同じパス」は意味上の競合の必要条件でしかない（`$inc` 同士は可換、別パスでも意味上は衝突しうる）。ライブラリが判定できるのは
  パスの重なりまでで、解決方針はドメインに依存する。
- 自動解決は失われた変更を見えなくする。通知なら、アプリは差分を見せて利用者に選ばせられる。

### 分類（`SyncConflictKind` と `rebased`）

| §5.4 | 種類 | 検出 |
|---|---|---|
| (a) | `rebased`（通知のみ。競合として保持しない） | 他者の操作とローカルの操作が重ならない |
| (b) | `samePath`（`paths`） | 他者の操作とローカルの操作の変更パスが重なる（下記） |
| (c) | `deleted` | 追従中の Entity の push / pull / delete に、サーバーが NotFound を返した |
| (d) | `unauthorized`（`reason`） | Unauthorized → `"unauthenticated"`、Forbidden → `"forbidden"` |
| (e) | `invalid` | メッセージが `"Validation Failed."` で始まるサーバーエラー（型を問わない）、またはその他の BadRequest |
| (f) | `unknown`（`reason`） | 結果不明の push / delete（ADR-0009）、push 結果の書き込み不明、push 後の pull の失敗、pull のタイムアウト |

エラーの分類（`classifySyncFailure`）は既存の述語とエラーの型だけを使い、この順で判定する: 結果不明 → Validation → NotFound →
Unauthorized / Forbidden → その他の BadRequest → それ以外は競合ではない（NetworkFailed は再送の対象で、競合ではない）。
`at: "server"` でないエラーは型で分類しない（クライアントが作ったエラーはサーバーについて何も示さない）。
`authorize` が false を返したときサーバーは Unauthorized（"Authorization Required."）を返すので、セッション切れと権限不足は
ワイヤ上で区別できない。権限不足を区別したいアプリは、定義から Forbidden を投げる。

### 変更パスと重なり（sync-core、純関数）

- `changedPaths(op)`: sp2 の全 16 演算子（`allUpdateOperators`。それ以外の `$` キー、例えばクエリの `$and` は何も変えない。
  配列の operand も無視）。演算子なしは `$set`。`$rename` は元のパスと改名先の両方。sp2 の改名先は同じ親の下の**文字どおりのキー**
  （パスではない）なので、`{ "a.b": "x.y" }` の改名先は `a` のキー `"x.y"`。
  パスは `parseDocumentPath` でセグメントに分けて正規化する（`a[0].b` と `a.0.b` は同じ。数字でない添字 `a[x]` は何も変えない）。
  出力はドット記法で、セグメント中の `.`・`\`・`[`・`]` はバックスラッシュでエスケープする（`a\.b` は一つのキー `"a.b"`。`a.x\.y`。
  改名先 `"c[0]"` は添字ではなくキーなので `a.c\[0\]` で、`a.c` とは重ならない）。`a[` のような壊れた括弧（`a[0`・`a[0]b`・`a]` も）や、
  読むと例外を投げる operand（getter・Proxy）は何も変えない（他の operand のパスは残る。例外は投げない）。
- `pathsOverlap`: 同じパスか、セグメント単位の接頭辞（`a.b` と `a.b.c` は重なる、`a.bc` とは重ならない）。
- `overlappingPaths(local, remote)`: 両側の重なったパス。空なら両者は可換（property test: どちらの順で適用しても同じ文書）。

### 自分の操作のエコーを除く

サーバーから来る「他者の操作」には、自分の操作が混ざることがある: 古くなった push の後の pull（自分の push を含む）、送信中の
push の VersionDiff、結果不明の push の後の pull、適用済みかもしれない操作を再送した push の masterOps。同じフィールドを
二度編集しただけで競合と報告しないよう、`removeOwnOperations` で自分の操作を除く。自分の操作は、サーバーが一つのクライアントの
操作を送信順に適用することを使って順序つき部分列として除き、VersionDiff の 1 操作が自分の操作をまとめたもの
（`mergeUpdateOperations`）ならそれも除く。比較は正規化した JSON コピーで行う。

比較は値によるので、他者の操作が自分の操作と同じ（両方が同じフィールドに `$inc {n: 1}`）と自分のものとして除かれ、報告されない。
そのため除去は、応答が自分の操作を本当に含みうる経路だけで行う:

- push 応答の masterOps は「push の base から push の直前まで」の操作である（`Versioning.createPushCommandResult`）。base は
  クライアントが最後に追いついた版で、適用済みと分かっている自分の操作はすべて含むので、通常の push では masterOps に自分の操作は
  無い。**通常経路では除去しない**（同じ `$inc` 同士も `samePath` として報告される）。
- 例外は、base より後に適用済みかもしれない操作を再送する push だけ: 結果不明の push がある Entity の push（重複排除する
  サーバーでは重複があれば応答は Entity 全体で判定しないが、重複排除しないノードは二度適用する）、`resolveUnknown(entity, "retry")`
  の後の push（確定するまで）、確定済み commit を除いた後の追いつき pull が失敗した push（除いた確定済みの操作）。このときだけ
  送った操作（後者は確定済みの操作）を除く。
- pull・VersionDiff・古くなった push の後の pull は送った操作を含みうるので、送信中・結果不明・確定済みで commits に残る（F1）
  自分の操作を除く。この範囲では、自分の操作と同じ他者の操作は報告されない。
- 重複排除しないサーバーで、失敗と見なした（NetworkFailed など）が実は適用されていた push を再送すると、エコーは他者の操作として
  `samePath` と報告される（その操作は二度適用されている、H7）。

engine が「自分の操作」とするもの: 送信中の push、結果不明の push、確定済みだが commits に残っているもの（F1）。push は
先頭の commit から送り、送信中・ブロック中はその lineage で commit が取り除かれないので、送った commits は先頭部分である。
古い lineage のもの（再 follow で残った commits）は信頼できる ID で見つける。

### どこで検出するか（engine）

| 経路 | ローカル | サーバーの操作 | source |
|---|---|---|---|
| push 応答（通常経路） | 送った操作 + 送信中に積まれた commits | 応答の `operations`（masterOps） | `push` |
| push 応答（古い応答の後の pull） | 送った操作 + 残っている commits | pull の `operations` | `push` |
| pull | すべての commits（送信済みで結果不明のものを含む） | pull の `operations` | `pull` |
| VersionDiff（`patch`） | すべての commits（送信中の push のものを含む）と送信中の `pushAndCommit` の操作 | diff の `operation` | `patch` |

送った操作は、サーバーが他者の操作の後に適用した（または適用する）ので比較に含める。重なりに**まだ push していない commits** が
関わるときは `keepLocal` / `discardLocal` を勧め、送った操作だけのとき（サーバーが既に他者の後に適用した）は `dismiss` だけを勧める。

全体の Entity を返す応答（`hasEntity: 1`、`pulled` の無い pull）には操作が無いので判定しない（origin の差分から推測しない）。
engine は既に観測している結果を分類するだけで、同期のロジックは増やさない。通知のために request・書き込み・action を増やさない。

### 通知 API と保持

- `client.onSyncEvent(listener)`: すべての事象（競合と `rebased`）。種類・Entity・tag・`paths`・`reason`・整形したエラー
  （`type` / `at` / `message` / `writeResult` だけ。stack と `detail` は含めない）・推奨する解決（`resolutions`）。
  pull の失敗には pull 側の解決を勧める（`unauthorized`: `reauthenticate` → `pull`、forbidden なら `unfollow`。`invalid`: `pull`）。
  pull の失敗の `unauthorized` / `invalid` は、その Entity の pull が成功すると消える。
- 失敗の競合は追従中の Entity についてだけ保持する（追従していない Entity の delete の失敗などは、消す契機が無いので保持しない。
  `state.error` には従来どおり記録する）。
- `client.getConflicts(entityName?, id?)` / `subscribeConflicts(listener)`: 現在の競合。Entity と種類ごとに最新の一つ。
  ただし `unauthorized` / `invalid` / `unknown` は側ごと（pull の側と、push / delete の側）に一つ: 拒否された pull が拒否された
  push の競合（とその解決の候補）を上書きせず、その後に pull が成功しても、拒否された commits が残る間は push の側の競合は消えない。
  変わるまで同じ凍結した配列を返す（`useSyncExternalStore` 用）。`dismissConflict(entity, kind?)` で消す。
- 事象は、それに対応する LocalState の書き込みの**直後**に配る（engine が書き込みを計算する間はキューに積み、書き込みの後に
  flush）。listener が読む LocalState は事象と一致し、listener が始めた操作が engine の読み取りと書き込みの間に入らない。
  listener の例外は報告され（既定は `console.error`、`onSyncListenerError` で変更）、操作は続く。
- `state.error` の一つの枠の意味は変えない（同じエラーは従来どおり記録される）。

**保持はメモリだけで、LocalState には入れない。** 理由:

- 競合は観測した応答から導いた通知で、再起動後に同じ事象は再現できない（`unknown` のブロック自体がメモリ上の記録、ADR-0009）。
  永続化すると、再起動後の実際の状態と合わない通知が残る。
- LocalState・Redux の action を変えないので、互換性テスト（golden・3 経路の差分テスト）がそのまま成り立つ。
  `phenyl/conflict` のような action は作らない（Redux DevTools に事象を流したいアプリは `onSyncEvent` で dispatch すればよい）。
- 再起動後に必要な情報（未送信の commits、`unreachedCommits`）は既に永続化されている（ADR-0014）。

競合が消える時: 種類ごとに「もう成り立たない」と engine が分かった時（push が確定 → 失敗の競合と、まだ push していない commits についての
`samePath`（`keepLocal` を勧めるもの。その push が送った）、pull が成功 → `deleted` と
pull で解消する `unknown`、ブロックが解けた → 結果不明の `unknown`）、Entity の lineage が更新された時（follow・unfollow・
delete・`resolveUnknown`・logout・reset）、`dismissConflict`。サーバーが既に適用した push についての `samePath` は通知なので、確定した push では消えない。
listener の例外の報告先は `onSyncListenerError`（`createClient` / `createRedux` / `SyncEngine` のオプション）。

### 解決の補助（アプリが明示的に呼ぶ）

既存の操作の組み合わせで、新しい action は作らない（両 front-end で同じ）:

| 補助 | 意味 |
|---|---|
| `keepLocal(entity)` | commits をそのまま push する。サーバーは他者の操作の後に適用する（何もマージしない）。`samePath` は push が確定した時に消える（失敗・拒否なら残る） |
| `discardLocal(entity)` | ローカルの commits を捨てて、サーバーの状態を取る: 確定済みの origin / versionId で follow し直し（lineage を更新するので、競合・結果不明のブロック・`unreachedCommits` の項目も消える。送信中の応答は古い lineage のものとして扱われる）、pull する。結果不明の push はサーバーで適用されているかもしれない。`deleted` には使わない（pull が NotFound）: unfollow する |
| `retryPush(entity, { acceptDoubleApply? })` | 失敗の競合を消して push し直す（再ログイン後など）。結果不明の push / delete があるときは、既定では暗黙に諦めない: サーバーが重複排除を証明済みなら安全な再送として送り（ADR-0012）、そうでなければ push は拒否され（outcome `unknown`）、`unknown` の競合は残る。`acceptDoubleApply: true` のときだけ先に `resolveUnknown(entity, "retry")` を呼ぶ（重複排除しないサーバーでは二重適用されうる、ADR-0009） |
| `resolveUnknown` / `pull` / `unfollow` / `dismissConflict` | 既存 |

React では `useConflicts(entityName?, id?)`。

## Consequences

- 追加のみ: ワイヤプロトコル・Redux の action・LocalState の形・`state.error`・outcome は変わらない。
- 通知はプロセスをまたがない。再起動直後の未送信 commits については、次の push / pull で改めて検出される。
- `samePath` はパスの重なりであって意味上の競合ではない（`$inc` 同士（同じ値の `$inc` 同士も）、配列への `$push` 同士も報告される）。
  ただし pull・VersionDiff では、送信済みの自分の操作と同じ他者の操作はエコーとして除かれ報告されない。
  逆に、全体の Entity を返す応答では検出しない。
- 古い push 応答の後の pull で他者の操作が見えるのは、その pull が持ってきた範囲だけ。その間に VersionDiff で適用された他者の
  操作は `patch` の時点で（送信中の push の commits とも）比較される。
- 確定した push は、まだ push していない commits についての `samePath` を消す。`push({ until })` で一部だけ送った場合、残りの commits に
  ついての通知も消える（次の push・pull で改めて検出される）。
- `catchUpAfterDiscardedPush`（再 follow で破棄した成功応答の追いつき pull）と、確定済み commit を除いた後の pull は分類しない（lineage が
  変わった後・自分の確定済みの操作だけを扱うため）。push 後の処理の想定外の例外（`state.error` に記録されるもの）も分類しない。
- 自分の操作の除去は同一の操作の比較による。サーバーが操作を書き換える（定義の normalize など）と、エコーが他者の操作に
  見え、`samePath` が過剰に報告されうる（解決は通知を消すだけで、データは変わらない）。
