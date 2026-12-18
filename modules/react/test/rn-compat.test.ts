/// <reference types="node" />
/**
 * React Native compatibility: the package's sources must not use DOM-only
 * APIs or react-dom. (The build also compiles src with `lib: ["ES2022"]`
 * and no DOM types, see tsconfig.build.json.)
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "src");

const FORBIDDEN: [string, RegExp][] = [
  // Any module specifier naming react-dom (static, side-effect, dynamic,
  // require, re-export; react-dom/*): any string literal starting with it.
  ["react-dom", /["'`]react-dom(\/[^"'`]*)?["'`]/],
  ["window", /\bwindow\b/],
  ["document", /\bdocument\b/],
  ["navigator", /\bnavigator\b/],
  ["HTMLElement", /\bHTML\w*Element\b/],
  ["localStorage", /\b(local|session)Storage\b/],
  ["location", /\blocation\b/],
  // Host globals reached through the global object (globalThis.window,
  // globalThis["document"], self.location, ...): the global object itself
  // is not used in src.
  ["globalThis", /\b(globalThis|self)\b/],
];

/** Code only: comments are allowed to mention these names. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function findViolations(source: string): string[] {
  const code = stripComments(source);
  return FORBIDDEN.filter(([, re]) => re.test(code)).map(([name]) => name);
}

/** Every .ts / .tsx file under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("React Native compatibility", () => {
  it("src uses no DOM API and does not import react-dom", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap((file) =>
      findViolations(readFileSync(file, "utf8")).map(
        (name) => `${relative(SRC, file)}: ${name}`
      )
    );
    expect(violations).toEqual([]);
  });

  it("detects violations (negative control)", () => {
    expect(
      findViolations('import { createRoot } from "react-dom/client";')
    ).toEqual(["react-dom"]);
    expect(
      findViolations("const w = window.innerWidth; document.body;")
    ).toEqual(["window", "document"]);
    expect(findViolations("// window and document in a comment")).toEqual([]);
    expect(findViolations("const href = globalThis.location.href;")).toEqual([
      "location",
      "globalThis",
    ]);
    expect(findViolations('const w = (globalThis as any)["win" + "dow"];')).toEqual([
      "globalThis",
    ]);
    expect(findViolations("const d = self.document;")).toEqual([
      "document",
      "globalThis",
    ]);
    for (const code of [
      'import "react-dom";',
      'export { flushSync } from "react-dom";',
      'const m = await import("react-dom/client");',
      "const m = require('react-dom/server');",
      "const m = import(`react-dom`);",
    ]) {
      expect(findViolations(code), code).toEqual(["react-dom"]);
    }
    expect(findViolations('import { useState } from "react";')).toEqual([]);
  });
});
