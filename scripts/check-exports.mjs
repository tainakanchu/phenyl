// Loads every entry point of every published package with `require()` and
// with `import()` in Node.js, from the built lib/ (run `pnpm build` first;
// `pnpm check:exports` does), and checks (ADR-0018):
//
// - `require` resolves to the CommonJS build (lib/) and `import` to the ES
//   module build (lib/esm/), and `main` / `module` name the same files;
// - both have the same export names (`default` included);
// - for the single-instance packages (SINGLE_INSTANCE), every export is the
//   same object under both (one instance); for the others, the same kind;
// - the root shims (e.g. `@phenylene/sync-client/in-memory` for resolvers without
//   "exports") and the `./lib/*` deep imports load the CommonJS build;
// - lib/esm has no relative import without a file extension;
// - behaviour that depends on CommonJS interop is the same in both builds;
// - values made by the ES module copy of a dependency are understood by the
//   single-instance packages, which always load the CommonJS copy (an ES
//   module application that imports e.g. @phenylene/utils has both copies).
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { publicPackages, root, SINGLE_INSTANCE } from "./packages.mjs";

/** Spot checks run in both builds: their results must be equal. */
const behaviour = {
  // Default `encrypt` is power-crypt (CommonJS with `exports.default`).
  "@phenylene/standards": `(m) => new m.StandardUserDefinition({ entityClient: {} }).encrypt("password")`,
  // Finds @phenyl/api-explorer-client with require.resolve.paths
  // (package-dir.cts, CommonJS in both builds).
  "@phenylene/api-explorer": `(m) => new m.default({ users: {}, nonUsers: {}, customQueries: {}, customCommands: {} }, { path: "/explorer" }).html.length`,
};

/**
 * Cross-copy checks, run once per package: \`(load) => boolean[]\` where
 * \`load(spec, "import" | "require")\` loads from the package directory.
 * Every result must be true.
 */
const crossCopy = {
  "@phenylene/sync-client": `async (load) => {
    const client = await load("@phenylene/sync-client", "import");
    const esm = await load("@phenylene/utils", "import");
    const cjs = await load("@phenylene/utils", "require");
    class AppError extends Error {}
    const original = new AppError("x");
    // The payload keeps the Error under a Symbol.for key: a copy of it
    // (same prototype) comes back, marked.
    const restored = (from, to) => {
      const e = to.errorOfResponsePayload(from.markedServerErrorJSON(original, "unknown"));
      return e instanceof AppError && client.writeResultOf(e) === "unknown";
    };
    return [
      esm !== cjs,
      client.isServerError(esm.createServerError("x", "NotFound")),
      client.writeResultOf(esm.markWriteResult(esm.createServerError("x"), "notApplied")) === "notApplied",
      restored(esm, cjs),
      restored(cjs, esm),
    ];
  }`,
};

// Runs in a child process with the package directory as cwd, so that the
// package resolves itself by name through its "exports".
const child = `
import { createRequire } from "node:module";
import { join } from "node:path";
const { name, entries, shims, deep, singleInstance, check, cross } = JSON.parse(process.env.PHENYL_CHECK);
const require = createRequire(join(process.cwd(), "package.json"));
const problems = [];
const kind = (v) => (v === null ? "null" : typeof v);
for (const [key, cjsFile, esmFile] of entries) {
  const spec = name + key.slice(1);
  const cjsPath = require.resolve(spec);
  const esmUrl = import.meta.resolve(spec);
  if (cjsPath !== join(process.cwd(), cjsFile)) problems.push(spec + ": require resolves to " + cjsPath);
  if (esmUrl !== "file://" + join(process.cwd(), esmFile)) problems.push(spec + ": import resolves to " + esmUrl);
  const cjs = require(spec);
  const esm = await import(spec);
  const cjsNames = Object.keys(cjs).sort();
  const esmNames = Object.keys(esm).sort();
  if (cjsNames.join() !== esmNames.join()) {
    problems.push(spec + ": export names differ: require [" + cjsNames + "], import [" + esmNames + "]");
  }
  for (const n of cjsNames) {
    if (singleInstance ? esm[n] !== cjs[n] : kind(esm[n]) !== kind(cjs[n])) {
      problems.push(spec + ": export " + n + (singleInstance ? " is not the same object" : " differs in kind"));
    }
  }
  if (check && key === ".") {
    const f = (0, eval)(check);
    const [a, b] = [f(cjs), f(esm)];
    if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(spec + ": behaviour differs: " + JSON.stringify([a, b]));
  }
}
for (const [shim, key] of shims) {
  if (require(join(process.cwd(), shim)) !== require(name + key.slice(1))) {
    problems.push(shim + ": does not load the same module as " + name + key.slice(1));
  }
}
if (deep) {
  const viaDeep = require(name + "/lib/" + deep);
  const viaDeepJs = require(name + "/lib/" + deep + ".js");
  if (viaDeep !== require(name) || viaDeepJs !== viaDeep) problems.push(name + "/lib/" + deep + ": not the CommonJS entry");
}
if (cross) {
  const load = (spec, how) => (how === "require" ? require(spec) : import(spec));
  const results = await (0, eval)(cross)(load);
  results.forEach((ok, i) => {
    if (ok !== true) problems.push("cross-copy check " + i + " failed");
  });
}
console.log(JSON.stringify(problems));
`;

/** Relative specifiers without an extension in the ES module build. */
function extensionlessImports(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      found.push(...extensionlessImports(path));
    } else if (/\.(js|d\.ts)$/.test(entry)) {
      const code = readFileSync(path, "utf8");
      const re =
        /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}(?:\/[^"']*)?)["']/g;
      for (const [, spec] of code.matchAll(re)) {
        if (!/\.(c|m)?js$/.test(spec)) {
          found.push(`${relative(root, path)}: "${spec}"`);
        }
      }
    }
  }
  return found;
}

let failed = false;
let count = 0;
for (const [dir, pkg] of publicPackages()) {
  const problems = [];
  const entries = [];
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    if (key.includes("*") || typeof value !== "object") continue;
    entries.push([key, value.require?.default, value.import?.default]);
    if (!value.require || !value.import) {
      problems.push(`exports["${key}"] lacks a require or import condition`);
    }
    // Fallback for resolvers with neither condition: the CommonJS build.
    const keys = Object.keys(value);
    if (
      keys.at(-1) !== "default" ||
      JSON.stringify(value.default) !== JSON.stringify(value.require)
    ) {
      problems.push(`exports["${key}"] lacks a last "default" = "require"`);
    }
  }
  const main = entries.find(([key]) => key === ".");
  if (!main) problems.push(`no "." export`);
  else {
    if (`./${pkg.main}` !== main[1]) problems.push(`main is not ${main[1]}`);
    if (`./${pkg.module}` !== main[2])
      problems.push(`module is not ${main[2]}`);
  }
  // Root shims: `<subpath>.js` in "files" for the export `./<subpath>`.
  const shims = (pkg.files ?? [])
    .filter((f) => f.endsWith(".js") && pkg.exports?.[`./${f.slice(0, -3)}`])
    .map((f) => [f, `./${f.slice(0, -3)}`]);
  const deep = pkg.exports?.["./lib/*"]
    ? pkg.main.replace(/^lib\//, "").replace(/\.js$/, "")
    : null;
  if (problems.length === 0) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", child],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PHENYL_CHECK: JSON.stringify({
            name: pkg.name,
            entries,
            shims,
            deep,
            singleInstance: SINGLE_INSTANCE.has(pkg.name),
            check: behaviour[pkg.name],
            cross: crossCopy[pkg.name],
          }),
        },
      }
    );
    if (result.status !== 0) {
      problems.push(`failed to load:\n${result.stderr}`);
    } else {
      problems.push(...JSON.parse(result.stdout.trim().split("\n").pop()));
    }
  }
  problems.push(...extensionlessImports(join(dir, "lib", "esm")));
  if (problems.length > 0) {
    failed = true;
    for (const p of problems) console.error(`check:exports: ${pkg.name}: ${p}`);
  }
  count += entries.length;
}
if (!failed) {
  console.log(
    `check:exports: ${count} entry points load with require and import`
  );
}
process.exit(failed ? 1 : 0);
