# @phenylene/devtools

Development tools for inspecting the synchronization behavior of `@phenylene/sync-client` (ADR-0016). They work with both `createClient` and the Redux-backed client
(`createReduxPhenylClient`).

- **recorder** (`createSyncRecorder`): records the engine's events (operations that waited in an entity's queue, request sends with their results and durations,
  timeouts, lineage updates, "unknown" result blocks, confirmed operation IDs, outcomes, conflict events, persistence saves) in
  a ring buffer. It also provides per-entity sync state and a JSON export (`format: 1`).
- **Bridge to Redux DevTools** (`connectReduxDevtools`): even in a `createClient` app without a Redux store,
  you can view the LocalState and events in the browser's Redux DevTools extension (read-only).
- **React**: `usePhenylDevtools` (`@phenylene/devtools/react`; works on React Native) and a small Web panel,
  `PhenylDevtoolsPanel` (`@phenylene/devtools/web`).

They only observe; the synchronization behavior (requests, writes, timing) does not change. Nothing runs unless the app calls it.

## Installation

```sh
npm install --save-dev @phenylene/devtools
```

Using the React Hook / panel requires React 18 or later (an optional peer dependency).

## recorder

```ts
import { createClient } from "@phenylene/sync-client";
import { createSyncRecorder } from "@phenylene/devtools";

const client = createClient<TypeMap>({ transport });
// Create it at startup (it records events from the moment it is created)
const recorder = createSyncRecorder(client, { limit: 500 });

recorder.getEvents();   // timeline (oldest first; the same frozen array until it changes)
recorder.getEntities(); // per entity: versionId, number of commits, unreachedCommits, in flight, "unknown" result blocks, conflicts
recorder.subscribe(() => { /* changed */ });
recorder.clear();
const json = recorder.export(); // { format: 1, events, entities, state, snapshot, ... }
recorder.dispose();
```

Each timeline element is an event (`type`: `operation` / `request` / `lineage` / `unknownBlock` / `registry` / `outcome` / `sync` /
`persistence` / `restore` / `transaction`; a local transaction's batch, ADR-0020, whose operations are kept only with `includeData`) with `seq`, `time`, `durationMs` (for a request's `settled` / `timeout` and an operation's `end`) and
`waitedMs` (how long the operation waited in the queue) added.

```ts
// Is the push slow, or is it waiting in the queue?
recorder.getEvents().filter((e) => e.type === "request" && e.phase === "settled")
  .map((e) => [e.method, e.durationMs, e.ok, e.error?.type]);
```

To also record persistence (ADR-0014):

```ts
const { client, persistence, report } = await createPersistedClient<TypeMap>({ transport, persistence: { adapter, session: false } });
const recorder = createSyncRecorder(client, { persistence, restoreReport: report });
```

### What is not recorded (privacy)

- Session IDs, login credentials and login results are not recorded (not even with `includeData`).
- For errors, only `type` / `at` / `writeResult` / `actionTag` and `kind`, the classification of the library's own errors (`pushResultUnknown` /
  `requestTimeout` / `validationFailed`, etc.), are kept (no stack and no `detail`). The `message` text (which may quote server or app
  data) is kept only when `includeData: true`.
- Entity bodies and operations (a request's `data`, an entity's origin / head, the commits in the LocalState) are discarded by default.
  They are copied and kept only when `includeData: true`. Check the contents before sharing an export.
- Values dropped during restore (`report.issues[].dropped`) are not recorded. The `problem` text is recorded only with `includeData` (by default, only `path`).
- If a recorder subscriber or the Redux DevTools extension throws, the exception is only reported (`console.error`) and synchronization continues.

## Redux DevTools

### `createClient` apps

```ts
import { connectReduxDevtools } from "@phenylene/devtools";

if (process.env.NODE_ENV !== "production") {
  connectReduxDevtools(client, { name: "phenyl" });
}
```

If the browser's Redux DevTools extension (`__REDUX_DEVTOOLS_EXTENSION__`) is present, it connects and sends events
as actions such as `phenyl/devtools/request/push/settled`, and changes of the LocalState as `phenyl/devtools/state`
(the state is sanitized: no session ID, and bodies only with `includeData`). In environments without the extension (React Native without a debugger, Node),
it does nothing (the returned `connected` is `false`). If the extension's `connect` throws or does not return a connection,
it also returns `connected: false` and subscribes to nothing.

**Read-only**: time travel (jump / skip), import and dispatch are disabled. The engine's state cannot be rewound, so
use DevTools only for observation. To use a recorder you have already created, pass `{ recorder }`.

### Redux apps

The DevTools of a `createRedux` store already show the `phenyl/*` actions. To add per-request events,
create a recorder for `createReduxPhenylClient(store)` or call `connectReduxDevtools` on it (it is shown as a separate instance):

```ts
const client = createReduxPhenylClient(store);
connectReduxDevtools(client, { name: "phenyl (requests)" });
```

phenyl does not dispatch actions for events to the store. If you want to mix them into the store's DevTools, the app
dispatches its own action inside `client.onDevtoolsEvent`.

## React

### In-app debug screen (works on React Native)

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

`@phenylene/devtools` and `@phenylene/devtools/react` do not use DOM APIs or `react-dom`.

### Web panel

```tsx
import { PhenylDevtoolsPanel } from "@phenylene/devtools/web";

<PhenylDevtoolsPanel recorder={recorder} maxEvents={50} />
```

It shows the per-entity state (versionId, commits, unreachedCommits, in flight, "unknown" result, conflicts) and recent events. It has no styling dependencies.

## Low-level API

`client.onDevtoolsEvent(listener)` / `client.getDevtoolsSnapshot()` (`@phenylene/sync-client`; also available on the Redux-backed client) are
the basis of the recorder. In raw events, entity bodies and operations are passed by reference under `data` (copy them if you keep them).
Exceptions from a listener are reported to `onSyncListenerError`, and synchronization continues.
