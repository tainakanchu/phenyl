// A consumer of the main entry points, compiled by check.mjs under each
// moduleResolution. An entry point whose declarations do not resolve fails
// to compile (or would be `any`, which the assertions below reject).
import { createClient, SyncEngine } from "@phenyl/client";
import { createInMemoryTransport } from "@phenyl/client/in-memory";
import { createReduxPhenylClient, reducer } from "@phenyl/redux";
import { PhenylProvider, usePhenylClient } from "@phenyl/react";
import { createSyncRecorder } from "@phenyl/devtools";
import { usePhenylDevtools } from "@phenyl/devtools/react";
import { PhenylDevtoolsPanel } from "@phenyl/devtools/web";
import { commit, planPush } from "@phenyl/sync-core";

type IsAny<T> = 0 extends 1 & T ? true : false;
type NotAny<T> = IsAny<T> extends true ? false : true;

export const typed: [
  NotAny<typeof createClient>,
  NotAny<typeof SyncEngine>,
  NotAny<typeof createInMemoryTransport>,
  NotAny<typeof createReduxPhenylClient>,
  NotAny<typeof reducer>,
  NotAny<typeof PhenylProvider>,
  NotAny<typeof usePhenylClient>,
  NotAny<typeof createSyncRecorder>,
  NotAny<typeof usePhenylDevtools>,
  NotAny<typeof PhenylDevtoolsPanel>,
  NotAny<typeof commit>,
  NotAny<typeof planPush>,
] = [true, true, true, true, true, true, true, true, true, true, true, true];

export const values: Record<string, unknown> = {
  createClient,
  SyncEngine,
  createInMemoryTransport,
  createReduxPhenylClient,
  reducer,
  PhenylProvider,
  usePhenylClient,
  createSyncRecorder,
  usePhenylDevtools,
  PhenylDevtoolsPanel,
  commit,
  planPush,
};
