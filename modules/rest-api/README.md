# @phenylene/rest-api

REST API logic. Core part of Phenyl.

## example

Define a functionalGroup to create a PhenylRestApi instance.
FunctionalGroup is implementation to notify Phenyl about the domain that we want to use.
See [here](../http-server/README.md) for how to set up an http server using PhenylRestApi instance.
See [here](../standards/README.md) for how to create userDefinition and nonUserDefinition.

```js
import {
  createEntityClient as createMongoDBClient,
  connect,
} from "@phenylene/mongodb";
import PhenylRestApi from "@phenylene/rest-api";

const connection = await connect({
  url: "mongodb://localhost:27017",
  dbname: "mydb",
});

const entityClient = createEntityClient(connection);
const sessionClient = entityClient.createSessionClient();

class NonUserDefinition {
  constructor() {}
}

const functionalGroup = {
  nonUsers: { nonUser: new NonUserDefinition() },
  users: undefined,
  customQueries: undefined,
  customCommands: undefined,
};

const restApiHandler = new PhenylRestApi(functionalGroup, {
  entityClient,
  sessionClient,
});
```
## `respondWithOperationIds`（Phase 6、ADR-0012）

`new PhenylRestApi(fg, { entityClient, respondWithOperationIds })`。既定 `true`: `operationIds` 付きの push の応答に
`appliedOperationIds` / `duplicateOperationIds` を載せる（クライアントはこれでサーバーが重複排除することを確かめ、結果不明の push を再送する）。
`false`（記録モード）でも ID の記録と重複排除は同じに行うが、応答から ID を取り除く。ADR-0012 以前の版のノードが応答し得る間
（ローリングデプロイ中・ロールバック中）は `false` にし、全ノードが新しい版になってから `true` に切り替える（`docs/migration.md` の Phase 6）。
