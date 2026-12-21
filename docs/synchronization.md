# 同期処理（Synchronization）

Phenyl の Git-like synchronization の規則、現行実装で確認した不具合、現行プロトコルの制約、仕様とテストの対応をまとめる。

- 「確認済み」= 再現テストで観測した事実。「推測」= コードからの推論で未検証。
- テスト:
  - 旧挙動の記録と再現: `modules/redux/test/spec/sync-reliability.test.ts`（H1–H5）, `sync-reliability-2.test.ts`（H6–H11）
  - Phase 1 レビュー指摘（A–D, H）の修正: `sync-reliability-3.test.ts`
  - 純粋関数: `modules/sync-core/test/*.test.ts`
  - 2 回目のレビュー指摘（N1, N2）の修正: `sync-reliability-4.test.ts`
  - 新旧差分: `modules/redux/test/differential/legacy-vs-core.test.ts`（旧実装は `test/differential/legacy/` に凍結したコピー）

## 1. データモデル

```
entities[entityName][id] = {
  origin:    サーバーで確定した Entity（versionId 時点）
  versionId: origin に対応するサーバーのバージョン ID
  commits:   未確定のローカル操作（sp2 UpdateOperation の配列）
  head:      update(origin, ...commits)。commits が空なら null
}
```

不変条件:

- **I1** `head === null ⇔ commits.length === 0`、それ以外は `head ≡ update(origin, ...commits)`
- **I2** ローカル commit は「commits に残っている」か「サーバーで確定済み」のどちらかであり、黙って消えない
- **I3** サーバーで確定した操作は origin に一度だけ適用される
- **I4** origin は常に「サーバーの versionId 時点のスナップショット」に一致する
- **I5** 古い応答で versionId / origin が巻き戻らない

## 2. サーバー側の規則（`modules/central-state/src/entity-client.ts`, `versioning.ts`）— 確認済み

- Entity は `_PhenylMeta.versions`（直近 100 件、`{ id, op }`）を持つ。`op` は適用した操作の JSON。
- **push**: `_PhenylMeta.locked` でロックを取得 → `masterOperations = (client versionId 以降、push 前までの op)` →
  送られた operations を **最新の Entity に順に適用**（versionId による競合検出・拒否はしない）→
  応答 `{ hasEntity: 0, operations: masterOperations, versionId }`。
- client versionId が null または 100 件より古い場合、標準の `validatePushCommand` が BadRequest（"Too many diffs"）で拒否する。
  `hasEntity: 1`（Entity 全体）の応答はカスタム validator 使用時のみ発生する。
- `hasEntity: 1` の応答 Entity は `stripMeta` されず `_PhenylMeta` がクライアントに漏れる（`versioning.ts` の `createPushCommandResult`）。
- 1 operation の push では、ロック解除の `$unset` が version の `op` に混入し、他クライアントへの差分として返る。
- **pull**: versionId 以降の op 列、または versionId 不明時は Entity 全体。
- **delete**: `id` キーを持つコマンドは `where` があっても id による削除（id が null / undefined なら何も削除しない）。`id` キーが無く `where` があれば該当する全件を削除する。応答の `n` は実際に削除した件数（存在しない id は 0）。memory-db と mongodb で同じ（D41, D42, D44。`DELETE` のクエリ文字列の payload は検証されないため、id を名指すコマンドが複数削除にならないことを保証する）。
- **VersionDiff**（WebSocket 配信）: `updateById` / `push` 由来のものは `operation` を持たない。`updateMulti` 由来のみ持つ。
  push の `prevVersionId` は複数 operation の場合、中間のバージョンになる。

## 3. クライアント側の規則（`@phenylene/sync-core`）

送信時に `sent = { baseVersionId, operations }` を記録し、応答到着時に照合する。

| 遷移 | 条件 | 結果 |
|---|---|---|
| push 応答（差分） | `versionId === baseVersionId` かつ送信 ops が commits の先頭 | `origin = update(origin, ...masterOps, ...sentOps)`、commits から送信分を除く、versionId 更新 |
| push 応答（全体） | 同上 | `origin = entity`、**残りの commits は保持して再適用** |
| push 応答（stale） | versionId が送信後に変化、または送信 ops が先頭にない | 送信分を commits から除く（サーバー適用済みのため）。origin / versionId は変えず `needsPull`（ADR-0003） |
| pull 応答 | `versionId === baseVersionId` | 差分 or 全体で origin を更新し、commits を再適用（全体応答でも commits を保持） |
| pull 応答（stale） | versionId が送信後に変化 | 何もしない |
| VersionDiff | `operation` があり `prevVersionId === versionId` | origin に適用 |
| VersionDiff（その他） | `operation` なし / 不一致 | 何もしない（versionId を進めない）。必要なら pull |

commit の同一性は **Operation ID**（ADR-0007）で判定する: 各 commit はクライアントが生成した ID を `LocalEntityInfo.commitIds`（`commits` と同じ長さ・順序）に持ち、
送信時の `sent` にも `ids` を記録する。state と `sent` の両方に ID があれば ID で照合する
（先頭一致を ID で判定。stale 経路では、先頭一致分に加えて、送信した ID を持つ commit を位置によらず除く）。
同一内容の操作が再度 commit されても ID が違うので確定済みとは誤認しない（sync-core のユニットテスト・property test で固定）。
ID が無い場合（旧バージョンが書いた状態、`commitIds` の長さが `commits` と違う状態）は従来どおり「参照一致 → deep equal」で判定する。
このとき engine は `"legacy-"` で始まる ID を補完するが、legacy ID は「別物」と判定する根拠にはしない（同じ commit を二度補完すると別の ID になるため）。
公開 `LocalStateUpdater.commit` / `revert` は、その Entity の `commitIds` が揃っている（あり、`commits` と同じ長さ）場合は整列を保つ（ID レビュー ID-F1）:
`commit` は新しい legacy ID を操作と一緒に `$push` し、`revert` は除いた commit と同じ位置の ID を除く（`$set`。どの commit を除くかは従来どおり「deep equal な最後のもの」）。
他の commit の ID はそのまま残るので、確定済み ID レジストリにある commit は引き続き ID で除かれる。`commit` の ID を legacy にするのは、
出力（値）が 2 回 dispatch されると同じ ID の commit が 2 つでき、信頼できる ID だと 1 回の確定で両方が除かれ得るため（legacy ID は確定にも「別物」の判定にも使わない）。
`commitIds` が無い・長さが違う場合は `$unset` する（ID レビュー N1(a)。以前は `revert` → `commit` で長さだけが元に戻り、整列の崩れた ID が残った）。
`$unset` 後の commits は engine が legacy ID を振り直し、従来どおり deep equal で照合する。
アプリが LocalState を自分で書き換えた場合（`phenyl/replace` / `phenyl/assign` で commits だけを変える等）は、長さが同じでも整列が崩れ得る。そこで多重防御として、
送信した ID（または確定済み ID レジストリの ID）と同じ ID が、その操作と別の操作の commit に付いていれば、その state の ID は整列が崩れているとみなし、一切使わない
（ID では何も確定せず「参照一致 → deep equal」で判定し、遷移結果から `commitIds` を外す）。送っていない commit を ID のずれで確定済みとして捨てることはない
（sync-core のユニットテスト・property test、redux の sync-reliability-8 [R1]・sync-reliability-9 で固定）。
「別の操作」の判定は、参照一致・deep equal・**JSON コピー同士の deep equal**（`JSON.parse(JSON.stringify(op))`）のいずれでも等しくない場合だけ。
LocalState の JSON コピー（redux-persist 等での永続化・復元、`phenyl/replace(JSON.parse(JSON.stringify(state)))`）は ID を保つが、操作は完全には再現しない
（値が `undefined` のキーは消え、Date は文字列になる）。以前は deep equal だけで判定していたため、そのコピーが自分の ID と「矛盾」し、
全 ID が使われなくなって確定済みの commit を再送した（二重適用。ID レビュー N1）。
JSON 化できない操作（BigInt・循環参照）では JSON による比較を「等しくない」とし、deep equal の判定（矛盾）をそのまま使う。
誤って「矛盾」とすると ID を使わない比較（ID 導入前の deep equal の挙動）に戻るだけだが、誤って「一致」とすると、ID だけで
送っていない commit を確定済みとして除去し得る（消失）。JSON 化できない操作は JSON コピーから生じることも無いため、安全側の「矛盾」とした。

**ID の無い比較での制約**: 送信中に follow / reset 等で commits が置き換わり、同一内容の操作が再度 commit された場合、
deep equal ではそれを確定済みと誤認し得る（`sync-core` のユニットテストで固定）。
このため **呼び出し側が系譜（lineage）を保証する** ことを sync-core の前提として残す。`@phenylene/sync-client` の engine は Entity ごとの
generation を持ち、送信後に generation が変わった応答は sync-core に渡さずに破棄する（§7）。
stale 経路の「先頭一致分を確定とみなす」規則（`countLeadingMatches`）は、同一系譜内で versionId が pull / VersionDiff により進んだ場合のために残している。

## 4. 現行実装（v4.2.0 `@phenyl/redux`）で確認した問題

| ID | ケース | 判定 | 旧挙動（確認済み） | Phase 1 後 |
|---|---|---|---|---|
| H1 | push 中に commit B、差分応答 | 正常 | origin に A、commits=[B] | 同じ |
| H1' | 同上、Entity 全体の応答 | **バグ** | B が消える（commits=[]） | ✅ 修正（残りの commit を保持） |
| H2 | VersionDiff（patch）適用 | **バグ** | versionId だけ進み origin 不変。以後の pull でも回復しない | ✅ 修正（operation があり prevVersionId 一致時のみ適用、それ以外は無視）。ただし実サーバーの VersionDiff の多くは operation を持たないため、実質「無視」になる。アプリは pull が必要 |
| H3 | 同一 Entity への並行 push | **バグ** | 2 本目が [A,B] を同じ versionId で送信し、サーバーで A が二重適用 | ✅ 修正（同一 Entity の通信を直列化し、2 本目は開始時点の commits を新しい versionId から送る） |
| H4 | push 中に pull 応答が先着 | **バグ** | origin に A が二重適用 | ✅ 修正（直列化） |
| H5 | 全体応答の pull、ローカル commit あり | **バグ** | 未確定 commit が消える | ✅ 修正 |
| H6 | logout 後に push 応答 | **バグ** | エラーが記録される／全体応答ではログアウト済みユーザーの Entity が復活 | ✅ 修正（push / pull の応答・失敗、delete の失敗が対象。Entity 不在、または generation が変わった場合は何も確定・記録せず破棄。再 follow 済みの場合も含む（成功応答なら新しい系譜で pull する。N2）。`phenyl/replace` による置き換えは generation を変えないため対象外） |
| H7 | サーバー保存後に応答消失 → repush | **プロトコル制約** | サーバーで二重適用 | ✅ 解消（Phase 6、ADR-0012）: 重複排除するサーバーと `operationIdDedup: "auto"`（既定）のクライアントの組み合わせでは、再送は同じ Operation ID で送られ、サーバーが飛ばす（アプリの再起動後も、永続化された ID で同じ）。旧サーバー・`"off"`・legacy ID の commit・ID の窓（直近 100 version）を外れた場合は従来どおり |
| H8 | unreachedCommits の件数管理 | **バグ（一部）** | 古い push の成功で新しい失敗分が消える／unfollow 済み Entity で repush が詰まる 等 | ✅ 修正: 直列化により順序起因の消失は解消。unfollow / delete 成功で該当エントリを除去、repush は Entity 不在のエントリを破棄し残りを続行、送るものが無いエントリは送信せず除去、logout / unfollow 後の失敗はエントリを追加しない。Phase 2 でエントリを Operation ID ベースにした（`commitIds`。repush は ID で残っている commit だけを送り、全て無いエントリは送信せず除去。再 follow でエントリを除去: N4）。`commitIds` の無い旧エントリは件数ベースのまま |
| H9 | pushAndCommit 中の commit B | **バグ** | B が消える（送信数で slice するため） | ✅ 修正 |
| H10 | network.requests の順序逆転 | 正常 | — | — |
| H11 | 古い pull 応答が push 後に到着 | **バグ** | versionId が巻き戻り、次の pull で二重適用 | ✅ 修正（直列化に加え、送信時の baseVersionId と現在の versionId が異なる pull 応答は適用しない） |
| A | push 送信中に再 follow し、同一内容の commit をした | **バグ（Phase 1 レビューで発見）** | stale 経路が新しい commit を確定済みと誤認して削除（2 回目の操作が送られない） | ✅ 修正（generation 規則） |
| C | stale な push 応答 | **UX 不具合（Phase 1 初版）** | commit 除去を先に反映し、後続 pull 完了まで操作が head から消えて見える | ✅ 修正（pull 後に 1 回の assign で反映） |

その他（確認済み・未修正）:

- `pull` / `logout` は失敗時に dispatch が reject し、`state.error` に記録されない（他の action と非対称）。互換性のため維持。
- repush 成功後も `network.isOnline` が true に戻らない。
- pushAndCommit の NetworkFailed は offline / unreachedCommits を設定しない。
- `ActionCreator.setSession(session, user)` は versionId を渡さないため user を follow しない（Phase 3 で第 3 引数 `versionId` を追加。渡せば follow する）。

## 5. 通信障害の扱い（現行プロトコルでの方針）

| 障害 | 判定可能性 | 方針 |
|---|---|---|
| 送信前の失敗 | 可能（NetworkFailed かつ未送信） | commits に残し再送してよい |
| サーバー処理中の失敗（`detail.writeResult: "notApplied"` の印、または印の無い `InternalServer` 以外） | 可能 | サーバーはロールバック済み。commits に残す。Authorization / Validation 拒否はアプリに通知（`unauthorized` / `invalid`、§8.2。ただし `message` が `FOLLOW_UP_PULL_ERROR_PREFIX` で始まる error は push 成功後の pull の失敗であり、push の拒否ではない。§7「push 成功・後続 pull 失敗の error」参照） |
| `"unknown"` の印、印の無い `InternalServer`（旧サーバー）、形の不正な push 応答 | **不可能** | サーバーが書き込みの後に失敗した（トランザクション終了・ロールバックの失敗、実行後の throw）か、旧サーバーで区別できない。タイムアウトと同じく「結果不明」: `PUSH_RESULT_UNKNOWN_ERROR_PREFIX`（delete は `DELETE_RESULT_UNKNOWN_ERROR_PREFIX`）の error を記録し、commits を残し、その Entity を push しない。すぐに pull で確認し、送信時の versionId が返れば適用されていないので解除する（失敗として扱う。delete は Entity があれば versionId によらず解除）。確認はクライアントが送信時にサーバーの最新にいたことを前提にし、遅れていた場合は `resolveUnknown`・follow し直しでしか解けない。他は後の pull・`resolveUnknown`・follow し直しで解ける（`requestTimeoutMs` の有無によらない。ADR-0009「サーバーの印と InternalServer」「pull による確認」） |
| 保存成功後の応答消失・タイムアウト | **不可能** | 「結果不明」。非冪等操作の自動再送は二重適用の危険（H7）。opt-in の `requestTimeoutMs` でタイムアウトした push は `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` の error を記録し、commits を残すが、結果を示す遅れた応答（正しい形の成功応答、または適用していないことを示すサーバーの error）を処理するまで（または `resolveUnknown`・follow し直すまで）その Entity を push しない。タイムアウトした delete も同様に push を止める（ADR-0009）。Phase 6（ADR-0012）: サーバーが重複排除することを応答で確かめた後は、次の push が同じ Operation ID で再送して確定する（ブロックしない） |
| オフライン復帰 | — | 通信状態の検出はアプリ（`offline()` / `online()`）。`isOnline` は push を止めない。復帰後は `resume()`（commits のある Entity をすべて push。`resumeOnOnline` で `online()` から自動。ADR-0014） |
| 再起動 | 不可能（送信中だったかは分からない） | ADR-0014: 永続化するのは `entities`（`head` は復元時に再計算）・`unreachedCommits`・選んだ場合の `session`。`network.requests`・`isOnline`・`error`・engine のメモリ上の記録（確定済み ID、結果不明の push、重複排除の証明）は引き継がない（ブロックも外れる）。`restoreLocalState` の後 `resume()` で全 commits を push する（送信中だった commit も含む）。信頼できる ID があれば ID 付きで送るので、重複排除するサーバーでは 1 回だけ適用される。旧サーバー・ID の無い commit では、送信中にサーバーが適用していた push を二重に適用し得る（H7）。送信中の `pushAndCommit` の操作はローカルから消える（適用済みなら pull で現れる）。throttle の窓の中の未保存の変化は失われる（`flush()`） |
| セッション失効 | 可能（401 系） | commits を保持し、再ログイン後に push（`unauthorized` の `reauthenticate` → `retryPush`、§8.2） |
| ログアウト・再 follow 後の遅延応答 | 可能 | generation が変わった応答・失敗は破棄し、何も確定・記録しない（Phase 1）。成功応答を破棄し、Entity がまだ follow 中なら新しい系譜を pull で追いつかせる（N2。stale なら合計 3 回まで再 pull する。N2-R1） |

## 6. 仕様とテストの対応（Specification Coverage）

| 仕様 | テスト | 状態 |
|---|---|---|
| I1 head 整合 | sync-core property test（全ステップで検査） / redux ランダム操作列（middleware レベル、全ステップ） | ✅ |
| I2 commit 消失なし | sync-core property（再 follow を含むイベント列。全応答配送と最終 pull の後、未送信のまま再 follow で破棄されたもの以外の全 commit がローカル head とサーバーの両方にちょうど 1 回ずつ存在することを検査） / redux H1', H5, H9, [A] | ✅（注: property はトークンが一意なため同一内容 commit の誤認は扱わない。これは redux [A] で検証） |
| I3 二重適用なし（クライアント） | sync-core property（一意トークンの `$push`） / redux ランダム操作列（サーバー・head のトークン） / redux H4, H11 | ✅ |
| I3 二重適用なし（サーバー、並行 push） | redux H3 | ✅ |
| I3 二重適用なし（応答消失） | redux H7（`sync-reliability-2.test.ts`。ID 無しは従来どおり二重適用、ID ありは 1 回）/ redux ランダム操作列の重複排除モード（H7 の例外なし。1000 回 × 3 seed）/ `operation-id-dedup.test.ts`（再起動を含む） | ✅（重複排除するサーバー。ADR-0012） |
| I4 origin = サーバースナップショット | sync-core property / redux ランダム操作列（実サーバーの versionId ごとのスナップショットと照合） | ✅ |
| I5 巻き戻りなし | sync-core property / redux H11 | ✅ |
| I2 commit 消失なし・収束（middleware レベル） | redux ランダム操作列（`random-operation-sequences.test.ts`。実 in-memory サーバー・2 Entity・応答の任意順配送・保留・NetworkFailed・他者更新・patch・再 follow / unfollow・resolveUnknown。トークンごとにサーバー上の出現回数の範囲 [min, max] を持ち、各ステップで max 以下・min ≥ 1 なら「サーバーかローカルのどちらかにある」、出し切った後で範囲内（通常は「ちょうど 1 回」）。再 follow / unfollow で破棄された commit は、その時点のサーバー上の回数に固定（送信中だった場合のみ +1。送信中でなかったものは以後サーバーに届かない）。pushAndCommit の operation が消えてよいのは、それを運ぶ push をハーネスが失敗させた・再 follow で破棄された・結果不明の push で拒否された場合だけ（それ以外は失敗）。適用後に応答が消えた push（H7。NetworkFailed、または印の無い InternalServer＝結果不明で、pull による確認と resolveUnknown を通る）も生成し、それが運んだトークンだけ max を +1 する（Phase 6 の重複排除モード（ID を送る engine と重複排除するサーバー）では +1 しない: 2 回あれば失敗。1000 回 × 3 seed で確認）。空振り防止に、保留 push・patch 適用・古いスナップショットへの再 follow・リクエストの重なり・適用後の応答消失・結果不明・旧系譜の失敗の到達回数の下限を検査） | ✅ |
| 系譜（generation）規則（middleware レベル） | redux ランダム操作列（再 follow / unfollow の前に送られた push / pull が失敗しても、その失敗が `state.error` に記録されず unreachedCommits も増えないこと、再 follow / unfollow の直後にその Entity の unreachedCommits が無いこと（N4）を各ステップで検査。`isSameLineage` が generation を無視する変異で失敗することを確認） / redux H6, [A] | ✅ |
| 3 経路の一致（ランダム操作列） | redux ランダム操作列（Redux / `createClient` / Redux-backed client の各ステップの LocalState・settle・サーバー・リクエスト列） | ✅ |
| v4.2.0 との食い違いが既知のバグ分類に限られること | redux ランダム操作列（凍結した v4.2.0 middleware と並走。Entity ごとに、射影（origin / versionId / commits、unreachedCommits のエントリ、その Entity の操作の最後の error の type、各操作の settle、サーバーの Entity、通信中のリクエスト）が最初に食い違ったステップまでに、その Entity について H2（未 follow の Entity への patch を含む）・H3/H4/H11・H6・H8（再 follow / unfollow によるエントリ除去 N4 を含む）・H9 の前提が成立していなければ失敗。適用後に応答が消えた push（H7）は v4.2.0 と同じ結果になる（前提に含めなくても食い違わないことを 1000 回 × 3 seed で確認）。通信の選択も Entity ごと。結果不明の push と resolveUnknown は v4.2.0 に無いため生成しない。H1'・H5 はこの生成器が全体応答を引き起こさないため未到達で、pure レベルの `legacy-vs-core.test.ts` が扱う） | 🟡 H1'・H5 は未到達 |
| 遷移の各分岐の到達 | sync-core property（正常 diff / 正常 full / stale prefix / stale non-prefix / pull stale を手書き例 + 計数で必ず 1 回以上通る） | ✅ |
| stale push で中間状態を見せない | redux [C]（store subscriber が A を含まない状態を一度も観測しない） | ✅ |
| セッション間・系譜間の混入なし | redux H6, [A]（follow / followAll / setSession / logout / reset の各契機）, [B] | 🟡 push / pull の応答・失敗と delete の失敗は ✅（generation 規則）。`phenyl/replace` での置き換え、login 失敗の記録は対象外 |
| 無関係な Entity の参照維持 | sync-core（同一参照返却） | 🟡 Redux 全体では未検証 |
| 認可・検証拒否の区別 | client `sync-events.test.ts`（`classifySyncFailure` の判定順）/ redux `conflicts.test.ts`（実 in-memory サーバーの定義で Unauthorized・Forbidden・Validation を返し、`createClient` と Redux-backed client の両方で `unauthorized` / `invalid` を検査） | ✅（ADR-0015） |
| 同一プロパティ競合の検出 | sync-core `conflict.test.ts`（全 sp2 演算子の変更パス、セグメント単位の重なり、自分の操作の除去。property: 重ならない操作は可換、重なりは対称）/ redux `conflicts.test.ts`（push・pull・VersionDiff・古い push 応答の後の pull での `samePath` / `rebased`、自分の操作のエコーで報告しないこと。両 front-end）/ react `conflict-hooks.test.tsx`（`useConflicts`。React 18 でも） | ✅ 通知のみ（ADR-0015） |

## 7. Phase 1 で導入した Redux middleware の挙動変更（互換性リスク）

- 同一 Entity の通信（push / commitAndPush / pushAndCommit / repush / pull / delete）は直列化される。
  - 待機中の request の tag は、実行開始時に `network.requests` に入る（commitAndPush は dispatch 時）。
  - `push` の `until` は実行開始時点の commits に対して数える。
  - **Head-of-line blocking**: 応答が返らない request は、その Entity の後続の通信をすべて止める。
    既定ではタイムアウトを持たない。Phase 2 で opt-in の `requestTimeoutMs` を追加した（タイムアウトした push は「結果不明」として扱う。ADR-0009）。
  - 待機中に Entity が unfollow / logout で消えた場合、待機中の操作は通信せずに resolve する。
    このとき **resolve 値が操作により異なる**: `push` は元の action（`next(action)` の戻り値）、
    `pushAndCommit` / `pull` は空の `phenyl/assign`、`commitAndPush` は tag を除く `phenyl/assign`。互換性のため現状維持。
- **Generation（系譜）規則**: middleware は Entity ごとに非公開の generation を持ち、
  `follow` / `followAll`（各 Entity）/ `setSession`・`login`（user の info を置き換える場合（user の Entity に commits がある場合は ADR-0014「session」: commits を残し、送信中などなら info も系譜も変えない））/ `unfollow` / `delete` 成功 / `logout` / `phenyl/reset` で更新する。
  通信タスクは送信する commits を読んだ時点の generation を記録し、応答（または失敗）到着時に generation が変わっていれば:
  - commit を確定・除去せず、origin も変えない（アプリが状態を置き換えたため、応答は古い系譜のもの）。
  - error / `isOnline: false` / unreachedCommits を記録しない。
  - 応答が **成功** で、push 送信後に logout / reset がなく（下記「セッション境界」）、Entity がまだ follow 中
    （`follow` / `followAll` / user 付きの `setSession`・`login` により古いスナップショットで再 follow された可能性がある）なら、同じキュータスク内で新しい系譜を pull で追いつかせる
    （N2。通常の pull と同じく baseVersionId を照合し、commits は保持）。pull 応答が stale（pull 中に VersionDiff で versionId が進んだ）なら、
    下記 stale push と同じ規則で現在の versionId から再 pull する（合計 3 回まで）。
    dispatch はその pull の反映後に resolve する。pull が失敗した場合・上限に達した場合は、push の tag で「push 成功・後続 pull 失敗」の error を記録する（下記。reject しない）。
    pull 中にさらに generation が変わった場合、その応答・失敗は破棄する（再度の pull はしない）。
    unfollow で Entity が無い場合、失敗した push の応答、および **セッション境界をまたいだ場合** は pull しない。
  - **セッション境界**: push 送信時点の epoch（`logout` / `phenyl/reset` で変わる）を記録し、
    応答・後続 pull の時点で epoch が変わっている場合は、後続 pull（N1 の再 pull、N2 の追いつき pull）を行わず、error も記録しない
    （logout / reset で LocalState が初期化されるため、前のセッションの応答や古い tag のエラーを新しい状態に持ち込まない）。
    logout を経ない別セッション ID への切り替え（setSession / login）は境界としない。状態と follow 中の Entity はそのまま引き継がれ、
    サーバー上の Entity の状態はセッションに依存しないため、後続 pull は現在のセッションで行い、その失敗も現在のセッションの state に記録する。
    `unsetSession` も境界としない（state はそのまま残る）。この場合、後続 pull はセッションなし（sessionId `null`）で送られ、
    権限によっては失敗して「push 成功・後続 pull 失敗」の error（例: `Unauthorized`）になる。
  - `network.requests` から tag を除く（上記 pull を行う場合はその後）。
  pull の応答も同様に破棄する。`phenyl/replace` は generation を変えない（永続化状態の復元で同じ commits が戻る場合に、確定を失って二重送信しないため）。
- **stale な push 応答**（送信後に versionId が進んでいた）: 同じ dispatch の中でまず pull し、その応答の後で
  「確定した commit の除去」と「pull 結果」を 1 回の assign でまとめて反映してから resolve する。
  - 両方とも、pull 応答到着時点の状態に対して計算する（pull 中に追加された commit は保持）。
  - pull 中も push の tag は `network.requests` に残る。
  - pull 応答自体が stale（pull 中に VersionDiff で versionId が進んだ）の場合は、何も反映せず、その時点の versionId から再 pull する
    （N1。pull は合計 3 回まで（`MAX_STALE_PUSH_PULL_ATTEMPTS`）。試行の間は何も assign しないため、成功した時点で 1 回の assign で反映される）。
  - pull が失敗した場合、または 3 回とも stale だった場合も、確定した commit は除去する（サーバーは適用済みで、再送すると二重適用になる）。
    エラーは push の tag で `state.error` に記録する（下記「push 成功・後続 pull 失敗」の error）。
    **この場合に限り、次に pull が成功するまで head / origin にはその操作が含まれない**。
  - pull 中に generation が変わった場合は、上記の generation 規則に従う（応答を破棄し、logout / reset がなく Entity がまだ follow 中なら新しい系譜で pull）。
- **push 成功・後続 pull 失敗の error**: push 自体は成功（サーバー適用済み）したが、その後の pull（N1 の再 pull・N2 の追いつき pull）が失敗した、
  または上限まで stale だった場合、`state.error` は従来と同じ形 `{ type, at, message, actionTag }`（actionTag は push の tag）で記録するが、
  `message` は `"Push succeeded, but the follow-up pull failed: <元の message>. A pull is required to catch up."` になる
  （接頭辞は `FOLLOW_UP_PULL_ERROR_PREFIX` として export）。`type` / `at` は pull のエラーのもの（ネットワーク障害なら `NetworkFailed` のまま。
  上限到達時は `InvalidData` / `local`）。たとえば現在のセッションにその Entity の読み取り権限がなければ、`type` は `Unauthorized` のままになる
  （push 自体は送信時のセッションで受理されている）。
  **アプリは push の tag の error を見て再 commit してはならない場合がある**: `message` がこの接頭辞で始まる場合、操作はサーバーに適用済みで
  commit も除去済みなので、再 commit すると二重適用になる。必要なのは pull だけである。
  **`type` に基づいてロールバック・再 commit をする前に（§5 の「Authorization / Validation 拒否はアプリに通知」を含む）、
  必ず `message` がこの接頭辞で始まるかを確認すること**。始まる場合は push の拒否ではないため、ロールバック・再 commit をしてはならない。
  （`type` を新設しなかったのは、`LocalState.error.type` を網羅的に扱うアプリとの互換性と、ネットワーク障害であることを `type` で判断しているアプリのため。）
- **repush**: 実行開始時に Entity が存在しないエントリは送信せずに除去し、残りのエントリを続行する（以前は最初のエントリで reject し、以後のエントリに到達しなかった）。
  実行開始時点で送る commit が無いエントリ（先行する commitAndPush 等で送信済み）は、空の push を送らずに除去する。
- `unfollow` と `delete` 成功は、その Entity の unreachedCommits エントリを除去する（エントリがある場合のみ payload に `$pull` が加わる）。
- logout / unfollow / 再 follow 後に失敗した push は、error・offline・unreachedCommits を記録しない（tag のみ除去）。delete の失敗も同様に error を記録しない。
- push 応答の形は、成功（resolve）直後・系譜の判定より前に検査する（`hasEntity` が 1 / true なら `entity`、0 / false なら `operations` 配列、`versionId` は文字列か null）。
  形の正しくない応答は「サーバーが適用したか不明」として扱う: 確定済み ID レジストリに何も記録せず、commits を残し、push の tag で `InvalidData` の error を記録して tag を除去する
  （破棄する系譜の応答なら error も記録せず、追いつき pull もしない。dispatch は reject しない）。以前は `entity` の無い `hasEntity: 1` で entity info が壊れ、
  stale 経路（応答を読まない）では形が不正でも ID を確定済みとして記録していた。
  `SyncTransport.push` の resolve は「サーバーが適用した」ことを意味する（適用していない push は reject すること）。
- 応答の適用中に例外が出た場合（内部エラーなど）は、push の tag で `state.error` に記録し tag を除去する（dispatch は reject しない）。後続 pull の応答が適用できない場合は pull の失敗と同じ扱い。
- **書き込み（writer）が例外を投げた場合**（Redux の `dispatch` は reducer の実行後に subscriber の例外を投げる。`next` より下流の middleware や
  store enhancer が投げることもある）: engine は、その書き込みが**自分の効果**を LocalState に残したか（landed）で区別する。
  engine が途中で行う書き込みはどれも、1 つの `phenyl/assign`（reducer は全 operation を適用するか、例外で何も適用しないか）で、
  network request の tag を増減させる。そこで判定は tag の個数で行う:
  tag の登録（push / commitAndPush（commit と同じ assign）/ pushAndCommit / repush / delete / login）は「書き込み後に tag が 1 つ増えた」、
  push 応答の書き込みは「書き込み前より tag が 1 つ減った」を適用済みとする。書き込みの前に tag が既に無かった場合は書き込みの効果が観測できないため、
  push の送信後に logout / reset があった場合（何も記録しないので、例外を失わないよう reject させる）だけ適用済みとし、それ以外
  （送信中に `phenyl/replace` で tag の無い状態に置き換えた等）は適用されなかったものとして push の tag で記録する
  （以前は「tag が無い」だけで適用済みとしていたため、着地しなかった書き込みが記録されなかった）。
  このとき記録する error の `message` は `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`（`"Push succeeded, but whether its result was written to the LocalState is unknown: "`、
  `@phenylene/sync-client` と `@phenylene/redux/middleware` から export）に writer の例外の message を続けたもの（`type` / `at` は writer の例外のもの）。
  実際に着地していて subscriber が投げた場合も区別できないので同じ error になる（ID レビュー N3。以前は writer の例外の message のままで、push の失敗と区別できなかった）。
  どちらの場合も push 自体はサーバーで適用済み: 着地していれば commit は除かれており、着地していなければ残った commit の ID は確定済み ID レジストリにあり、
  その commit が信頼できる（engine が生成した）ID を持ったままなら（下記の F1 の条件）次の push は送らずに除去して pull する。**アプリはこの error で再 commit してはならない**（二重適用になる。未確定の commit が残っていれば `push` する）。
  以前（edb43d6 まで）は「書き込みの前後で状態の参照が変わったか」で判定していたため、下流の middleware が別の phenyl action を
  dispatch して状態を変えてから、assign を reducer に渡す前に例外を投げると「適用後」と誤判定され、push 応答の場合は tag が
  `network.requests` に残り続け、`state.error` も記録されず、サーバーが適用済みの commit が残った（次の push で二重適用）。
  （参照はどちらの向きにも当てにならない: 参照が変わっても、その書き込みが適用されたとは限らない（上記の下流 middleware）。
  参照が変わらなくても、適用されなかったとは限らない（等しい値の `$set` や、存在しない tag の除去は空でない assign でも新しい参照を返さないことがある）。）
  - **適用後の例外**（subscriber が reducer の実行後に投げた等）: 操作の失敗とはしない。push 応答の書き込みで起きた場合も `state.error` に記録しない
    （サーバーは適用済みで、LocalState でも commit の確定・tag の除去が済んでいる。以前は push の tag で `InvalidData` として記録され、
    アプリが再 commit すると二重適用になり得た）。通信前の書き込み（tag の登録、commitAndPush の commit）で起きた場合も操作は続行する
    （以前は未処理の rejection になり、Node ではプロセスが終了し得た）。いずれも、操作が終わった後に dispatch の Promise がその例外
    （同じオブジェクト）で reject する（複数あれば最初のもの）。subscriber 自身が別の書き込みを dispatch してから例外を投げた場合も、
    engine の書き込み自体は reducer に届いているので「適用後」になる。
  - **適用前の例外**（reducer が例外を投げた、下流の middleware が assign を渡す前に投げた等。その間に別の action で状態が変わっていてもよい）:
    通信前の書き込みなら操作は通信せずにその例外で reject する（tag は残らない）。
    push 応答の書き込みなら従来どおり（上記の「応答の適用中の例外」として push の tag で記録し、tag を除去する）。この場合、サーバーは
    push を適用済みだが commit は LocalState に残る。`state.error`（`message` は writer の例外のもの）がそれを知らせる。
    以前は残った commit をそのまま push すると二重適用になった（F1）。Phase 2 からは engine の確定済み ID レジストリ（下記）がその commit の ID を
    覚えているため、次の push はそれを送らずに除去して pull する。これは残った commit が信頼できる ID（engine の commit / commitAndPush / pushAndCommit が
    生成したもの。legacy ID はレジストリに入らない）を持ち、それを持ち続けている（`commitIds` が揃っている）間だけ成り立つ:
    engine の操作、公開 `LocalStateUpdater.commit` / `revert`（ID-F1 以降。他の commit の ID を保つ）、LocalState の JSON コピーは ID を保つ。
    アプリが `phenyl/assign` / `phenyl/replace` で commits や `commitIds` を書き換えて ID が外れた・整列が崩れた場合は、その commit は deep equal で照合され、
    再送される（二重適用）。legacy ID の commit（公開 `LocalStateUpdater.commit` で加えた commit、旧バージョンが書いた状態の commit）も同じく
    deep equal で照合され、F1 の後に再送される（ID 導入前と同じ。`sync-reliability-9.test.ts` の `[ID-F1]` の documented）。またレジストリはメモリのみなので、アプリを再起動した後は
    以前と同じく二重適用になり得る（§8 の H7 と同じく「結果を LocalState に反映できなかった」状態）。
  - **reject は「適用されなかった」を意味しない**: `commitAndPush` / `push` / `pushAndCommit`（および `repush`・`delete`・`login`）の Promise が
    writer の例外（subscriber / middleware の例外）で reject しても、それは push の結果について何も示さない。次の 3 通りがあり、状態でしか区別できない:
    （1）送信していない（tag の登録が適用されなかった。commitAndPush の commit も適用されていない）、
    （2）送信して確定した（その tag の `state.error` が無く、送った commit は `commits` から除かれている）、
    （3）送信して失敗した（`state.error.actionTag` がその tag で、commit は残る）。
    特に (2) では commit は適用済みで push もサーバーに適用・確定済みなので、
    `.catch(() => 再試行)` のように reject を「未適用」とみなして同じ operation を commit / push し直すと二重適用になる。
    一方、push 自体の失敗（通信障害・サーバーの拒否）は reject せず、push の tag で `state.error` に記録して resolve する。
    見分け方:
    - reject の値が自分の subscriber（または middleware）が投げた例外と同一（`===`）なら、それは writer の例外であり push の失敗ではない。
      その操作の結果は LocalState で判断する。
    - LocalState での判断: 再試行の要否は reject ではなく状態で決める。未確定の commit は Entity の `commits` に残り、確定済みのものは除かれている
      （`push` は残っている commit だけを送るので、再 commit ではなく `push` を使う）。push の失敗は `state.error.actionTag` が
      その操作の tag であることで分かる（その場合、残った commit がサーバーで適用済みかどうかは `error` の内容による: 通信障害なら不明、
      writer の例外（上記の「適用前の例外」）なら適用済み）。`pushAndCommit` の operation が適用されたかは、Entity の `versionId`（サーバーが適用すれば進む）で分かる。
  - `repush` では、あるエントリが reject（上記の例外）しても残りのエントリを続行し、最後の書き込みの後で最初の例外で reject する
    （適用前の例外で送信しなかったエントリは unreachedCommits に残る）。
  - `@phenylene/sync-client` の `createLocalStore` は listener の例外を書き込み側に伝えないため、この経路は Redux（または独自の `SyncWriter`）でのみ起きる。
- **確定済み Operation ID レジストリ**（Phase 2、ADR-0007）: engine は、サーバーが適用したことが分かっている push の（legacy でない）ID をメモリに保持する
  （Entity ごとに直近 1000 件。下記）。記録するのは、形の正しい成功応答を受けた時点（書き込みの前なので、書き込みが着地しなくても残る）と、
  系譜規則で破棄した成功応答（reset / logout をまたいだ場合を含む）。
  - ID は送った操作と組にして **Entity ごと**に持つ。上限は Entity ごとに直近 1000 件だが、追加中の push の ID と、その Entity の commits に残っている ID は追い出さない
    （上限を超えることがある。以前は全体で 1000 件だったため、1000 件を超える push の書き込みが着地しなかった後に、追い出された分を再送して二重適用した）。
    別の Entity にコピーされた commit（`phenyl/replace` 等）は、その Entity では確定済みとみなさない。
  - 記録する Entity の数にも上限がある（既定 1000。ID レビュー N4）。超えた場合は記録が最も古い Entity から忘れるが、追加中の Entity と、
    LocalState に commits のある Entity（確定済みの commit が残っている可能性がある）は忘れない（すべて該当すれば上限を超える）。
    忘れた Entity の commit は、レジストリが無い場合と同じに扱われる（push 応答は従来どおり ID で照合する）。
  - commit を確定済みとみなすのは、ID が一致し、かつ操作が記録した操作と等しい（参照一致・deep equal・JSON コピー同士の deep equal。§3）場合だけ。ID が一致して操作が違う commit があれば、
    その state の ID は整列が崩れている（§3）ので何も除かない（送っていない commit を捨てない）。push / commitAndPush / pushAndCommit / repush は、送信内容を読む前に
  レジストリにある ID の commit を除き、その Entity を pull する（stale push と同じ `pullUntilApplied`、1 回の assign。
  pull が失敗・上限到達でも除去し、その操作の tag で「push 成功・後続 pull 失敗」の error を記録）。該当する commit が無ければ何もしない（従来どおり同期的に開始する）。
  除去の書き込みが着地しなかった場合（writer の例外）は送信しない。`push` の `until` は除去後に残っている commits の先頭から数え、送るのは高々 `until` 件
  （除去された commit は送る対象ではないため。例: `[A(確定済み), B, C]` に `until: 1` なら A を除いて pull し、B だけを送る）。
  公開の `pull` も、応答を適用するときにレジストリにある commit を除く（以前は除かず、次の push まで head がその操作を二重に数えた）。
  - この pull の間、`push` と `repush` の tag はまだ `network.requests` に無い（tag は pull の後、送信の直前に入る。commitAndPush・pushAndCommit は既に入っている）。
  - pull が失敗し、まだ送る commit が残っている場合も、その push は続けて送られ、その応答（差分応答・stale なら追従 pull）で origin は追いつく。
    pull 失敗時に記録した「push 成功・後続 pull 失敗」の error は、同じ操作（同じ tag）で同じ Entity の push が適用されると消す
    （`state.error.actionTag` がその tag で、その error である場合だけ。他の error は残す。repush は全エントリで 1 つの tag を使うため、別の Entity の push では消さない）。送る commit が残っていなければ push しないので error は残る。
    engine はこの「tag と Entity」の対応をメモリに持つが、その操作がその Entity について終わった時点（push の成否・送信の有無によらない。repush は同じ Entity の後のエントリが消し得るので、全エントリの終了時）と logout / reset で忘れる（ID レビュー N4）。
  - logout / reset ではレジストリを消さない。ID は commit ごとに一意なので、その ID を持つ commit はどこから戻ってきても（reset 後の `phenyl/replace(保存済み状態)` など）
    サーバーが適用した当の commit であり、送ってはならない（N3）。
  - アプリの再起動でレジストリは空になる。再起動をまたぐ場合は H7 と同じくプロトコルの制約だったが、Phase 6 で重複排除するサーバーなら同じ ID の再送が飛ばされる（ADR-0012）。
  - 形の正しくない push 応答は記録しない（サーバーが適用したとは言えないため）。
- **unreachedCommits（Operation ID ベース、Phase 2）**: NetworkFailed で失敗した push は、送信した commit の ID を `UnreachedCommit.commitIds` に記録する
  （同じ Entity の既存エントリに無い ID だけ。`commitCount` はその数で、互換性のため残す）。repush は、エントリの ID を持つ commit のうち LocalState に
  残っているものを送る（push は常に先頭からの prefix なので、その最後の commit までを送る）。ID が全て無くなったエントリは、state の ID が揃っていて
  信用できる（その読み込みで legacy ID を振り直しておらず、legacy ID も含まない）場合だけ送信せずに除去する。そうでなければ（公開 `LocalStateUpdater.commit` で
  legacy ID が加わった・`commitIds` が外れた、旧バージョンが書いた状態など）エントリの commit が legacy ID で残っている可能性があるため、`commitCount` 件を先頭から送る（件数ベース）。
  `follow` / `followAll` / `setSession`・`login`（user を follow し直す場合。user の Entity に commits があれば除去しない: ADR-0014）は、その Entity のエントリを除去する（N4。エントリがある場合のみ payload に `$pull` が加わる）。
  `network.isOnline` は Entity ごとではないため変えない。`commitIds` の無いエントリ（旧バージョンが書いたもの、または永続化されていない legacy ID の commit の失敗）は従来どおり件数で扱う。
- push・後続 pull が `null` / `undefined` で reject した場合も、`"Request failed without an error"` という Error として他の失敗と同じ規則で記録する
  （以前は error の作成で例外になり、push 成功後でも commit が残って二重送信される、または dispatch が reject して tag が残ることがあった）。
- 未 follow の Entity への `pushAndCommit` は、`network.requests` に tag を残さずに reject する。
- 未 follow の Entity への `patch` は reject せず no-op になる。
- `patch` で sync-core が返す `needsPull` は、middleware では意図的に使わない（自動 pull しない。ADR-0003 の注記参照）。
- 失敗した `pull` は従来どおり reject し、`state.error` に記録しない。
- **push の送信中にその Entity の commits を書き換える・取り消すことはサポートしない**（公開 `LocalStateUpdater.revert` / `commit`、`phenyl/assign` /
  `phenyl/replace` での書き換え等。ID レビュー N2）。応答を受けたとき、送った commit が commits の先頭に並んでいなければ、
  応答は stale として扱われ（pull する）、ID で確定できない commit は deep equal で照合される（`commitIds` が外れた・整列が崩れた state、
  公開 `LocalStateUpdater.commit` の legacy ID の commit）。その結果、送った commit が残って次の push で再送される（二重適用）か、送っていない commit が等しい送信済みの操作と
  誤認されて除かれる（消失）ことがある。公開 `LocalStateUpdater.revert` は揃った `commitIds` の整列を保つ（ID-F1）ため、送った commit が ID を持ったまま残っていれば ID で除かれる
  （例: `[A, B]` の送信中に A を `revert` すると、以前は応答の後も B が残り次の push で B が二重に適用されたが、今は B が ID で除かれる。
  `sync-reliability-9.test.ts` の `[N2]`）。それでもサポート外であることは変わらない。commits を書き換えるのは、その Entity の push が終わってから（`network.requests` に tag が無いとき）にする。

## 8. 未解決の問題（Phase 2 以降）

- H7: 応答消失後の再送による二重適用（プロトコル制約、ADR-0004）。✅ Phase 6 で、重複排除するサーバーとの組み合わせでは解消（ADR-0012）。旧サーバー・ID を送らない設定では残る
- push の送信中にその Entity の commits を書き換える・取り消すと、二重適用・消失があり得る（§7。ID 導入前と同じ。サポート外として明文化）
- 永続化と再起動（ADR-0014）: ✅ durable / per-process の区別、検証つきの復元（`restoreLocalState`）、throttle つきの保存（`createPersistence`）、`resume()`。
  残るもの: 旧サーバーでの再起動後の二重適用（H7）、throttle の窓の中の変化の消失、送信中の `pushAndCommit` の操作のローカルからの消失
- H7 に近いもの: 確定済み ID レジストリはメモリのみのため、push 応答を LocalState に反映できなかった（書き込みが着地しない等）後にアプリを再起動すると、残った commit を再送し得る。✅ 重複排除するサーバーでは、再送は同じ ID で送られ飛ばされる（ADR-0012）
- Head-of-line blocking: 応答の返らない request が同一 Entity の後続通信を止める。✅ opt-in の `requestTimeoutMs` で解消（ADR-0009。既定はタイムアウト無しで従来どおり）。
  残るもの: タイムアウトした push / delete の結果は不明のままで、結果を示す遅れた応答（正しい形の成功応答、または適用していないことを示すサーバーの error）が来なければ
  `resolveUnknown` か follow し直すまでその Entity を push できない（クライアント側で作られた遅れた失敗では解除しない。応答が来ていない間は pull でも解除しない）。
  サーバーが結果を示さずに応答した場合（`"unknown"` の印、印の無い `InternalServer`、形の不正な応答）は pull で確認する。送信時の versionId が返れば解除するが、
  他のクライアントの書き込みで versionId が動いていると結果不明のまま（安全側）。間に pull すると、サーバーが適用済みだった操作が応答の処理まで head に二重に見える。
  ブロックの記録はメモリのみ（再起動で失われ、ブロックも外れる）。ID の無い状態から送った push は、reset 後の復元を保護しない（ADR-0009）
- stale push の後続 pull、または N2 の追いつき pull が失敗した場合・再 pull の上限（3 回）まで stale だった場合、次の pull 成功まで確定済み操作（N2 ではサーバーの最新状態）が head に現れない（`state.error` に「push 成功・後続 pull 失敗」として記録される）
- push 送信中に logout / reset があった場合、追いつき pull は行わない（状態は初期化済み。同じ Entity を再 follow した場合は、その時点のデータのまま）
- サーバーの `hasEntity: 1` 応答に `_PhenylMeta` が含まれる
- push / updateById の VersionDiff が operation を持たない
- commit の同一性を deep equal で判定することによる誤認。Operation ID のある commit では解消（§3）。ID の無い状態（旧バージョンが書いた状態の legacy ID）では残り、系譜をまたぐ誤認は generation 規則で防止
- （H8 は Phase 2 で Operation ID ベースにして解消。§4）

### 8.1 Phase 6: Operation ID によるサーバー側重複排除（ADR-0012）

- push は、送るすべての commit が信頼できる ID を持つとき `operationIds` を送る（`operationIdDedup`。既定 `"auto"`）。サーバーは version に `opId` を記録し、
  既に記録された ID がコマンドの先頭部分なら飛ばして残りを適用する（応答は Entity 全体。sync-core は従来どおり `origin = entity` とし、送った commit を ID で除く）。
- H7（NetworkFailed → repush）、再起動後の再送、`resolveUnknown("retry")` の後の push は、新サーバーなら 1 回だけ適用される。
- サーバーが重複排除することを応答（`appliedOperationIds`）で確かめた engine は、結果不明の push（ADR-0009）で Entity を止めず、次の push が同じ ID で再送して解消する。
  再送するのは、証明を得た後に送った push を、同じ base（Entity の versionId がその後動いていない）から送る場合だけ。
  再送の error は結果不明を解消しない。再送の成功応答に ID が無い（旧ノード）場合も解消する（二重適用したかもしれない。証明は取り消す）。
  pushAndCommit・delete・ID 無しや証明の前に送った push・versionId が動いた後の結果不明は従来どおりブロックする。
- サーバーの `respondWithOperationIds: false`（記録モード）は ID を記録・重複排除するが応答に載せない。新旧ノードが混在する間はこれを使う（ADR-0012「ローリングデプロイ」）。
- 残る制約: ID の窓（直近 100 version。H7・再起動後の再送で、base より前に適用され切り捨てられた操作は見つからない）、旧サーバー・旧ノード（証明を取り消し、再送しない）、
  legacy ID の commit を含む push（ID を送らない）、独自の `createOperationId`（`"on"` を指定しない限り送らない）。詳細は ADR-0012。

### 8.2 Phase 6: 競合の分類と通知（ADR-0015）

サーバーは push を最新版の上に適用する（サーバー側 rebase。`versionId` による競合検出はしない）。ライブラリは勝者を決めず（LWW にしない）、
サーバーの受信順をそのまま結果とし、観測した事象を Entity ごとに分類してアプリに**通知**する。要求 §5.4 との対応:

| §5.4 の区別 | 種類 | 検出 | 推奨する解決（`resolutions`） |
|---|---|---|---|
| (a) 自動で rebase できる変更 | `rebased`（通知のみ） | サーバーの他者の操作（push 応答の masterOps、pull・古い push 応答の後の pull の `operations`、VersionDiff の `operation`）とローカルの操作（送った操作、未送信の commits）の変更パスが重ならない | なし |
| (b) 同じプロパティへの競合 | `samePath`（`paths`） | 同じ比較でパスが重なる（`a.b` と `a.b.c`）。ローカルは送った操作と残っている commits（送信中・結果不明のものを含む）。自分の操作のエコーは除く。全体の Entity を返す応答では判定しない | まだ push していない commits が関わる: `keepLocal` / `discardLocal` / `dismiss`。送った操作だけ（サーバーは他者の後に適用済み）: `dismiss` |
| (c) 削除済み Entity への変更 | `deleted` | 追従中の Entity の push / pull / delete にサーバーが NotFound | `unfollow` |
| (d) Authorization による拒否 | `unauthorized`（`reason`: `unauthenticated` / `forbidden`） | Unauthorized / Forbidden。`authorize` が false の既定の応答は Unauthorized なので、権限不足を区別するには定義から Forbidden を投げる | `reauthenticate` → `retryPush`、`discardLocal` |
| (e) Validation による拒否 | `invalid` | `"Validation Failed."` で始まるサーバーエラー（型を問わない）、その他の BadRequest | `discardLocal`（同じ commits の再送はまた拒否される） |
| (f) 結果不明の操作 | `unknown`（`reason`） | 結果不明の push / delete（ADR-0009）、push 結果の書き込み不明、push 後の pull の失敗、pull のタイムアウト | `resolveUnknown` / `pull` |

- 競合ではないもの: NetworkFailed（`unreachedCommits` に入り再送の対象）、適用していないと分かった InternalServer、クライアントが作ったエラー。
- 事象は対応する LocalState の書き込みの直後に `onSyncEvent` で配る。現在の競合は `getConflicts` / `subscribeConflicts` / `useConflicts`
  （Entity と種類ごとに最新の一つ、メモリのみ。LocalState・action・request は増えない）。`state.error` は従来どおり。
- 消える時: push の確定（失敗の競合と、まだ push していない commits についての `samePath`）、pull の成功（`deleted` と pull で解消する `unknown`）、ブロックの解除（結果不明の `unknown`）、
  Entity の lineage の更新（follow・unfollow・delete・`resolveUnknown`・logout・reset）、`dismissConflict`。
- 解決の補助は既存の操作の組み合わせ: `keepLocal`（push。`samePath` は確定で消える）、`discardLocal`（確定済み origin で follow し直して pull）、
  `retryPush`（結果不明があるときは、重複排除が証明済みなら安全な再送として push、そうでなければ拒否。`acceptDoubleApply: true` のときだけ
  `resolveUnknown("retry")` の後に push）。

## 9. 2 回目のレビューで判明した未解決事項（次の実装候補）

| ID | 重要度 | 内容 | 対応案 |
|---|---|---|---|
| N1 | 中 | stale push 後の追従 pull 自体が stale（その間に別の VersionDiff が到着）だと、確定済み commit を除去したまま pull されず、アプリに通知もない | ✅ 修正: 現在の versionId から再 pull（合計 3 回まで）。上限到達・失敗時は commit を除去し push の tag で error を記録（§7）。テスト: `sync-reliability-4.test.ts` の `[N1] stale push: the follow-up pull is itself made stale by a VersionDiff`（"fixed (was BUG): the stale pull is retried from the current versionId; head == server with A applied once" ほか）, `[N1] retries exhausted` |
| N2 | 中〜低 | push 中に古いスナップショットで再 follow された場合、成功応答を（正しく）破棄するが pull もしないため、次の pull までサーバーより古い状態が残る | ✅ 修正: 破棄した成功応答について、Entity が follow 中なら同じ dispatch 内で新しい系譜を pull で追いつかせる（§7。当初は pull 1 回だったが、N2-R1 で stale 時に合計 3 回まで再 pull するよう変更）。テスト: `sync-reliability-4.test.ts` の `[N2] a discarded successful push response: the new lineage is caught up by a pull`（push / commitAndPush / pushAndCommit / repush、pull 失敗、再度の再 follow、logout、unfollow・失敗応答では pull しないこと） |
| N2-R1 | 中 | （N1/N2 修正のレビュー）N2 の追いつき pull が 1 回限りで、VersionDiff で stale になると黙って破棄され、origin がサーバーより古いまま残る | ✅ 修正: N1 と同じ再 pull ロジック（`pullUntilApplied`、合計 3 回まで）を共有。上限到達・失敗時は push の tag で error（§7）。テスト: `sync-reliability-5.test.ts` の `[R1] the N2 catch-up pull is made stale by a VersionDiff` |
| N2-R2 | 中 | （同）push 送信中に logout → 別セッションの setSession → 再 follow すると、追いつき pull が新しいセッションの sessionId で送られ、失敗すると logout 前の push の tag で新しいセッションに error が記録される | ✅ 修正: 送信時の epoch を記録し、logout / reset をまたいだら追いつき pull・N1 の再 pull・error 記録をしない（§7）。logout を経ない別セッションへの切り替えや同じセッション内の再 follow では、現在のセッションで追いつく。テスト: `sync-reliability-5.test.ts` の `[R2] the catch-up does not cross a logout / reset boundary`。`sync-reliability-3.test.ts` の reset / logout 後の再 follow のテストは「追いつき pull しない」に変更 |
| N2-R3 | 低 | （同）後続 pull の失敗が pull の生のエラーとして push の tag に記録され、push 自体の失敗と区別できない（アプリが再 commit すると二重適用） | ✅ 修正: `type` / `at` / 形は維持し、message を「Push succeeded, but the follow-up pull failed: …」にする（§7）。テスト: `sync-reliability-5.test.ts` の `[R3] a failed follow-up pull after a successful push is distinguishable` |
| N2-R4 | 低 | （N1/N2 修正の 2 回目のレビュー）push・後続 pull が `null` / `undefined` で reject すると error の作成で例外になる。N1 では commit が残りサーバー適用済みの操作を再送して二重適用、N2・通常の push 失敗では dispatch が reject し tag が `network.requests` に残る | ✅ 修正: reject 理由を Error に正規化し、追いつき pull も例外処理の対象に含める（§7）。テスト: `sync-reliability-5.test.ts` の `[R4] a request that rejects with null / undefined` |
| N3 | 低 | `phenyl/reset` の直後に `phenyl/replace(保存済み状態)` を行うと、送信中の commit が復元されて再送され、サーバーで二重適用される | ✅ 修正（Phase 2、ADR-0007）: 破棄した成功応答の ID を確定済み ID レジストリに記録し、次の push は復元された commit を送らずに除去して pull する（§7）。テスト: `sync-reliability-7.test.ts` の `[N3]`（Redux のみ。`phenyl/replace`）。アプリ再起動をまたぐ場合は残る（H7 と同類） |
| N4 | 低 | 再 follow 後も unreachedCommits と `isOnline: false` が残り、repush が新しい系譜の commit を送る（H8 の残り） | ✅ 修正（Phase 2）: follow / followAll / setSession・login（user あり）で該当 Entity のエントリを除去。エントリは ID ベースになり、repush は ID の無くなったエントリを送信せずに除去する（§7）。`isOnline` は Entity ごとではないため変えない。テスト: `sync-reliability-2.test.ts` の `fixed (was BUG, N4): re-follow ...`、`sync-reliability-7.test.ts` の `[N4]`・`[H8]` |
| N5 | 低 | delete 成功応答には系譜チェックがない（送信中に再 follow しても unfollow される） | 仕様として明文化しテスト追加 |
| — | 低 | 不正な push 応答で例外が出た場合、サーバー適用済みの commit が残り再送で二重適用し得る（H7 と同類） | ✅ Phase 6（ADR-0012）: 重複排除するサーバーでは再送が同じ ID で送られ飛ばされる。不正な応答はレジストリに記録しない（§7）のは従来どおり |
| F1 | 中 | push 応答の書き込みが着地しない（下流の middleware が例外を投げる等）と、サーバー適用済みの commit が LocalState に残り、次の push で二重適用される（§7） | ✅ 修正（Phase 2）: 応答を適用可能と判定した時点（書き込みの前）で ID を確定済み ID レジストリに記録し、次の push は送らずに除去して pull する。テスト: `sync-reliability-6.test.ts` の `fixed (was BUG, F1 residual)`。アプリ再起動をまたぐ場合は残る |
| ID-N1 | 中 | （Operation ID の検証レビュー）ID の整列の崩れを検出する「同じ ID・別の操作」判定が deep equal だけだったため、LocalState の JSON コピー（`undefined` 値・Date を含む操作）が自分の ID と矛盾し、確定済みの commit を再送した（push 送信中の `phenyl/replace(JSON コピー)`、F1 の後の JSON コピー。二重適用） | ✅ 修正: (a) 公開 `LocalStateUpdater.commit` / `revert` が `commitIds` を `$unset` する（整列の崩れの根本原因。ID-F1 以降は揃った ID の整列を保ち、揃っていない ID だけを `$unset`）。(b) 判定は JSON コピー同士の deep equal でも等しければ一致とする（§3。JSON 化できなければ矛盾のまま）。テスト: `sync-reliability-9.test.ts` の `[N1]`、sync-core `entity-sync.ids.test.ts` |
| ID-N2 | 中〜低 | （同）push 送信中の revert 等で送った commit が先頭でなくなると、再送され得る | サポート外として明文化（§7）。(a) により公開 `LocalStateUpdater` での書き換えは ID 導入前と同じ判定に戻る（ID-F1 以降、揃った ID のある state の公開 `revert` は ID を保つため、`[A, B]` の送信中の A の revert では B が ID で除かれる）。テスト: `sync-reliability-9.test.ts` の `[N2]`（現状の挙動を固定） |
| ID-N3 | 低 | （同）`phenyl/replace` で tag が消えた後の push 応答の書き込みで subscriber が投げると、その例外の message のまま push の tag で記録され、push の失敗と区別できない（アプリが再 commit すると二重適用） | ✅ 修正: message に `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` を付ける（§7）。テスト: `sync-reliability-8.test.ts` の `[R7]` |
| ID-N4 | 低 | （同）engine のメモリ上の記録が増え続ける（drop-pull 失敗の tag 対応、確定済み ID レジストリの Entity 数） | ✅ 修正: tag 対応は操作の終了時（repush は全エントリの終了時）と logout / reset で忘れる。レジストリは Entity 数を 1000 に制限（commits のある Entity は忘れない。§7）。テスト: client `engine.test.ts`・`operation-ids.test.ts`、`sync-reliability-9.test.ts` の `[N4]` |
| ID-F1 | 低〜中 | （ID-N1 (a) のレビュー）F1（push 応答の書き込みが着地しない）の後、公開 `LocalStateUpdater.commit` / `revert` が `commitIds` を `$unset` するため、確定済み ID レジストリが残った commit を ID で見つけられず再送した（二重適用）。例: `[A]` で F1 → `commit(C)` + `revert([C])` → push で A を再送、`[A, B]` の push(1) で F1 → `revert([B])` + `commit(C)`、F1 → `commit(C)` のみ | ✅ 修正: `commitIds` が揃っている場合、公開 `commit` は新しい legacy ID を `$push` し、公開 `revert` は除いた commit と同じ位置の ID を除く（他の commit の ID を保つ。§3）。揃っていない・無い場合だけ従来どおり `$unset`。テスト: `sync-reliability-9.test.ts` の `[ID-F1]` `[N1 (a)]` `[N2]`、`local-state-updater.characterization.test.ts`。残るもの: アプリが commits / `commitIds` を自分で書き換えて ID が外れた場合と、legacy ID の commit（公開 `commit` で加えた commit 自身など）の F1 は従来どおり再送する（§7。`[ID-F1]` の documented） |
