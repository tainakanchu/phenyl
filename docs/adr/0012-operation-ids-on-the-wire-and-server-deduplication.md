# ADR-0012: Operation ID を wire に載せ、サーバーで push を重複排除する

- Status: Implemented（Phase 6）
- Date: 2026-12-18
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
3. 窓（versions は直近 100 件）: 一度も version が切り捨てられていない（最初の version が作成時の `op: ""`）なら、記録された ID はすべて残っているので、
   ID が無いことはそれで示せる。切り捨てられた後は、送信時の `versionId` が残っている version に無い（null を含む）push を、
   何も適用せず `"unknown"` の印の `BadRequest` で拒否する。既定の validator はこの base を既に拒否する（Too many diffs）ので、届くのは寛容な独自 validator の場合だけ。
4. 結果: 何かを飛ばした場合は `hasEntity: 1`（`_PhenylMeta` を除いた Entity 全体）を返す。差分（master の操作 + 送った操作）を返すと、
   クライアントは飛ばした操作も自分の commit として origin に適用し、ローカルで二重になるため。飛ばしていなければ従来どおり差分を返す（D12 の中間 `prevVersionId` も従来どおり）。
5. 全部を飛ばした push（何も適用していない）は VersionDiff を配信しない（その version は適用した request が配信済み）。一部を飛ばした push は従来どおり配信する。

### クライアント（`@phenyl/client` の `SyncEngine`。Redux はこれを共有）

- `operationIdDedup: "auto" | "on" | "off"`（`createClient` / `createRedux` / `createMiddleware` / `SyncEngineOptions`。既定 `"auto"`）。
- **送る条件（push ごとに全部か無しか）**: 送るすべての操作が信頼できる ID（legacy ID でない）を持ち、ID が一意で 128 文字以下で、
  どの ID も確定済み ID レジストリに無い（確定済みの commit は送る前に除くので、残っていれば ID と操作がずれている）こと。
  さらに `"auto"` では、既定の生成器が Web Crypto（`crypto.randomUUID` か `getRandomValues`）を使えること（`Math.random` の fallback だけなら送らない）、
  `createOperationId` を指定していないこと。`"on"` は独自の生成器・Web Crypto の無い環境でも送る（クライアント間で ID が衝突しないことはアプリが保証する。
  衝突するとサーバーは別のクライアントの操作を飛ばす＝消失）。`"off"` は送らない（ADR-0012 以前と同じ）。
  legacy ID を送らないのは、公開 `LocalStateUpdater.commit` の出力を 2 回 dispatch すると同じ legacy ID の commit が 2 つでき、サーバーが片方を飛ばすため。
  pushAndCommit の操作は自分の ID（push のたびに生成）で送る。
- **能力の証明**: Engine ごとに、`operationIds` を送った push の成功応答に、送った ID と一致する `duplicateOperationIds` + `appliedOperationIds` があれば
  「このサーバーは重複排除する」と記録し、無ければ（古いサーバー、ローリングデプロイ中の古いノード）取り消す。ID を送ること自体は古いサーバーにも無害で、
  証明に依存するのは次の再送だけ。
- **結果不明の push の再送**: 証明があるとき、結果不明の push（タイムアウト、`"unknown"` の印・印の無い `InternalServer`、形の不正な応答。ADR-0009）は
  その Entity の次の push（push / commitAndPush / pushAndCommit / repush、`resolveUnknown("retry")` の後の push を含む）を止めない。
  次の push はいつもどおり commits を先頭から送るので、結果不明の push の commit を同じ ID で再送する。ただし再送してよいのは、
  結果不明の push が ID を wire に載せて送られ、送った操作がすべて信頼できる ID を持ち、commits の外の操作（pushAndCommit の操作）を含まず、
  その ID がすべて今回の push に含まれる場合だけ。それ以外（delete の結果不明、ID 無しで送った push、pushAndCommit）は従来どおり止める。
  - 再送の**成功応答**で、送った ID がすべて `appliedOperationIds` か `duplicateOperationIds` にあれば、その結果不明の push は解消する（適用はちょうど 1 回）。
    その push 自身の遅れた応答は、以後無視する（error も記録しない）。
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
| 新クライアント → ローリングデプロイ中（新旧ノード混在） | 旧ノードの応答で証明を取り消す（以後、再送しない） | — |

## Consequences

- H7（応答消失後の repush）は、新サーバーと `"auto"` のクライアントの組み合わせで解消する。アプリの再起動をまたいでも同じ（永続化された信頼できる ID による）。
- 証明のあるクライアントは、結果不明の push で Entity を止めずに済む（次の push が解消する）。
- 限界:
  - **窓**: 重複排除は保存されている直近 100 件の version の `opId` で判定する。送信時の base が窓にあっても、base より前に適用されて切り捨てられた操作は
    見つからない（例: 応答が失われた後に pull して base が進み、その後 100 件以上の書き込みがあってから再送した場合）。その場合は再適用し得る（ADR-0012 以前と同じ結果）。
  - 寛容な validator で null base の push をするアプリは、version が 100 件を超えた Entity では ID 付きの push が `"unknown"` で拒否される（クライアントは結果不明として扱う）。
    そのようなアプリは `operationIdDedup: "off"` を使うか、base を送ること。
  - 同じ ID で別の操作を送った push（アプリが commits を書き換えて ID がずれた）は、クライアントが確定済み ID で検出できれば ID を送らず、
    検出できなければサーバーが `op` の比較で拒否する（`"unknown"`）。
  - サーバーの `op` 比較は `JSON.stringify` の文字列一致（キーの順序に依存する）。クライアントの照合は deep equal なので、キーの順序だけが違う同じ操作は
    サーバーでは別の操作として拒否される（安全側。通常の経路ではキーの順序は変わらない）。
  - 新旧ノードが混在するサーバー群では、新ノードの応答で証明を得た後の再送が旧ノードに届くと二重適用し得る（旧ノードの応答で証明を取り消すまで）。
  - 自動の再試行（タイマー）は無い。結果不明の push の再送は、その Entity の次の push で行う。
- テスト: `modules/memory-db/test/push-dedup.test.ts` / `modules/mongodb/test/push-dedup.test.ts`（再送・先頭部分・非先頭の拒否・並行再送・窓・検証）、
  `modules/memory-db/test/push-dedup-rest.test.ts`（REST 層の印と VersionDiff）、golden（`modules/express/test/wire-protocol`）、
  `modules/client/test/operation-id-dedup.test.ts`（送る条件、H7、再起動、結果不明の再送、旧サーバー、証明の取り消し）、
  `modules/redux/test/spec/operation-id-compat.test.ts`（v4.2.0 middleware × 新サーバー、Redux での再起動）、
  `modules/redux/test/differential/random-operation-sequences.test.ts` の重複排除モード（H7 の例外を外し、トークンがサーバーに 2 回あれば失敗）。
