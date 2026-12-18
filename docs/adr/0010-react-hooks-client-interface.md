# ADR-0010: React Hooks は最小の client インターフェース（`PhenylReactClient`）に依存し、購読と通信を分ける

- Status: Accepted
- Date: 2026-12-18
- Related: ADR-0007, ADR-0008

## Context

Phase 4 で `@phenyl/react` を追加する。要件:

1. `useEntity('user', id)` のように Entity 単位で LocalState を購読し、無関係な書き込みで再 render しない。
2. ローカル状態の購読とネットワーク取得を明確に分ける（`architecture.md` §6）。
3. Redux（`@phenyl/redux`）を状態保持先にしたまま Hooks を併用できるようにする（段階的移行。Redux アダプターは Phase 3）。
4. React Native で動く（DOM 非依存）。

Hooks が依存する client の形として次を検討した。

- A. `@phenyl/client` の `PhenylClient<TM>` クラスに直接依存する。
- B. Hooks が使うメンバーだけの構造的インターフェース `PhenylReactClient<TM>`（`getState` / `subscribe` / `entity`）に依存する。
- C. `Store<LocalStateOf<TM>>` と、操作を dispatch する関数群を別々に受け取る。

## Decision

B を採用する。

```ts
interface PhenylReactClient<TM> {
  getState(): LocalStateOf<TM>;
  subscribe(listener: () => void): () => void;
  entity<EN extends EntityNameOf<TM>>(name: EN, id: string): EntityHandle<TM, EN>;
}
```

契約:

- `getState()` は LocalState が変わらない限り同じ参照を返す（`useSyncExternalStore` の要件）。
- `entity(name, id)` は同じ Entity に同じ handle を返し、`handle.subscribe` は参照として安定する。
  `handle.info()` はその Entity の info が変わらない限り同じ参照を返し、`handle.subscribe` の listener はその参照が変わったときだけ呼ばれる。
  - Redux の reducer は変化のない書き込みでも参照を保つとは限らない（ADR-0008）。Hooks は LocalState 全体の参照ではなく、
    Entity ごとの info の参照と selector の結果の等価性（`isEqual`）で再 render を判定するので、その場合も余分な再 render は起きない。
- `PhenylClient<TM>` はこのインターフェースを満たす（型テスト `modules/react/type-test/hooks.tsx`）。
  クラスは private メンバーを持つため、A では plain object のアダプターを渡せない。B なら Redux アダプターは
  `getState` / `subscribe` を Redux store から、`entity()` の handle を dispatch で実装すればよい。

Hooks の分担:

- 購読（通信しない）: `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`。すべて `useSyncExternalStore`。
  snapshot は状態の参照ごとにキャッシュし、selector の結果は `isEqual` で前回と等しければ前回の参照を返す。
- 通信（明示的）: `useQuery(fn, deps)` / `useCommand(fn)`。`fn` は client を受け取る利用者の関数。
  `SyncTransport` は push / pull / login / logout / delete しか持たず（find / customQuery が無い）、client も transport を公開しないため、
  取得処理は利用者が書く（例: `api.get` → `client.entity(...).follow`）。`useQuery` は effect 内でのみ実行し、
  古い実行（deps 変化・refetch・アンマウント）の結果を捨てる。`useCommand` の `run` は reject せず `{ ok, data | error }` で resolve する。
- 型付け: `createPhenylHooks<TM, C>()` が TypeMap と client 型で型付けした同じ Hooks を返す（実体は共通、context も一つ）。
  未知の Entity 名は型エラー。`PhenylProvider` は任意の TypeMap の client を受け取れるよう `AnyPhenylReactClient` を受ける。

C は、操作の集合（commit / push / pull / follow ...）を Hooks 側で再定義することになり、`EntityHandle` と重複するため採らない。

## Consequences

- `@phenyl/react` の実行時依存は `react`（peer）・`@phenyl/client`（`FOLLOW_UP_PULL_ERROR_PREFIX` 等の定数と型）・`@phenyl/interfaces`・`sp2`（型）のみ。
  DOM API と `react-dom` は使わない（build は DOM 型なし、oxlint と `rn-compat` テストで検査）。
- Redux アダプター（Phase 3）は `PhenylReactClient` を実装すれば Hooks をそのまま使える。`connect` / Redux の `useSelector` と新 Hooks が同じ状態を見る。
  → 実装済み: `createReduxPhenylClient`（ADR-0011）。
- `useSyncStatus` の `requests` と `error` は client 全体の値（LocalState は network request と error を Entity に紐づけていない）。
  `useSyncStatus(name, id)` で範囲を指定しても `error` は別の Entity・別の操作の失敗であり得る。`id` には Entity 名を必須にする
  （`id` は Entity 名ごとにしか一意でない。型の overload と実行時の throw）。`id: null` は `useEntity` と同じく「Entity なし」。
- `state.error` は一つの slot で、最後の失敗に上書きされる。`errorKind` / `mustNotRecommit` は最新のエラーしか表さないので、
  `pushResultUnknown` の後に別の操作が失敗すると `mustNotRecommit` は `false` に戻る（push の block は client 内に残る）。
  `false` は「再 commit してよい」ことを意味しない。失敗した commit は残るので、アプリケーションは再 commit せず push し直す。
- `errorKind: "timeout"` は `useSyncStatus` からは得られない。timeout した pull は reject し `state.error` に書かれない
  （push / delete の timeout は `pushResultUnknown` / `deleteResultUnknown`）。`syncErrorKind(query.error)` でだけ判定できる。
- **`useCommand` は push / delete / login の失敗を検出できない。** client のこれらの操作は通信の失敗で reject せず、
  `state.error`（`actionTag` = その操作の request tag）に記録して resolve する。request tag は client 内部で生成され
  （`EntityHandle.push(): Promise<void>`）呼び出し側に返らないため、Hooks は `state.error` が自分の呼び出しのものか判別できない。
  `push` 後に `state.error` を読む方式は、以前のエラー・並行する操作のエラーを誤って帰属させ、`followUpPull` /
  `pushResultWriteUnknown`（push 自体は成功）も失敗と見なすので採らない。呼び出しごとの成否（`usePush` など）は、
  client が操作の結果（例: `{ tag }` や `"confirmed" | "failed" | "unknown" | "nothing"`）を返す API を持ってから追加する。
  → 追加済み: `@phenyl/client` の `pushWithOutcome` / `deleteWithOutcome` など（engine が分岐した場所で記録した `OperationOutcome` を返す）と、
  その上の `usePush(name, id)` / `useDelete(name, id)`（と、結果不明からの出口の `useResolveUnknown(name, id)`。ADR-0009）。`useCommand` の docs はこれらを勧める。`PhenylReactClient` には加えない
  （最小インターフェースを広げないため。メソッドの無い client では呼び出しが `error` になる）。
- `useQuery` の結果は現在の `deps` / `enabled` を key として render 中に導出する。保存した状態は key 付きで、別の key の状態
  （前の `deps` の `data` / `error` / `success`）は表示しない。`data` を残すのは同じ key の `refetch` だけ。
- `useCommand` は「マウント済み」フラグで状態更新を止めない。子の mount effect（親の effect より先に走る）から `run` されても
  `running` / `success` が表示される。アンマウント後の更新は React が無視する。
- React 18（サポートの下限）でも同じテストを実行する（`modules/react-react18`: React 18 と、その peer で入れた
  `@testing-library/react` に alias して `modules/react/test` を実行。`turbo test` に含まれ、alias が効いていなければ
  `test/react-version.test.ts` が失敗する）。
- `useQuery` は StrictMode（開発時）でマウント時に 2 回実行される。`fn` は冪等にする（pull / follow はそう）。重複排除やキャッシュ（react-query 的な機能）は持たない。
- `useEntities(name)` は Entity 名の全 info を走査するため、状態の変化ごとに O(件数) の計算をする（再 render はしない）。必要になれば Entity 名単位の購読を client に追加する。
