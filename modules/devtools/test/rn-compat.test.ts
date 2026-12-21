/// <reference types="node" />
/**
 * React Native compatibility of the non-web entries (`@phenylene/devtools`,
 * `@phenylene/devtools/react`): no DOM API and no react-dom in their sources
 * (only `src/web.tsx` may use them), and the only access to a host global
 * is the guarded lookup of the Redux DevTools extension. The build compiles
 * src with `lib: ["ES2022"]` and no DOM types (tsconfig.build.json).
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as mainEntry from "../src";

const SRC = join(__dirname, "..", "src");
const WEB_ONLY = new Set(["web.tsx"]);

const FORBIDDEN: [string, RegExp][] = [
  ["react-dom", /["'`]react-dom(\/[^"'`]*)?["'`]/],
  ["window", /\bwindow\b/],
  ["document", /\bdocument\b/],
  ["navigator", /\bnavigator\b/],
  ["HTMLElement", /\bHTML\w*Element\b/],
  ["localStorage", /\b(local|session)Storage\b/],
  ["location", /\blocation\b/],
  ["globalThis", /\b(globalThis|self)\b/],
];

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function violations(source: string): string[] {
  const code = stripComments(source);
  return FORBIDDEN.filter(([, re]) => re.test(code)).map(([name]) => name);
}

/** The guarded extension lookup, the one allowed use of `globalThis`. */
function withoutExtensionLookup(source: string): string {
  return source.replace(
    /function findExtension\(\)[\s\S]*?\n}\n/,
    "function findExtension() {}\n"
  );
}

describe("React Native compatibility of the non-web entries", () => {
  it("src (except web.tsx) uses no DOM API and does not import react-dom", () => {
    const files = readdirSync(SRC).filter(
      (name) => /\.tsx?$/.test(name) && !WEB_ONLY.has(name)
    );
    expect(files.sort()).toEqual([
      "index.ts",
      "react.ts",
      "recorder.ts",
      "redux-devtools.ts",
    ]);
    const found = files.flatMap((name) =>
      violations(
        withoutExtensionLookup(readFileSync(join(SRC, name), "utf8"))
      ).map((v) => `${name}: ${v}`)
    );
    expect(found).toEqual([]);
  });

  it("the extension lookup is the only use of globalThis (negative control)", () => {
    const source = readFileSync(join(SRC, "redux-devtools.ts"), "utf8");
    expect(violations(source)).toEqual(["globalThis"]);
    expect(violations(withoutExtensionLookup(source))).toEqual([]);
    expect(
      violations('import { createRoot } from "react-dom/client";')
    ).toEqual(["react-dom"]);
    expect(violations("document.body")).toEqual(["document"]);
  });

  it("the main entry does not load React; the web entry is separate", () => {
    const main = readFileSync(join(SRC, "index.ts"), "utf8");
    expect(main).not.toMatch(/["']react["']|["']\.\/react["']|["']\.\/web["']/);
    expect(Object.keys(mainEntry).sort()).toEqual([
      "actionTypeOf",
      "connectReduxDevtools",
      "createSyncRecorder",
      "sanitizeEvent",
      "sanitizeState",
    ]);
  });

  it("runs here without a DOM", () => {
    expect(typeof (globalThis as any).window).toBe("undefined");
    expect(typeof (globalThis as any).document).toBe("undefined");
  });
});
