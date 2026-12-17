# 同期処理（Synchronization）

Phenyl の Git-like synchronization の規則、現行実装で確認した不具合、現行プロトコルの制約、仕様とテストの対応をまとめる。

- 「確認済み」= 再現テストで観測した事実。「推測」= コードからの推論で未検証。
- テスト:
  - 旧挙動の記録と再現: `modules/redux/test/spec/sync-reliability.test.ts`（H1–H5）, `sync-reliability-2.test.ts`（H6–H11）
  - 純粋関数: `modules/sync-core/test/*.test.ts`
  - 新旧差分: `modules/redux/test/differential/legacy-vs-core.test.ts`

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
- **VersionDiff**（WebSocket 配信）: `updateById` / `push` 由来のものは `operation` を持たない。`updateMulti` 由来のみ持つ。
  push の `prevVersionId` は複数 operation の場合、中間のバージョンになる。

## 3. クライアント側の規則（`@phenyl/sync-core`）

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

commit の同一性は「参照一致 → deep equal」で判定する。**制約**: 送信中に reset 等で commits が置き換わり、同一内容の操作が再度 commit された場合、
それを確定済みと誤認し得る（`sync-core` のユニットテストで固定）。クライアント内部 Operation ID（Phase 2）で解消する。

## 4. 現行実装（v4.2.0 `@phenyl/redux`）で確認した問題

| ID | ケース | 判定 | 旧挙動（確認済み） | Phase 1 後 |
|---|---|---|---|---|
| H1 | push 中に commit B、差分応答 | 正常 | origin に A、commits=[B] | 同じ |
| H1' | 同上、Entity 全体の応答 | **バグ** | B が消える（commits=[]） | ✅ 修正（残りの commit を保持） |
| H2 | VersionDiff（patch）適用 | **バグ** | versionId だけ進み origin 不変。以後の pull でも回復しない | ✅ 修正（operation があり prevVersionId 一致時のみ適用、それ以外は無視）。ただし実サーバーの VersionDiff の多くは operation を持たないため、実質「無視」になる。アプリは pull が必要 |
| H3 | 同一 Entity への並行 push | **バグ** | 2 本目が [A,B] を同じ versionId で送信し、サーバーで A が二重適用 | ✅ |
| H4 | push 中に pull 応答が先着 | **バグ** | origin に A が二重適用 | ✅ 修正（直列化） |
| H5 | 全体応答の pull、ローカル commit あり | **バグ** | 未確定 commit が消える | ✅ 修正 |
| H6 | logout 後に push 応答 | **バグ** | エラーが記録される／全体応答ではログアウト済みユーザーの Entity が復活 | 🟡 Entity が存在しない場合は応答を破棄。同じ Entity を再 follow 済みの場合は未対応（Phase 2: session epoch） |
| H7 | サーバー保存後に応答消失 → repush | **プロトコル制約** | サーバーで二重適用 | 未解決（ADR-0004） |
| H8 | unreachedCommits の件数管理 | **バグ（一部）** | 古い push の成功で新しい失敗分が消える／unfollow 済み Entity で repush が詰まる 等 | 未解決（Phase 2 で Operation ID ベースに置換） |
| H9 | pushAndCommit 中の commit B | **バグ** | B が消える（送信数で slice するため） | ✅ 修正 |
| H10 | network.requests の順序逆転 | 正常 | — | — |
| H11 | 古い pull 応答が push 後に到着 | **バグ** | versionId が巻き戻り、次の pull で二重適用 | ✅ 修正（残りの commit を保持）1 |

その他（確認済み・未修正）:

- `pull` / `logout` は失敗時に dispatch が reject し、`state.error` に記録されない（他の action と非対称）。互換性のため維持。
- repush 成功後も `network.isOnline` が true に戻らない。
- pushAndCommit の NetworkFailed は offline / unreachedCommits を設定しない。
- `ActionCreator.setSession(session, user)` は versionId を渡せないため user を follow しない。

## 5. 通信障害の扱い（現行プロトコルでの方針）

| 障害 | 判定可能性 | 方針 |
|---|---|---|
| 送信前の失敗 | 可能（NetworkFailed かつ未送信） | commits に残し再送してよい |
| サーバー処理中の失敗（4xx/5xx 応答あり） | 可能 | サーバーはロールバック済み。commits に残す。Authorization / Validation 拒否はアプリに通知 |
| 保存成功後の応答消失・タイムアウト | **不可能** | 「結果不明」。非冪等操作の自動再送は二重適用の危険（H7）。Phase 6 の Operation ID で解決 |
| オフライン復帰 | — | pull してから push（versionId を最新化） |
| 再起動 | — | LocalState の永続化に依存。commits は保持されるが送信中だったかは不明（結果不明扱い） |
| セッション失効 | 可能（401 系） | commits を保持し、再ログイン後に push |
| ログアウト後の遅延応答 | 可能 | Entity が存在しない場合は応答を破棄（Phase 1）。Phase 2 で session epoch |

## 6. 仕様とテストの対応（Specification Coverage）

| 仕様 | テスト | 状態 |
|---|---|---|
| I1 head 整合 | sync-core property test（全ステップで検査） | ✅ |
| I2 commit 消失なし | sync-core property / redux H1', H5, H9 | ✅ |
| I3 二重適用なし（クライアント） | sync-core property（一意トークンの `$push`） / redux H4, H11 | ✅ |
| I3 二重適用なし（サーバー、並行 push） | redux H3 | ✅ |
| I3 二重適用なし（応答消失） | redux H7 | ❌ プロトコル制約 |
| I4 origin = サーバースナップショット | sync-core property | ✅ |
| I5 巻き戻りなし | sync-core property / redux H11 | ✅ |
| セッション間の混入なし | redux H6 | 🟡 Entity 不在時のみ |
| 無関係な Entity の参照維持 | sync-core（同一参照返却） | 🟡 Redux 全体では未検証 |
| 認可・検証拒否の区別 | — | ❌ 未検証 |
| 同一プロパティ競合の検出 | — | ❌ 未実装 |

## 7. Phase 1 で導入した Redux middleware の挙動変更（互換性リスク）

- 同一 Entity の通信（push / commitAndPush / pushAndCommit / repush / pull / delete）は直列化される。
  - 待機中の request の tag は、実行開始時に `network.requests` に入る（commitAndPush は dispatch 時）。
  - `push` の `until` は実行開始時点の commits に対して数える。
  - 応答が返らない request は、その Entity の後続の通信をすべて止める（タイムアウトは Transport の責務。Phase 2）。
- stale な push 応答の後は、同じ dispatch の中で pull を行ってから resolve する。
- 未 follow の Entity への `patch` は reject せず no-op になる。
- 失敗した `pull` は従来どおり reject し、`state.error` に記録しない。

## 8. 未解決の問題（Phase 2 以降）

- H7: 応答消失後の再送による二重適用（プロトコル制約、ADR-0004）
- H8: unreachedCommits の件数ベース管理（unfollow 済み Entity で repush が reject し続ける、再 follow 後に古いエントリが残る）
- サーバーの `hasEntity: 1` 応答に `_PhenylMeta` が含まれる
- push / updateById の VersionDiff が operation を持たない
- commit の同一性を deep equal で判定することによる誤認（Operation ID で解消）
