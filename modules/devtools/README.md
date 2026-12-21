# @phenylene/devtools

`@phenylene/sync-client` の同期の挙動を調べるための開発用ツール（ADR-0016）。`createClient` と Redux-backed client
（`createReduxPhenylClient`）の両方で使える。

- **recorder**（`createSyncRecorder`）: engine の事象（Entity のキューで待った操作、request の送信と結果・所要時間、
  タイムアウト、lineage の更新、結果不明のブロック、確定した Operation ID、outcome、競合の事象、永続化の保存）を
  リングバッファに記録する。Entity ごとの同期状態と JSON の書き出し（`format: 1`）もある。
- **Redux DevTools への橋渡し**（`connectReduxDevtools`）: Redux store の無い `createClient` のアプリでも、
  ブラウザの Redux DevTools 拡張で LocalState と事象を見られる（読み取り専用）。
- **React**: `usePhenylDevtools`（`@phenylene/devtools/react`。React Native 可）と、Web 用の小さなパネル
  `PhenylDevtoolsPanel`（`@phenylene/devtools/web`）。

観測するだけで、同期の挙動（request・書き込み・タイミング）は変わらない。アプリが呼ばない限り何も動かない。

## インストール

```sh
npm install --save-dev @phenylene/devtools
```

React の Hook / パネルを使う場合は React 18 以上が必要（任意の peer dependency）。

## recorder

```ts
import { createClient } from "@phenylene/sync-client";
import { createSyncRecorder } from "@phenylene/devtools";

const client = createClient<TypeMap>({ transport });
// 起動時に作る（作った時点からの事象を記録する）
const recorder = createSyncRecorder(client, { limit: 500 });

recorder.getEvents();   // timeline（古い順。変わるまで同じ凍結した配列）
recorder.getEntities(); // Entity ごとの versionId・commits 数・unreachedCommits・送信中・結果不明のブロック・競合
recorder.subscribe(() => { /* 変化した */ });
recorder.clear();
const json = recorder.export(); // { format: 1, events, entities, state, snapshot, ... }
recorder.dispose();
```

timeline の各要素は事象（`type`: `operation` / `request` / `lineage` / `unknownBlock` / `registry` / `outcome` / `sync` /
`persistence` / `restore`）に `seq`・`time`・`durationMs`（request の `settled` / `timeout`、操作の `end`）・
`waitedMs`（操作がキューで待った時間）を加えたもの。

```ts
// push が遅いのか、キューで待っているのか
recorder.getEvents().filter((e) => e.type === "request" && e.phase === "settled")
  .map((e) => [e.method, e.durationMs, e.ok, e.error?.type]);
```

永続化（ADR-0014）も記録する場合:

```ts
const { client, persistence, report } = await createPersistedClient<TypeMap>({ transport, persistence: { adapter, session: false } });
const recorder = createSyncRecorder(client, { persistence, restoreReport: report });
```

### 記録しないもの（プライバシー）

- セッション ID、login の資格情報、login の結果は記録しない（`includeData` でも）。
- エラーは `type` / `at` / `writeResult` / `actionTag` と、ライブラリ自身のエラーの分類 `kind`（`pushResultUnknown` /
  `requestTimeout` / `validationFailed` など）だけ（stack と `detail` は含めない）。`message` の文（サーバーやアプリの
  データを引用しうる）は `includeData: true` のときだけ残す。
- Entity の本文と操作（request の `data`、Entity の origin / head、LocalState の commits）は既定で捨てる。
  `includeData: true` のときだけコピーして残す。書き出しを共有する前に中身を確かめること。
- 復元で落とした値（`report.issues[].dropped`）は記録しない。`problem` の文は `includeData` のときだけ記録する（既定は `path` だけ）。
- recorder の購読者や Redux DevTools 拡張が例外を投げても、報告（`console.error`）するだけで同期は続く。

## Redux DevTools

### `createClient` のアプリ

```ts
import { connectReduxDevtools } from "@phenylene/devtools";

if (process.env.NODE_ENV !== "production") {
  connectReduxDevtools(client, { name: "phenyl" });
}
```

ブラウザの Redux DevTools 拡張（`__REDUX_DEVTOOLS_EXTENSION__`）があれば接続し、事象を
`phenyl/devtools/request/push/settled` のような action として、LocalState の変化を `phenyl/devtools/state` として送る
（状態は整形済み: セッション ID なし、本文は `includeData` のときだけ）。拡張が無い環境（React Native でデバッガが無い、Node）では
何もしない（戻り値の `connected` が `false`）。拡張の `connect` が例外を投げた・接続を返さなかったときも
`connected: false` で、何も購読しない。

**読み取り専用**: time travel（jump / skip）・import・dispatch は無効。engine の状態は巻き戻せないので、
DevTools は観測にだけ使う。既に作った recorder を使う場合は `{ recorder }` を渡す。

### Redux のアプリ

`createRedux` の store の DevTools には既に `phenyl/*` action が見える。request 単位の事象を加えるには、
`createReduxPhenylClient(store)` に対して recorder を作るか `connectReduxDevtools` を呼ぶ（別のインスタンスとして表示される）:

```ts
const client = createReduxPhenylClient(store);
connectReduxDevtools(client, { name: "phenyl (requests)" });
```

phenyl は事象のための action を store に dispatch しない。store の DevTools に混ぜたい場合は、アプリが
`client.onDevtoolsEvent` の中で自分の action を dispatch する。

## React

### アプリ内のデバッグ画面（React Native 可）

```tsx
import { usePhenylDevtools } from "@phenylene/devtools/react";
import { FlatList, Text } from "react-native";

function SyncDebugScreen({ recorder }: { recorder: SyncRecorder }) {
  const { events, entities, clear } = usePhenylDevtools(recorder);
  return (
    <>
      {entities.map((e) => (
        <Text key={`${e.entityName}/${e.id}`}>
          {e.entityName}/{e.id} v={e.versionId} commits={e.commitCount}
          {e.unknownBlocks.length > 0 ? " unknown" : ""} {e.conflicts.join(",")}
        </Text>
      ))}
      <FlatList
        data={[...events].reverse()}
        keyExtractor={(e) => String(e.seq)}
        renderItem={({ item }) => <Text>{item.seq} {item.type} {"phase" in item ? item.phase : ""}</Text>}
      />
    </>
  );
}
```

`@phenylene/devtools` と `@phenylene/devtools/react` は DOM API と `react-dom` を使わない。

### Web のパネル

```tsx
import { PhenylDevtoolsPanel } from "@phenylene/devtools/web";

<PhenylDevtoolsPanel recorder={recorder} maxEvents={50} />
```

Entity ごとの状態（versionId・commits・unreachedCommits・送信中・結果不明・競合）と最近の事象を表示する。スタイル依存は無い。

## 低レベルの API

`client.onDevtoolsEvent(listener)` / `client.getDevtoolsSnapshot()`（`@phenylene/sync-client`、Redux-backed client にもある）が
recorder の元になる。生の事象では Entity の本文と操作が `data` の下に参照で渡る（保持するならコピーする）。
listener の例外は `onSyncListenerError` に報告され、同期は続く。
