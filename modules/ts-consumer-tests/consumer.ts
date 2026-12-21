// A consumer of the main entry points, compiled by check.mjs under each
// moduleResolution. An entry point whose declarations do not resolve fails
// to compile (or would be `any`, which the assertions below reject).
import { createClient, SyncEngine } from "@phenylene/sync-client";
import { createInMemoryTransport } from "@phenylene/sync-client/in-memory";
import { createReduxPhenylClient, reducer } from "@phenylene/redux";
import { PhenylProvider, usePhenylClient } from "@phenylene/react";
import { createSyncRecorder } from "@phenylene/devtools";
import { usePhenylDevtools } from "@phenylene/devtools/react";
import { PhenylDevtoolsPanel } from "@phenylene/devtools/web";
import { commit, planPush } from "@phenylene/sync-core";
// Default exports (in Node.js ES modules: the class itself).
import PhenylApiExplorer from "@phenylene/api-explorer";
import PhenylHttpClient from "@phenylene/http-client";
import PhenylHttpServer from "@phenylene/http-server";
import PhenylRestApi from "@phenylene/rest-api";
import PhenylWebSocketClient from "@phenylene/websocket-client";
// A lib/* deep import (CommonJS build, with its declarations).
import { createMiddleware } from "@phenylene/redux/lib/middleware";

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
  NotAny<typeof PhenylApiExplorer>,
  NotAny<typeof PhenylHttpClient>,
  NotAny<typeof PhenylHttpServer>,
  NotAny<typeof PhenylRestApi>,
  NotAny<typeof PhenylWebSocketClient>,
  NotAny<typeof createMiddleware>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];

/** Default imports must be the classes, not a module namespace. */
export const classes: Record<string, unknown> = {
  PhenylApiExplorer,
  PhenylHttpClient,
  PhenylHttpServer,
  PhenylRestApi,
  PhenylWebSocketClient,
};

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
  createMiddleware,
};
