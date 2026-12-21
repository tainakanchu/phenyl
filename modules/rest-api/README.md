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
## `respondWithOperationIds` (Phase 6, ADR-0012)

`new PhenylRestApi(fg, { entityClient, respondWithOperationIds })`. Default `true`: the response to a push with `operationIds` carries
`appliedOperationIds` / `duplicateOperationIds` (the client uses them to confirm that the server deduplicates, and resends pushes whose result is unknown).
With `false` (recording mode), the IDs are still recorded and deduplicated in the same way, but they are removed from the response. While a node running a version older than ADR-0012 may respond
(during a rolling deployment or a rollback), set it to `false`, and switch to `true` once all nodes are on the new version (Phase 6 in `docs/migration.md`).
