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
// Default exports (in Node.js ES modules: the class itself).
import PhenylApiExplorer from "@phenyl/api-explorer";
import PhenylHttpClient from "@phenyl/http-client";
import PhenylHttpServer from "@phenyl/http-server";
import PhenylRestApi from "@phenyl/rest-api";
import PhenylWebSocketClient from "@phenyl/websocket-client";
// A lib/* deep import (CommonJS build, with its declarations).
import { createMiddleware } from "@phenyl/redux/lib/middleware";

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
