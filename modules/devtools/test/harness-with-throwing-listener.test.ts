/**
 * The sync-reliability scenarios with a developer-tool listener that
 * throws on every event: the engine reports each exception
 * (`onSyncListenerError`, by default `console.error`) and behaves the
 * same (see harness-instrumentation.ts).
 */
import { afterAll, beforeAll, expect, vi } from "vitest";
import {
  HarnessListenerError,
  instrumentHarness,
} from "./harness-instrumentation";
import "../../redux/test/spec/sync-reliability.test";
import "../../redux/test/spec/sync-reliability-5.test";
import "../../redux/test/spec/sync-reliability-9.test";

instrumentHarness("throwing");

let reported = 0;
beforeAll(() => {
  const original = console.error;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (args.some((arg) => arg instanceof HarnessListenerError)) reported++;
    else original(...args);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
  expect(reported).toBeGreaterThan(0);
});
