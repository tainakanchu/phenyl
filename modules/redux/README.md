# @phenylene/redux

State synchronization among Phenyl CentralState(server) and LocalState(client) using Redux.

## usage
Apply phenyl middleware to redux middleware.
PhenylHttpClient instance is required to create phenyl middleware for synchronization with CentralState(server).

```js
import { createMiddleware, reducer } from "@phenylene/redux";
import { createStore, applyMiddleware } from "redux";
import PhenylHttpClient from "@phenylene/http-client";

const httpClient = new PhenylHttpClient({ url: "localhost:8080" });
const middleware = createMiddleware({ client: httpClient });
const enhancer = applyMiddleware(middleware);
const store = createStore(reducer, enhancer);
```

## React Hooks と併用する（`createReduxPhenylClient`）

Redux store を状態保持先にしたまま `@phenylene/react` の Hooks を使うには、store から client を作って `PhenylProvider` に渡す。
client は `@phenylene/sync-client` の `PhenylClient` と同じ API（`entity(name, id)`、`pushWithOutcome` / `deleteWithOutcome`、`resolveUnknown` など）を持つ。

```js
import { createRedux } from "@phenylene/redux";
import { createStore, combineReducers, applyMiddleware } from "redux";

const phenylRedux = createRedux({ client: httpClient }); // storeKey 既定 "phenyl"
const store = createStore(
  combineReducers({ phenyl: phenylRedux.reducer, todos }),
  applyMiddleware(phenylRedux.middleware)
);
const client = phenylRedux.connect(store); // = createReduxPhenylClient(store, { storeKey: "phenyl" })

await client.entity("memo", id).commit({ $set: { body: "hi" } }); // phenyl/commit を dispatch
const outcome = await client.pushWithOutcome({ entityName: "memo", id }); // phenyl/push を dispatch
// outcome.status: "confirmed" | "failed" | "unknown" | "nothing"、outcome.tag は dispatch した action の tag
```

- 状態は Redux store の `state.phenyl` だけ。`client.getState()` はその参照を返し、`client.subscribe` は `state.phenyl` が変わったときだけ通知する。
- 操作は従来の action を `store.dispatch` する（直接 dispatch した場合と同じ action。phenyl middleware より前の middleware には `phenyl/commit` / `phenyl/push` が、
  後ろの middleware・reducer・DevTools には engine の書き込み `phenyl/assign` が届く）。同期ロジックは middleware の中の engine だけ。
- `connect` / `createReduxPhenylClient` は phenyl middleware を適用した store が必要（無ければ throw）。client は生成時に内部 action
  `phenyl/@@connect`（`CONNECT_ACTION_TYPE`）を dispatch し、phenyl middleware がそれに答える（reducer には届かない。前に置いた middleware には見える）。
  phenyl middleware より前の middleware は `phenyl/@@connect` を同期的に `next` に渡す必要がある（`await` の後で `next` を呼ぶ middleware では、原因を示して throw する）。
  `next` の戻り値を捨てる middleware があっても接続はできる。reducer を `storeKey` に置いていなければ生成時に throw する。
- 操作（`*WithOutcome` を含む）は、phenyl middleware より前の middleware が action をそのまま `next` に渡し、その戻り値を返すことを前提とする
  （redux-thunk / redux-saga / redux-logger はそう）。戻り値を捨てる middleware があると、操作は完了前に resolve し、outcome は `nothing` になる。
  `applyMiddleware` の外側で `dispatch` を包む enhancer も、内側の `dispatch` の戻り値を返すこと。
- 設計: `docs/adr/0011-redux-backed-client.md`。画面単位の移行手順: `docs/migration.md`「Redux からの段階的移行」。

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
結果が分かるまで push が拒否される。明示的に解くには次を dispatch する（`@phenylene/sync-client` の `resolveUnknown` と同じ）。

```js
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "retry"));   // commit は残り、push し直せる（重複排除しないサーバーでは二重適用の危険を受け入れる）
store.dispatch(actions.resolveUnknown({ entityName: "memo", id }, "discard")); // 送った commit を除いてから pull する
```

ブロックはプロセス内のメモリだけにあり、アプリを再起動すると外れる。

重複排除するサーバー（Phase 6、ADR-0012）では、push は commit の Operation ID を `operationIds` として送り、サーバーが重複排除することを確かめた後は
結果不明の push を次の push が同じ ID で再送して確定する（`createRedux({ client, operationIdDedup })`。既定 `"auto"`、`"off"` で従来どおり。詳細は `@phenylene/sync-client` の README）。

## 競合の通知（ADR-0015）

`createReduxPhenylClient(store)` の `onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict` と解決の補助
`keepLocal` / `discardLocal` / `retryPush` は、middleware の engine の事象を読む（`@phenylene/sync-client` README「競合の分類と通知」）。
事象のための action は dispatch しない（Redux DevTools に流したい場合は `onSyncEvent` の中でアプリの action を dispatch する）。
request 単位の事象（ADR-0016）は `onDevtoolsEvent` で読める。`@phenylene/devtools` の `createSyncRecorder(client)` や
`connectReduxDevtools(client)` に Redux-backed client をそのまま渡せる（store の DevTools の `phenyl/*` action とは別のインスタンスで表示）。
`discardLocal` は `phenyl/follow`（確定済みの origin）と `phenyl/pull`、`keepLocal` / `retryPush` は `phenyl/push`（`retryPush` は `acceptDoubleApply: true` のときだけ先に `phenyl/resolveUnknown`）を dispatch する。

## Installation

```sh
npm install @phenylene/redux
```
