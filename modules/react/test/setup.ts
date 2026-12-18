/**
 * Fails every test that makes React (or anything else) call console.error /
 * console.warn: e.g. "The result of getSnapshot should be cached", "not
 * wrapped in act(...)", or a LocalStore listener exception.
 */
import { afterEach, beforeEach, expect, vi } from "vitest";
import { cleanup } from "@testing-library/react";

// React Testing Library sets this in a global beforeAll, which does not exist
// without vitest globals. Without it React does not warn about updates
// outside act(...).
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

export const consoleMessages: unknown[][] = [];

beforeEach(() => {
  consoleMessages.length = 0;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    consoleMessages.push(["error", ...args]);
  });
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    consoleMessages.push(["warn", ...args]);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  const messages = consoleMessages.splice(0);
  expect(messages, "console.error / console.warn were called").toEqual([]);
});
