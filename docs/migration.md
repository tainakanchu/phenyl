# 移行ガイド

現行 Phenyl（v4.x, `@phenyl/redux` 利用）から段階的に移行するための方針。
**現時点で利用者が対応すべき破壊的変更はない。**

## 方針

1. データ形式（LocalState、HTTP プロトコル、MongoDB の `_PhenylMeta`）は Phase 5 まで変えない。
2. 公開 API は追加のみ。削除・改名は deprecation 期間を設ける。
3. 挙動の変更は「バグ修正」として `synchronization.md` と CHANGELOG に明記する。

## Phase 1 で変わる挙動（バグ修正）

`@phenyl/redux` の middleware が `@phenyl/sync-core` を使うようになり、以下の挙動が変わる。
いずれも以前はデータ消失・二重適用・サーバーとの恒久的な乖離を起こしていたもの。

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| push 中に commit した後、サーバーが Entity 全体を返した | 後から commit した操作が消える | 後から commit した操作は未確定として残る |
| pull でサーバーが Entity 全体を返した | 未確定 commit がすべて消える | 未確定 commit を新しい origin に再適用 |
| `patch`（VersionDiff）適用 | versionId だけ進み、操作は適用されない（以後 pull しても取り戻せない） | operation があり prevVersionId が一致する場合のみ適用。それ以外は無視（versionId を進めない） |
| push 送信後に pull 等で versionId が進んでいた | origin に二重適用される | 確定した commit を取り除き、origin は変えずに pull し直す |

詳細と根拠となるテストは `synchronization.md` を参照。

### アプリケーション側で確認すべきこと

- `patch` を受けて「versionId が進んだこと」に依存したコードがある場合は見直すこと（旧挙動は不正確）。
- LocalState の形状は変わらないため、redux-persist 等で永続化された状態はそのまま読み込める。

## 将来の移行（構想）

- Phase 3: `createRedux`（= `createPhenylRedux`）は維持したまま内部を sync engine に置き換える。
- Phase 4: Redux store を状態保持先にしたまま、新しい React Hooks を併用できるようにする。
  画面単位で `connect` / `useSelector` から `useEntity` へ移行し、最後に Redux を外す。
- Phase 6: Operation ID を含む新プロトコルはサーバー・クライアントの双方が対応した時点で有効化する（optional フィールドとして追加）。
