# ADR-0012: Operation ID を wire に載せ、サーバーで push を重複排除する

- Status: Implemented（Phase 6）
- Date: 2026-12-18（同日、レビュー指摘 F1〜F5 を反映して改訂）
- Related: ADR-0004（本 ADR が置き換える）、ADR-0007、ADR-0009
- Supersedes: ADR-0004 の「Phase 6 のプロトコル拡張（案）」

## Context

ADR-0004 は、現行プロトコルでは操作の同一性が分からず、サーバーで保存された後に応答が失われた push（H7）の再送が二重適用になることを記録し、
解決を Phase 6 のプロトコル拡張とした。ADR-0007 でクライアントは commit ごとの Operation ID（`LocalEntityInfo.commitIds`）を LocalState に持つようになり、
ADR-0009 は「結果不明」の push をブロックして再送しないことで二重適用を避けた（その代わり、結果が分かるまで Entity の push が止まる）。
確定済み ID レジストリと結果不明の記録はメモリのみのため、アプリを再起動すると守れない。

## Decision

### Wire（追加のみ）

- `PushCommand.operationIds?: string[]`: `operations` と同じ長さ・順序の ID。各 ID は 1〜128 文字の文字列で、コマンド内で一意。
- `PushCommandResult`（両方の形）に、`operationIds` を受け取ったサーバーだけが次を付ける:
  - `appliedOperationIds: string[]`: この request が適用した操作の ID。
  - `duplicateOperationIds: string[]`: 既に適用済みとして飛ばした操作の ID（コマンドの先頭部分）。
- 保存形式: `_PhenylMeta.versions[]` の要素に `opId?: string`（push した操作の ID。送られたときだけ）。読み手は未知のフィールドを無視する。
- `operationIds` の無い push は従来と完全に同じ（応答にも保存形式にも新しいフィールドは出ない。golden テストで固定）。

### サーバー（`PhenylEntityClient#push`）

1. 検証（ロックの前）: 配列でない・長さが違う・空文字列・129 文字以上・重複は `BadRequest`（`detail.writeResult: "notApplied"`）。
   REST 層の request 検証（`assertValidPushCommand`）も同じ検査をする。
2. ロックを取り、**ロックで得た Entity のスナップショット**の `versions` で判定する（それ以前の読み込みは使わない。ロック中は他の push が ID を記録できない）。
   - 記録済みの ID が無い: 従来どおり全部を適用する。
   - 記録済みの ID がコマンドの**先頭部分**で、記録の順序もコマンドと同じで、各 ID の記録した操作（`op`）が送られた操作の `JSON.stringify` と一致する:
     先頭部分を飛ばし、残り（後ろ）だけを適用する（残りが 1 つならロック解放と同じ書き込み、複数なら操作ごと。残りが無ければロック解放だけ）。
   - それ以外（新しい操作の後に記録済みの ID がある、順序が違う、同じ ID で別の操作）: 何も適用せず `BadRequest` で拒否し、`detail.writeResult: "unknown"` の印を付ける。
     「この request は何も適用していない」が、「その操作がサーバーに無い」ことは示さないため、印だけで「適用されていない」とは読ませない。
     クライアント（ADR-0009）は結果不明として pull で確かめる。拒否は version を増やさないので、base が最新なら pull が送信時の versionId を返し、
     push は `failed` になる（commits は残る。同じ ID の並びで再送すれば再び拒否されるので、二重適用も消失も起きないが、ID を揃え直すまで送れない）。
     この拒否から自動で抜ける経路は無い。pull で `failed` と確かめた後は結果不明の記録が残らないので、`resolveUnknown(..., "discard")` は何も捨てない。
     出口は、Entity を follow し直す（commits を捨てる）か、`operationIdDedup: "off"` で作り直したクライアントで送る（ID を送らない。
     従来どおり適用する＝二重適用を受け入れる）。pull が別の versionId を見て結果不明のまま残った場合は `resolveUnknown(..., "discard")` でも抜けられる。
3. 窓（versions は直近 100 件。`$slice: -100` でだけ切り捨てる）: 一度も version が切り捨てられていない（version が 100 件未満、
   または 100 件で最初の version が作成時の `op: ""`）なら、記録された ID はすべて残っているので、ID が無いことはそれで示せる
   （100 件未満なら最初の version が作成時のものでなくてもよい。例: version 管理以前に保存された Entity）。
   切り捨てられたかもしれない後は、送信時の `versionId` が残っている version に無い（null を含む）push を、
   何も適用せず `"unknown"` の印の `BadRequest` で拒否する。既定の validator はこの base を既に拒否する（Too many diffs）ので、届くのは寛容な独自 validator の場合だけ。
4. 結果: 何かを飛ばした場合は `hasEntity: 1`（`_PhenylMeta` を除いた Entity 全体）を返す。差分（master の操作 + 送った操作）を返すと、
   クライアントは飛ばした操作も自分の commit として origin に適用し、ローカルで二重になるため。飛ばしていなければ従来どおり差分を返す（D12 の中間 `prevVersionId` も従来どおり）。
5. 全部を飛ばした push（何も適用していない）は VersionDiff を配信しない（その version は適用した request が配信済み）。一部を飛ばした push は従来どおり配信する。
6. **ID を応答に載せるか（`PhenylRestApi` の `respondWithOperationIds`。既定 `true`）**: `false`（記録モード）でも ID の記録と重複排除は同じに行うが、
   push の応答から `appliedOperationIds` / `duplicateOperationIds` を取り除く（VersionDiff の判定は取り除く前の結果で行う。何かを飛ばした応答は
   `hasEntity: 1` のまま）。クライアントは証明を得ないので、結果不明の push を再送しない。H7・再起動後の再送は ID 付きで届き、新ノードでは重複排除される。
   重複排除しないノード（ADR-0012 以前の版）が応答し得る間は `false` にする（下の「ローリングデプロイ」）。

### クライアント（`@phenyl/client` の `SyncEngine`。Redux はこれを共有）

- `operationIdDedup: "auto" | "on" | "off"`（`createClient` / `createRedux` / `createMiddleware` / `SyncEngineOptions`。既定 `"auto"`）。
- **送る条件（push ごとに全部か無しか）**: 送るすべての操作が信頼できる ID（legacy ID でない）を持ち、ID が一意で 128 文字以下で、
  どの ID も確定済み ID レジストリに無い（確定済みの commit は送る前に除くので、残っていれば ID と操作がずれている）こと。
  さらに `"auto"` では、既定の生成器が Web Crypto（`crypto.randomUUID` か `getRandomValues`）を使えること（`Math.random` の fallback だけなら送らない）、
  `createOperationId` を指定していないこと。`Math.random` の fallback が作った ID には `weak-` の接頭辞を付け、`"auto"` では送らない
  （fallback の時代に永続化された LocalState を、Web Crypto のある環境で読み込んだ場合も）。
  `"on"` は独自の生成器・Web Crypto の無い環境（`weak-` の ID）でも送る（クライアント間で ID が衝突しないことはアプリが保証する。
  別のクライアントの同じ操作と衝突するとサーバーは操作を飛ばし、黙って消失する。別の操作と衝突すると拒否が続き、その commits は送れなくなる）。`"off"` は送らない（ADR-0012 以前と同じ）。
  legacy ID を送らないのは、公開 `LocalStateUpdater.commit` の出力を 2 回 dispatch すると同じ legacy ID の commit が 2 つでき、サーバーが片方を飛ばすため。
  pushAndCommit の操作は自分の ID（push のたびに生成）で送る。
- **能力の証明**: Engine ごとに、`operationIds` を送った push の成功応答に、送った ID と一致する `duplicateOperationIds` + `appliedOperationIds` があれば
  「このサーバーは重複排除する」と記録し、無ければ（古いサーバー、ローリングデプロイ中の古いノード）取り消す。ID を送ること自体は古いサーバーにも無害で、
  証明に依存するのは次の再送だけ。
- **結果不明の push の再送**: 証明があるとき、結果不明の push（タイムアウト、`"unknown"` の印・印の無い `InternalServer`、形の不正な応答。ADR-0009）は
  その Entity の次の push（push / commitAndPush / pushAndCommit / repush、`resolveUnknown("retry")` の後の push を含む）を止めない。
  次の push はいつもどおり commits を先頭から送るので、結果不明の push の commit を同じ ID で再送する。ただし再送してよいのは、次をすべて満たす場合だけ:
  - 結果不明の push が ID を wire に載せて送られ、**送った時点で証明があった**（証明の前・取り消しの後に送った push は、ID を記録しないサーバーに
    届いたかもしれない。後の push で証明を得ても、再送すると二重適用し得る）。
  - 送った操作がすべて信頼できる ID を持ち、commits の外の操作（pushAndCommit の操作）を含まず、その ID がすべて今回の push に含まれる。
  - 今回の push の base（`versionId`）が、結果不明の push の base と**同じ**（その Entity の versionId がその後動いていない）。
    残っている base より後の version はすべて窓の中にある（直近 100 件を残すため）ので、サーバーは適用済みなら ID を見つけ、base が切り捨てられていれば拒否する。
    pull などで versionId が進んだ後は、結果不明の push の version が切り捨てられ新しい base だけが残っている（再適用される）ことがあり得るので、再送しない。
  それ以外（delete の結果不明、ID 無しや証明の前に送った push、pushAndCommit、versionId が動いた Entity）は従来どおり止める
  （出口は ADR-0009 と同じ: 応答の到着、pull による確認、`resolveUnknown`、follow し直し）。
  - 再送の**成功応答**で、送った ID がすべて `appliedOperationIds` か `duplicateOperationIds` にあれば、その結果不明の push は解消する（適用はちょうど 1 回）。
    その push 自身の遅れた応答は、以後無視する（error も記録しない）。
  - 再送の成功応答に ID が無い場合も、その結果不明の push は解消する（証明は取り消す）。記録モードのノードが応答したなら適用はちょうど 1 回
    （記録モードから ID を載せる設定へ切り替える途中に起こる）。重複排除しない旧ノードが応答したなら、操作は少なくとも 1 回、二重に適用されたかもしれない。commits は確定して二度と送られないので、止め続けても守るものが無く、versionId が動いたため pull でも確かめられない
    （止めると `resolveUnknown` まで Entity が止まる）。この場合は記録モードの手順（下の「ローリングデプロイ」）で防ぐ。
  - 再送の **error** は（`"notApplied"` の印があっても）結果不明を解消しない。その request が何も適用しなかったことしか示さないため。結果不明の記録は残り、次の push でまた再送する。
  - 元の request への `"notApplied"` の error は従来どおり「適用されていない」。
  - 自動の再試行（タイマー）は入れない。再送は次の push（アプリの操作）で行う。
- **sync-core**: 変更なし。`hasEntity: 1` の応答は従来どおり `origin = entity` とし、送った commit（先頭部分）を ID で除く。stale の場合は ID で除いて pull する。
- **再起動**: 確定済み ID レジストリと結果不明の記録はメモリのみだが、信頼できる `commitIds` は LocalState に永続化される。再起動後に残った commit を push すると
  同じ ID で送られ、重複排除するサーバーが飛ばす（能力の証明はこの場合に不要: ID は常に送り、応答はいつもどおり処理する）。H7（NetworkFailed → repush）も同じ。

### 互換性

| クライアント \ サーバー | 旧サーバー（`operationIds` を無視） | 新サーバー |
| --- | --- | --- |
| 旧クライアント・v4.2.0 Redux middleware（ID を送らない） | 従来どおり | 従来どおり（応答・保存形式とも変化なし） |
| 新クライアント（`"off"`） | 従来どおり | 従来どおり |
| 新クライアント（`"auto"`） | ID を送るが応答に `appliedOperationIds` が無い → 証明なし。自動の再送なし、結果不明は従来どおりブロック。H7 は従来どおり二重適用し得る | 重複排除。H7・結果不明・再起動後の再送がちょうど 1 回 |
| 新クライアント（`"auto"`）→ 記録モードの新サーバー（`respondWithOperationIds: false`） | — | 証明なし（結果不明は従来どおりブロック）。H7・再起動後の再送は重複排除される |
| 新クライアント → 新旧ノード混在（記録モード） | 旧ノード: 従来どおり | 新ノード: 記録モードの行と同じ。証明が無いので、再送が旧ノードに届くことは無い |
| 新クライアント → 新旧ノード混在（ID を応答に載せる。**非推奨**） | — | 新ノードで得た証明の後の再送が旧ノードに届くと二重適用する（その応答で証明は取り消され、結果不明は解消する）。旧ノードに届いて結果不明になった push は、証明の前に送ったものなら再送しない |

**ローリングデプロイ**（ADR-0012 以前の版から）: (1) すべてのノードを `respondWithOperationIds: false` で新しい版にする。
(2) 旧ノードが残っていないことを確かめてから、`true`（既定）に切り替える（ノードごとに順に切り替えてよい: 記録は (1) から全ノードで行われている）。
ロールバックは逆順（`false` に戻してから旧版へ）。新規のデプロイや、全ノードを一度に入れ替える場合は既定（`true`）のままでよい。

**ADR-0012 以前の版へのロールバック**（単一ノード・一斉入れ替えでも）: 証明はクライアントのメモリにあり、ID を送った push の**成功応答**に ID が無いときにだけ取り消される
（error・タイムアウトでは取り消されない。`false` に戻しても、その後に push が成功していないクライアントは証明を持ったまま）。
証明を持ったクライアントが旧版のサーバーに送った push が結果不明になると、止まらずに次の push で再送され、旧版は ID を見ないので二重適用し得る
（その再送の応答で証明は取り消されるが、適用は済んでいる）。
ロールバックしたら**クライアントを再起動する**（アプリの再読み込み。証明と結果不明の記録はメモリのみなので消える）か、`operationIdDedup: "off"` で作り直す。
以後は証明が無いので結果不明の push は従来どおり止まる。ロールバック前に送って結果不明のまま残った commit は、再起動後の push で ID 付きで再送され、
旧版では ADR-0012 以前と同じく二重適用し得る（ロールバックでは防げない）。
既定を `true` にしたのは、単一ノード・一斉入れ替えが多く、その場合に結果不明の push を止めずに済むため。記録モードを既定にすると安全側だが、
明示的に切り替えない限り結果不明の push の再送が使われない。

## Consequences

- H7（応答消失後の repush）は、新サーバーと `"auto"` のクライアントの組み合わせで解消する。アプリの再起動をまたいでも同じ（永続化された信頼できる ID による）。
- 証明のあるクライアントは、結果不明の push で Entity を止めずに済む（次の push が解消する）。
- 限界:
  - **窓**: 重複排除は保存されている直近 100 件の version の `opId` で判定する。送信時の base が窓にあっても、base より前に適用されて切り捨てられた操作は
    見つからない。結果不明の push の再送は同じ base からだけ行う（上記）ので当たらないが、H7（NetworkFailed → repush）と再起動後の再送は base を問わず送るため、
    応答が失われた後に pull して base が進み、その間に 100 件以上の書き込みがあってから再送すると再適用し得る（ADR-0012 以前と同じ結果）。
  - 寛容な validator で null base の push をするアプリは、version が 100 件を超えた Entity では ID 付きの push が `"unknown"` で拒否される（クライアントは結果不明として扱う）。
    そのようなアプリは `operationIdDedup: "off"` を使うか、base を送ること。
  - 同じ ID で別の操作を送った push（アプリが commits を書き換えて ID がずれた）は、クライアントが確定済み ID で検出できれば ID を送らず、
    検出できなければサーバーが `op` の比較で拒否する（`"unknown"`）。
  - サーバーの `op` 比較は `JSON.stringify` の文字列一致（キーの順序に依存する）。クライアントの照合は deep equal なので、キーの順序だけが違う同じ操作は
    サーバーでは別の操作として拒否される（安全側。通常の経路ではキーの順序は変わらない）。
  - 新旧ノードが混在するサーバー群で ID を応答に載せると、新ノードの応答で証明を得た後の再送が旧ノードに届くと二重適用する。
    記録モード（`respondWithOperationIds: false`）でデプロイする手順で防ぐ（上記「ローリングデプロイ」）。
  - 結果不明の push は、その Entity の versionId が動くと（pull、VersionDiff の購読による更新など）再送されず、従来どおり止まる。
  - 自動の再試行（タイマー）は無い。結果不明の push の再送は、その Entity の次の push で行う。
- テスト: `modules/memory-db/test/push-dedup.test.ts` / `modules/mongodb/test/push-dedup.test.ts`（再送・先頭部分・非先頭の拒否・並行再送・窓・検証）、
  `modules/memory-db/test/push-dedup-rest.test.ts`（REST 層の印と VersionDiff）、golden（`modules/express/test/wire-protocol`）、
  `modules/client/test/operation-id-dedup.test.ts`（送る条件、`weak-` の ID、H7、再起動、結果不明の再送、旧サーバー、証明の取り消し、
  証明の前に送った push・versionId が動いた後は再送しない、ID の無い再送応答（旧ノード・記録モードのノード）、記録モード、拒否からの出口）、
  `modules/central-state/test/versioning.test.ts`（窓の判定）、`modules/memory-db/test/push-dedup-rest.test.ts` の記録モード、
  `modules/redux/test/spec/operation-id-compat.test.ts`（v4.2.0 middleware × 新サーバー、Redux での再起動）、
  `modules/redux/test/differential/random-operation-sequences.test.ts` の重複排除モード（H7 の例外を外し、トークンがサーバーに 2 回あれば失敗）。
