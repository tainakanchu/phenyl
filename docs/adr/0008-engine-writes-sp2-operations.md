# ADR-0008: sync engine は sp2 の operation（`apply(ops)`）で状態を書き込む

- Status: Accepted
- Date: 2026-12-18
- Related: ADR-0002, ADR-0007

## Context

Phase 2 で `SyncEngine` を Redux middleware から抽出し、Redux 以外の Store（`createLocalStore`）にも書き込めるようにした。
engine から Store への書き込み口の形として、当初の設計案（`architecture.md` §4）は
`setState(updater: (prev) => next)` を想定していた。抽出の結果、engine の書き込みはすべて
`LocalStateUpdater` が作る sp2 の `GeneralUpdateOperation[]` になっており、Redux ではそれを
`phenyl/assign` action として reducer（`update(state, ...ops)`）に渡している。

選択肢:

1. `SyncWriter<W> { apply(ops): W; reset(): W }` — sp2 operation の列を渡す。
2. `setState(updater)` — 次の状態を計算する関数を渡す。

## Decision

選択肢 1 を採用する。

- **単一の計算経路**: engine が作る operation は Redux（`phenyl/assign` → reducer の `update`）でも単体 Store
  （`createLocalStore().apply` → 同じ `update`）でも同じものが同じ関数で適用される。`updater` 方式にすると
  Redux 側は operation、単体 Store 側は関数という二つの経路ができ、「同期ロジックを重複させない」要件の検証が難しくなる。
- **既存の action 形式との互換**: `phenyl/assign` の payload（operation 列）は既存の Redux 利用者（ログ・devtools・
  redux-persist の migrate 等）から見える形式であり、維持する必要がある。engine が operation を出力する限り、Redux アダプターは変換なしでそれを dispatch できる。
- **永続化された状態との互換**: 書き込みは LocalState の形式に対する sp2 operation に限られるため、
  LocalState の形式（redux-persist 等で保存されたもの）を変えずに Store の実装を差し替えられる。ADR-0007 の `commitIds` のような追加も operation で表現する。
- **直列化可能**: operation はデータなので、記録・再生・差分テストに使える。

`apply` は同期的に状態を更新しなければならない（engine は書き込み直後に `getState()` を読む）。
空の operation 列でも呼ばれる。そのとき通知するかどうかは Store の選択で、Redux アダプターは従来どおり
action を dispatch し、`createLocalStore` は同一参照を保ち通知しない。

## Consequences

- engine の書き込みは sp2 で表現できるものに限られる。表現できない変更が必要になった場合は `LocalStateUpdater` 側で operation に落とす（例: 配列の置き換えは `$set`）。
- 単体 Store は `update` の結果に対し参照の再利用（deep equal な部分は前の参照を使う）を行い、変化のない書き込みで同一参照を返す。Redux の reducer はこれを行わない（従来どおり）。値としては同一の状態になる。
- `setState(updater)` 型の外部 Store（zustand 等）へ書き込む場合は、`apply(ops)` を `setState(prev => update(prev, ...ops))` で実装すればよい。
