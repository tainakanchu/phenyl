/**
 * Attaches developer tools to every client front-end of the sync harness
 * of `@phenylene/redux` (`../../redux/test/sync-helper`, imported by a
 * relative path as `@phenylene/react` does: not a package export, no package
 * cycle). The harness then runs each scenario through Redux (not
 * instrumented: the reference) and the instrumented client front-ends, and
 * asserts that the final LocalState, the server state and the requests
 * are the same: the tools change nothing.
 */
import { afterAll, expect } from "vitest";
import { setClientInstrumentation } from "../../redux/test/sync-helper";
import { connectReduxDevtools, createSyncRecorder } from "../src";

/** What the attached tools saw, to check that they were not idle. */
export const seen = { clients: 0, events: 0, types: new Set<string>() };

/**
 * `recorder`: a recorder with `includeData` that reads its timeline,
 * entities and export on every change (as a debug screen would).
 * `throwing`: also a raw listener, a recorder subscriber and a Redux
 * DevTools extension that throw on every call (each is reported, never
 * thrown into the client: a Redux store would throw a subscriber's
 * exception out of the engine's write).
 */
export function instrumentHarness(mode: "recorder" | "throwing"): void {
  setClientInstrumentation((client) => {
    seen.clients++;
    const recorder = createSyncRecorder(client, {
      limit: 50,
      includeData: true,
    });
    let last = 0;
    recorder.subscribe(() => {
      const events = recorder.getEvents();
      recorder.getEntities();
      recorder.getState();
      for (const entry of events) {
        if (entry.seq <= last) continue;
        last = entry.seq;
        seen.events++;
        seen.types.add(entry.type);
      }
    });
    if (mode === "throwing") {
      const fail = () => {
        throw new HarnessListenerError();
      };
      client.onDevtoolsEvent(fail);
      recorder.subscribe(fail);
      connectReduxDevtools(client, {
        recorder,
        extension: {
          connect: () => ({ init: fail, send: fail, unsubscribe: fail }),
        },
      });
    }
  });
  afterAll(() => {
    setClientInstrumentation(undefined);
    // Not vacuous: the tools were attached and saw the engine at work.
    expect(seen.clients).toBeGreaterThan(0);
    expect(seen.events).toBeGreaterThan(0);
    for (const type of [
      "operation",
      "request",
      "lineage",
      "registry",
      "outcome",
    ]) {
      expect(seen.types, type).toContain(type);
    }
  });
}

export class HarnessListenerError extends Error {
  constructor() {
    super("devtools listener of the harness");
  }
}
