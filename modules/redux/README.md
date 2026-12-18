# @phenyl/redux

State synchronization among Phenyl CentralState(server) and LocalState(client) using Redux.

## usage
Apply phenyl middleware to redux middleware.
PhenylHttpClient instance is required to create phenyl middleware for synchronization with CentralState(server).

```js
import { createMiddleware, reducer } from "@phenyl/redux";
import { createStore, applyMiddleware } from "redux";
import PhenylHttpClient from "@phenyl/http-client";

const httpClient = new PhenylHttpClient({ url: "localhost:8080" });
const middleware = createMiddleware({ client: httpClient });
const enhancer = applyMiddleware(middleware);
const store = createStore(reducer, enhancer);
```

## 例外と reject（注意）

store の subscriber（またはこの middleware より後ろの middleware）が engine の書き込み中に例外を投げると、
dispatch した `phenyl/push` / `phenyl/commitAndPush` / `phenyl/pushAndCommit` / `phenyl/repush` の Promise は、操作の終了後にその例外で reject する。
**この reject は「適用されなかった」を意味せず、push の結果について何も示さない**（commit が適用済みで push もサーバーで確定済みのことがある）。
`.catch(() => 再試行)` で同じ operation を commit し直すと二重適用になる。push 自体の失敗は reject せず `state.error`
（`actionTag` がその action の tag）に記録される。reject の値が自分の subscriber / middleware の例外と同一（`===`）かで区別し、
再試行の要否は LocalState（未確定の commit は Entity の `commits` に残る。再 commit ではなく push を使う）で判断すること。
詳細は `docs/synchronization.md` §7。

## 結果不明の push / delete（`phenyl/resolveUnknown`）

push / delete の結果が不明な Entity（`state.error` が `isPushResultUnknownError` / `isDeleteResultUnknownError`。ADR-0009）は、
結果が分かるまで push が拒否される。明示的に解くには次を dispatch する（`@phenyl/client` の `resolveUnknown` と同じ）。

```js
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "retry"));   // commit は残り、push し直せる（二重適用の危険を受け入れる）
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "discard")); // 送った commit を除いてから pull する
```

ブロックはプロセス内のメモリだけにあり、アプリを再起動すると外れる。

## Installation

```sh
npm install @phenyl/redux
```
