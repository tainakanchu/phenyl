import { reportListenerError } from "@phenylene/sync-client";
import {
  createSyncRecorder,
  RecordableClient,
  SyncRecorder,
  TimelineEntry,
} from "./recorder.js";

/**
 * The part of the Redux DevTools extension's API the bridge uses
 * (`window.__REDUX_DEVTOOLS_EXTENSION__`, also set by React Native
 * debuggers that speak its protocol).
 */
export interface ReduxDevtoolsExtensionLike {
  connect(options: Record<string, unknown>): ReduxDevtoolsConnectionLike;
}

export interface ReduxDevtoolsConnectionLike {
  init(state: unknown): void;
  send(action: { type: string; [key: string]: unknown }, state: unknown): void;
  subscribe?(listener: (message: unknown) => void): (() => void) | void;
  unsubscribe?(): void;
}

export type ConnectReduxDevtoolsOptions = {
  /** The instance name shown by the extension. Default "phenyl". */
  name?: string;
  /**
   * The recorder whose events are sent. Default: a new
   * `createSyncRecorder(client, { includeData })`, disposed on disconnect.
   */
  recorder?: SyncRecorder;
  /** See `SyncRecorderOptions.includeData` (when no recorder is given). */
  includeData?: boolean;
  /**
   * The extension to connect to. Default: the global
   * `__REDUX_DEVTOOLS_EXTENSION__`, if any.
   */
  extension?: ReduxDevtoolsExtensionLike;
  /** Entries kept by the extension (its `maxAge`). Default 200. */
  maxAge?: number;
};

/** What `connectReduxDevtools` returns. */
export type ReduxDevtoolsBridge = {
  /** Whether an extension was found and connected. */
  readonly connected: boolean;
  /** Stops sending (and disposes the recorder it created). */
  disconnect(): void;
};

/** The action type of a timeline entry: `phenyl/devtools/<type>[/<phase>]`. */
export function actionTypeOf(entry: TimelineEntry): string {
  const detail =
    "phase" in entry && typeof entry.phase === "string"
      ? `/${entry.phase}`
      : entry.type === "unknownBlock"
        ? `/${entry.change}`
        : entry.type === "sync"
          ? `/${entry.event.kind}`
          : "";
  const method = entry.type === "request" ? `/${entry.method}` : "";
  return `phenyl/devtools/${entry.type}${method}${detail}`;
}

/**
 * For `createClient` apps (which have no Redux store): shows the LocalState
 * and the recorder's events in the Redux DevTools browser extension. Each
 * timeline entry is sent as an action (`phenyl/devtools/...`, the entry as
 * `payload`), each LocalState change as `phenyl/devtools/state`, with the
 * LocalState sanitized (no session id; bodies only with `includeData`).
 *
 * Read-only: time travel, skip, import and dispatch are turned off and
 * messages from the extension are ignored (the engine's state cannot be
 * rewound). An exception of the extension is reported
 * (`reportListenerError`), never thrown into the client. Without an
 * extension (React Native without a debugger, Node, production builds
 * without it), or when its `connect` throws or returns no usable
 * connection (no callable `init` / `send`), nothing is created or
 * subscribed: `connected` is false.
 *
 * Redux apps (`createRedux` / `createReduxPhenylClient`) already see the
 * phenyl actions in their store's DevTools; `connectReduxDevtools` then adds
 * the request-level events as a separate instance.
 */
export function connectReduxDevtools(
  client: RecordableClient,
  options: ConnectReduxDevtoolsOptions = {}
): ReduxDevtoolsBridge {
  const extension = options.extension ?? findExtension();
  if (extension === undefined) {
    return { connected: false, disconnect() {} };
  }
  // Connected before anything is created or subscribed: an extension that
  // cannot connect leaves nothing behind.
  let raw: ReduxDevtoolsConnectionLike | undefined;
  try {
    raw = extension.connect({
      name: options.name ?? "phenyl",
      maxAge: options.maxAge ?? 200,
      features: {
        pause: true,
        lock: false,
        persist: false,
        export: true,
        import: false,
        jump: false,
        skip: false,
        reorder: false,
        dispatch: false,
        test: false,
      },
    });
  } catch (error) {
    reportListenerError(error);
    return { connected: false, disconnect() {} };
  }
  const connection = guardConnection(raw);
  if (connection === undefined) {
    return { connected: false, disconnect() {} };
  }
  const recorder =
    options.recorder ??
    createSyncRecorder(client, { includeData: options.includeData });
  const ownsRecorder = options.recorder === undefined;
  connection.init(recorder.getState());

  const sentEvents = new Set<TimelineEntry>();
  let lastState: unknown = client.getState();
  const sendNewEvents = () => {
    for (const entry of recorder.getEvents()) {
      if (sentEvents.has(entry)) continue;
      sentEvents.add(entry);
      connection.send(
        { type: actionTypeOf(entry), payload: entry },
        recorder.getState()
      );
    }
    // Forget entries no longer in the timeline (ring buffer, clear).
    if (sentEvents.size > recorder.limit * 2) {
      const current = new Set(recorder.getEvents());
      for (const entry of sentEvents) {
        if (!current.has(entry)) sentEvents.delete(entry);
      }
    }
  };
  for (const entry of recorder.getEvents()) sentEvents.add(entry);
  const unsubscribeRecorder = recorder.subscribe(() => {
    sendNewEvents();
    const state = client.getState();
    if (state !== lastState) {
      lastState = state;
      connection.send({ type: "phenyl/devtools/state" }, recorder.getState());
    }
  });
  // Messages from the monitor (jump, dispatch, import...) are ignored: no
  // listener is registered.

  let connected = true;
  return {
    get connected() {
      return connected;
    },
    disconnect() {
      if (!connected) return;
      connected = false;
      unsubscribeRecorder();
      connection.unsubscribe();
      if (ownsRecorder) recorder.dispose();
    },
  };
}

/**
 * The connection with every call guarded: an exception of the extension
 * (e.g. a state it cannot serialize) is reported, never thrown into the
 * client (the bridge sends from the client's store subscription).
 * `undefined` when it is not a usable connection: not an object, or no
 * callable `init` / `send` (also when reading them throws, reported).
 */
function guardConnection(connection: unknown) {
  if (connection == null || typeof connection !== "object") return undefined;
  const c = connection as ReduxDevtoolsConnectionLike;
  let init: unknown;
  let send: unknown;
  try {
    init = c.init;
    send = c.send;
  } catch (error) {
    reportListenerError(error);
    return undefined;
  }
  if (typeof init !== "function" || typeof send !== "function") {
    return undefined;
  }
  const guarded = (call: () => void) => {
    try {
      call();
    } catch (error) {
      reportListenerError(error);
    }
  };
  return {
    init: (state: unknown) => guarded(() => init.call(c, state)),
    send: (action: { type: string; [key: string]: unknown }, state: unknown) =>
      guarded(() => send.call(c, action, state)),
    unsubscribe: () => guarded(() => c.unsubscribe?.()),
  };
}

/**
 * The global Redux DevTools extension, if any. The only access to a host
 * global in the package (guarded: React Native and Node have none).
 */
function findExtension(): ReduxDevtoolsExtensionLike | undefined {
  const host: { __REDUX_DEVTOOLS_EXTENSION__?: unknown } | undefined =
    typeof globalThis === "object" ? (globalThis as any) : undefined;
  const extension = host?.__REDUX_DEVTOOLS_EXTENSION__;
  return extension != null &&
    typeof (extension as ReduxDevtoolsExtensionLike).connect === "function"
    ? (extension as ReduxDevtoolsExtensionLike)
    : undefined;
}
