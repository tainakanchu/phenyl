# @phenylene/memory-db

volatile memory DB for local mocking

## usage

```js
import { createEntityClient } from '@phenylene/memory-db'

const entityClient = createEntityClient()

const user1 = {
        id: 'user1',
        name: 'user1'
    }

entityClient.insertOne({
    entityName: 'user',
    value: user1
})

const { entity: user } = entityClient.get({
    entityName: 'user',
    id: 'user1'
})
```

## Installation
```sh
npm install @phenylene/memory-db
```

## Transactions

`entityClient.transaction(async (tx) => { ... })` works as on MongoDB: rollback, isolation, retries on a conflict, and the same refusals of misuse. See
[`@phenylene/central-state`](../central-state/README.md#transactions-over-several-entities-adr-0021). Differences from MongoDB:

- A conflict is found at the end of the callback, not at the write.
- As without a transaction, inserting an id that exists overwrites the entity (MongoDB: a duplicate key error), and an update that cannot be applied is a
  `NotFound` error, which the callback may catch (MongoDB: an error after which the transaction cannot be committed).

## Pushes and transactions

It has transactions, so a push is applied as a whole or not at all ([ADR-0022](../../docs/adr/0022-push-without-a-permanent-lock.md)), and `entityClient.transaction` works
(see [`@phenylene/central-state`](../central-state/README.md)).
