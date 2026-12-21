/**
 * Type tests, checked by `tsc --noEmit` (`type-check`); never executed.
 *
 * The helpers of @phenylene/sync-client take a client through a minimal interface
 * (ResumeTarget, VersionDiffTarget, ConflictResolutionTarget). PhenylClient,
 * SyncEngine and the Redux-backed client of a concrete type map must
 * satisfy them.
 */
import {
  createClient,
  discardLocal,
  keepLocal,
  resumePendingPushes,
  retryPush,
  subscribeVersionDiffs,
} from "@phenylene/sync-client";
import type {
  ConflictResolutionTarget,
  ResumeTarget,
  SyncEngine,
  SyncTransport,
  VersionDiffTarget,
} from "@phenylene/sync-client";
import type {
  GeneralTypeMap,
  VersionDiffSubscriber,
} from "@phenylene/interfaces";
import { createReduxPhenylClient } from "@phenylene/redux";
import type { Store as ReduxStore } from "redux";

type User = { id: string; name: string };
type Memo = { id: string; body: string };

interface TM extends GeneralTypeMap {
  entities: { user: { type: User }; memo: { type: Memo } };
  customQueries: {};
  customCommands: {};
  auths: { user: { credentials: { email: string; password: string } } };
}

declare const transport: SyncTransport<TM>;
declare const reduxStore: ReduxStore<any>;
declare const engine: SyncEngine<TM, void>;
declare const source: VersionDiffSubscriber;

const client = createClient<TM>({ transport });
const reduxClient = createReduxPhenylClient<TM>(reduxStore);

const resumeTargets: ResumeTarget[] = [client, reduxClient];
const versionDiffTargets: VersionDiffTarget<TM>[] = [
  client,
  reduxClient,
  engine,
];
const resolutionTargets: ConflictResolutionTarget<TM>[] = [client, reduxClient];
void resumeTargets;
void versionDiffTargets;
void resolutionTargets;

export async function useHelpers() {
  await resumePendingPushes(client);
  await resumePendingPushes(reduxClient);
  subscribeVersionDiffs(source, client);
  subscribeVersionDiffs(source, engine);
  await discardLocal(client, { entityName: "user", id: "u1" });
  await keepLocal(reduxClient, { entityName: "memo", id: "m1" });
  await retryPush(client, { entityName: "user", id: "u1" });
  // @ts-expect-error "unknown" is not an entity name of the type map
  await discardLocal(client, { entityName: "unknown", id: "u1" });
}
