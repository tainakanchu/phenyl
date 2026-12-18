# @phenyl/client

Phenyl サーバーとローカル状態（`LocalState`）を同期する、フレームワーク非依存の sync engine。
純粋な状態遷移は `@phenyl/sync-core` が持ち、このパッケージは通信・per-entity キュー・
lineage（世代）管理などの副作用側を持つ。`@phenyl/redux` の middleware はこの engine の薄いアダプター。

```ts
import { SyncEngine } from "@phenyl/client";

const engine = new SyncEngine<TypeMap, W>({
  transport, // RestApiClient<TM> の push / pull / login / logout / delete
  getState, // () => LocalStateOf<TM>
  writer, // { apply(ops): W; reset(): W } — 同期的に状態を更新する
});

await engine.follow({ entityName: "user", entity, versionId });
await engine.commitAndPush({ entityName: "user", id, operation }, tag);
```

同期の規則は `docs/architecture.md` §3 と `docs/synchronization.md` を参照。
