---
"@phenylene/interfaces": minor
"@phenylene/sync-client": minor
"@phenylene/redux": minor
"@phenylene/react": minor
"@phenylene/devtools": minor
---

Local transactions (ADR-0020; additions only). `client.transaction(tx => ...)` (`PhenylClient` and the Redux-backed client) applies several commits, on one or several entities, to the LocalState in one write (one notification, one `phenyl/assign`, one persisted snapshot), or none of them: nothing is applied when the callback throws or rejects, when a commit no longer applies, or when a logout / reset (or a follow again / unfollow / delete of a touched entity) happened while it was open. Nothing is pushed and the wire is unchanged; pushes stay per entity, so the server gives no atomicity across entities.

New: `SyncEngine.commitBatch`, `runTransaction`, `TransactionAbortedError`, `TransactionWriteError` and the `Transaction*` types (`@phenylene/sync-client`); the `phenyl/commitBatch` action and `actions.commitBatch` (`@phenylene/redux`; `CommitBatchAction` in `@phenylene/interfaces`); `useTransaction` (`@phenylene/react`); the `transaction` developer-tool event, recorded without its operations unless `includeData` (`@phenylene/devtools`). `ActionWithTypeMap` / `GeneralAction` and `DevtoolsEvent` get a new member: exhaustive switches over them need a new case.
