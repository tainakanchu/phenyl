/// <reference types="node" />
/**
 * The React the suite runs against: 19 here, 18 when run by
 * modules/react-react18 (which sets PHENYL_EXPECTED_REACT_MAJOR). Fails if
 * that package's aliases silently left React 19 in place.
 */
import { describe, expect, it } from "vitest";
import { version as reactVersion } from "react";
import { version as reactDomVersion } from "react-dom";

describe("React version", () => {
  it("is the expected major version (react and react-dom)", () => {
    const expected = process.env.PHENYL_EXPECTED_REACT_MAJOR ?? "19";
    expect(reactVersion.split(".")[0]).toBe(expected);
    expect(reactDomVersion).toBe(reactVersion);
  });
});
