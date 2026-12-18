# ADR-0011: Redux store を状態保持先とする client（`createReduxPhenylClient`）

- Status: Implemented（Phase 3）
- Date: 2026-12-18
- Related: ADR-0008, ADR-0009, ADR-0010

## Context

既存の Redux アプリが `@phenyl/react` の Hooks を併用しながら画面単位で移行できるようにする（`migration.md`「Redux からの段階的移行」）。要件:

1. Redux store を唯一の状態保持先とする。`connect` / react-redux の `useSelector` と Hooks が同じ LocalState を見る。
2. 同期ロジックを重複させない。操作は middleware が store ごとに作る `MiddlewareHandler`（その中の `SyncEngine`）を通る。
3. 操作は可能な限り Redux の action として dispatch する（アプリが直接 dispatch した場合と同じ action が middleware の連鎖を通る。
   phenyl middleware より前の middleware には操作の action、後ろの middleware・reducer・DevTools には engine の書き込み `phenyl/assign`）。
4. Hooks の `usePush` / `useDelete` / `useResolveUnknown` が使う `pushWithOutcome` / `deleteWithOutcome` / `resolveUnknown` を提供する。
5. 既存の action 形式・dispatch の戻り値・LocalState は変えない（追加のみ）。

問題は 2 と 4: middleware は `applyMiddleware` の中で store ごとに handler（engine）を作るが、外からそれに届く手段がない。
middleware が受け取る `store` は Redux の `middlewareAPI`（`{ getState, dispatch }` の新しいオブジェクト）で、アプリが持つ store とは別物である。
また outcome（`OperationOutcome`）は engine が分岐した場所で tag ごとに記録する（`trackOutcome` / `takeOutcome`）もので、action の戻り値では表せない
（dispatch の戻り値は従来どおり `phenyl/assign` 等の action で、変えられない）。

## Decision

`@phenyl/redux` に `createReduxPhenylClient<TM>(reduxStore, { storeKey })`（と同じものを返す `createRedux(...).connect(reduxStore)`）を追加する。
返す `ReduxPhenylClient<TM>` は `PhenylClient` と同じ公開 API（`PhenylReactClient<TM>` を満たす。型テスト）。

### engine への到達: probe action

client は生成時に内部 action `{ type: "phenyl/@@connect", payload: { storeKey, token } }`（`CONNECT_ACTION_TYPE`）を `reduxStore.dispatch` する。
同じ `storeKey` の phenyl middleware はこれを `next` に渡さず、`PhenylReduxConnection`（`storeKey` と、その store の engine の
`trackOutcome` / `takeOutcome`）を `token` の登録簿に同期的に登録し、dispatch の戻り値としても返す。storeKey の違う phenyl middleware は `next` に渡す。

- 登録簿は `globalThis[Symbol.for("phenyl.reduxConnectRegistry")]`（`token` → connection）。client は dispatch の前に `token` を開き、
  dispatch から戻った時点で閉じる。登録簿を使うので、phenyl middleware より前の middleware が `next` の戻り値を捨てても（`a => { next(a) }`）、
  `async` で戻り値が Promise になっても（`next => async a => next(a)`）、`next` を同期的に呼んでいれば接続できる。
- payload は文字列だけ（関数を載せない）なので、Redux Toolkit の `serializableCheck` は警告しない（テスト）。
- `next` を非同期に遅らせる middleware（`await` の後で `next` を呼ぶ）では、dispatch が戻った時点で登録がない。このとき client の生成は、
  「phenyl middleware より前の middleware が `phenyl/@@connect` を同期的に渡さなかった」と原因を示して throw する（非同期の `connect` は
  用意しない。`PhenylProvider` に渡す client は同期的に作れる必要があるため）。遅れて届いた probe は、閉じた `token` には登録せず、`next` にも渡さない。
- dispatch の戻り値が同じ storeKey の connection（brand つき）なら、登録簿より戻り値を優先する。phenyl より前の middleware が probe を
  同じ storeKey の phenyl middleware を持つ別の store へ同期的に転送してから `next` に渡す（`b.dispatch(a); return next(a)`）と、
  別の store の connection が先に登録されるため（先勝ちの登録簿だけでは別の engine で outcome を追跡し、`*WithOutcome` が黙って `nothing` になる）。
  戻り値がなく、同じ `token` に異なる connection が 2 つ以上登録された場合は「ambiguous connection」として throw する。
- `globalThis` の登録簿の slot に書き込めない環境（凍結された globals・SES 等）では登録簿を使わず、戻り値だけで接続する（TypeError で失敗しない）。
- 登録も戻り値もなければ（phenyl middleware がない・storeKey が違う・前の middleware が `next` を遅らせて何も返さない）throw する。
  メッセージは遅延（batching enhancer・`setTimeout(next)`）の可能性にも触れる。接続できても `state[storeKey]` に phenyl の状態
  （`entities` を持つ object）がなければ（reducer を別の key に置いた等）、最初の読み取りではなく生成時に throw する。
- connection の判定は `instanceof` ではなく `Symbol.for("phenyl.reduxConnection")` の brand で行う（`@phenyl/redux` が二重に読み込まれても、
  登録簿と brand は共有される）。
- `storeKey` の `""` は middleware と同じく `"phenyl"` とみなす（`options.storeKey || "phenyl"`）。

検討した代替:

- A. store → engine の WeakMap（middleware 適用時に登録）。キーにできる同一性がない。`middlewareAPI` は store ではなく、
  `middlewareAPI.getState` は内側の store の `getState` だが、`applyMiddleware` の外側に置いた enhancer が `getState` を差し替えると一致しない（enhancer の構成に依存する）。
- B. client を middleware と一緒に作る（`createRedux` が client も返す）。store が作られる前に client ができ、
  一つの `createRedux` の結果を複数の store に適用した場合（テスト等）にどの store の engine か決まらない。
- C. probe action（採用）。dispatch は必ず middleware の連鎖を通るので enhancer の構成に依存しない。phenyl middleware より後ろの
  middleware・reducer・（`applyMiddleware` より内側に置いた）DevTools には届かない。前に置いた middleware（logger 等）には client の生成ごとに一度見える。

### 操作: 既存の action を dispatch する

`entity(name, id)` の handle（`createEntityHandles`。`PhenylClient` と共有する `@phenyl/client` の関数）と client の各メソッドは、
`ActionCreator` が作る従来の action（`phenyl/commit` / `phenyl/push` / `phenyl/follow` / ...）を `reduxStore.dispatch` に渡す。
action の形式（tag、`push` の `until: -1` を含む）は、アプリが `actions.push(...)` を dispatch した場合と同じ（テストで action 列を比較）。
メソッドは dispatch の戻り値（engine の promise）が settle したら `undefined` で resolve する（`PhenylClient` と同じ）。
`phenyl/patch` の action creator が無かったので `ActionCreator.patch` を追加した。

### outcome: action の tag で engine から読む

`pushWithOutcome` 等は action を作り、その tag を `connection.trackOutcome(tag)` してから dispatch し、promise の settle 後に
`takeOutcome(tag)` を返す（`PhenylClient.withOutcome` と同じ手順）。engine は Redux 経由でも action の tag を request tag として使うので、
outcome の `tag` は dispatch した action の tag、`state.error.actionTag` とも一致する。`MiddlewareHandler` には
`trackOutcome` / `takeOutcome` を追加した（engine をそのまま公開はしない）。
`resolveUnknown` は既存の `phenyl/resolveUnknown` action で足りる。

### 購読

- `getState()` は `reduxStore.getState()[storeKey]`。reducer は phenyl 以外の action では同じ参照を返し、`combineReducers` も参照を保つ。
- `subscribe(listener)` は Redux の `subscribe` を包み、その購読が最後に見た slice と参照が変わったときだけ listener を呼ぶ（購読ごとに比較）。
  他の reducer の action では呼ばない。
- handle の `subscribe` は Entity の info の参照が変わったときだけ呼ぶ（`PhenylClient` と同じ実装）。Redux の reducer は sp2 の
  `update` の結果をそのまま使い、`createLocalStore` のような deep equal 部分の参照の再利用はしない（ADR-0008）が、
  書き込まれなかった Entity の info は参照を保つので、Hooks の再 render 判定は変わらない。

## Consequences

- 同期ロジックは middleware の engine 一つだけ。client は action を作り、slice を読むだけ。
- 既存の action 形式・dispatch の戻り値・LocalState・reducer は変わらない（追加: `createReduxPhenylClient` / `ReduxPhenylClient` /
  `createRedux(...).connect` / `CONNECT_ACTION_TYPE` / `ActionCreator.patch` / `ActionCreator.setSession` の第 3 引数 `versionId` / `MiddlewareHandler.trackOutcome` / `takeOutcome`、
  `@phenyl/client` の `createEntityHandles` / `EntityHandleTarget`）。`redux` は実行時依存にしない（store の型は構造的な `ReduxStoreLike`）。
- 操作（`commit` / `push` / ... とその `*WithOutcome`）は、phenyl middleware より前の middleware が action を tag ごと `next` に渡し、
  `next` の戻り値（操作の Promise）を返すことを前提とする（redux-thunk / redux-saga / redux-logger はそう）。戻り値を捨てる middleware があると、
  接続はできるが、操作は完了前に resolve し、`*WithOutcome` の outcome は `nothing` になる。action を捨てる・差し替える middleware でも同様。
  `applyMiddleware` の外側で `dispatch` を包む enhancer も、内側の `dispatch` の戻り値を返す必要がある。
- phenyl middleware より前の middleware には `phenyl/@@connect` が client の生成ごとに一度見える（ログに出る）。reducer には届かない。
- `@phenyl/react` のテスト（`modules/react/test`）は `createClient` と Redux-backed client の両方で実行する
  （`vitest.redux.config.mts`、React 18 でも）。Redux 固有の性質（他の reducer の action で再 render しない（slice と Entity の info の参照が保たれるため。`client.subscribe` が listener を
  呼ばないことは Hooks からは観測できないので adapter 単体のテストで確認）、Redux を直接読むコンポーネントと
  同じ状態を見る、`usePush` が dispatch する action と outcome の tag）は `redux-backed.test.tsx`、adapter 単体は
  `modules/redux/test/spec/redux-client.test.ts`。
- 一つの store に同じ storeKey の phenyl middleware を二つ適用した場合は、前にある方に接続する（そのような構成は想定しない）。
