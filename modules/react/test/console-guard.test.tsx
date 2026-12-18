/**
 * Negative controls of the console guard (test/setup.ts). In their own file
 * (each test file runs in its own environment): the uncached getSnapshot
 * test makes React warn and re-render, which must not affect the renderer
 * used by the hook tests.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { consoleMessages } from "./setup";

describe("console guard (negative control)", () => {
  it("collects console.error, which fails the test in afterEach", () => {
    console.error("boom");
    expect(consoleMessages).toEqual([["error", "boom"]]);
    consoleMessages.length = 0;
  });

  it("sees React's uncached getSnapshot warning", () => {
    // Fresh objects for the first calls (React compares two consecutive
    // calls and warns), then a stable value, so that React settles instead
    // of looping (an aborted render loop leaves React 18's renderer broken
    // for the rest of the file).
    let calls = 0;
    const stable = {};
    const getSnapshot = () => (++calls <= 2 ? {} : stable);
    function Unstable() {
      useSyncExternalStore(() => () => {}, getSnapshot);
      return null;
    }
    render(<Unstable />);
    expect(
      consoleMessages.some((m) =>
        String(m[1]).includes("getSnapshot should be cached")
      )
    ).toBe(true);
    consoleMessages.length = 0;
  });
});
