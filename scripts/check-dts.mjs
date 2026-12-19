// Type-checks the declaration files the packages publish (every `types`
// entry of their package.json, built into lib/ by `pnpm build`) with
// `skipLibCheck: false`, as a consumer without skipLibCheck compiles them.
// Run `pnpm build` first (`pnpm check:dts` does).
//
// Only diagnostics in our own files fail the check. Those in third-party
// declarations (e.g. sp2's, which do not compile without skipLibCheck under
// the current TypeScript) are counted and reported, since they cannot be
// fixed here.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modules = join(root, "modules");

const tsc = join(root, "node_modules", ".bin", "tsc");
// Declared types entries that are known not to exist: a missing entry fails
// the check unless listed here. websocket-client's `types` points to
// lib/esm/index.d.ts, which its build never produced (D15 in
// docs/current-architecture.md); remove the entry once that is fixed.
const knownMissing = new Set(["modules/websocket-client/lib/esm/index.d.ts"]);
let failed = false;
let checked = 0;
for (const dir of readdirSync(modules).sort()) {
  const pkgDir = join(modules, dir);
  const pkgPath = join(pkgDir, "package.json");
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (pkg.private) continue;
  const entries = new Set();
  if (pkg.types) entries.add(pkg.types);
  for (const value of Object.values(pkg.exports ?? {})) {
    if (value && typeof value === "object" && value.types) {
      entries.add(value.types);
    }
  }
  // Declaration files published at the package root (subpath shims for
  // resolvers without `exports` support).
  for (const file of pkg.files ?? []) {
    if (file.endsWith(".d.ts")) entries.add(file);
  }
  const files = [];
  for (const entry of entries) {
    const file = join(pkgDir, entry);
    const name = relative(root, file).split(sep).join("/");
    if (existsSync(file)) {
      files.push(file);
    } else if (knownMissing.has(name)) {
      console.warn(`check:dts: ${name} does not exist (known, D15)`);
    } else {
      console.error(
        `check:dts: ${name} (declared by ${pkg.name}) does not exist`
      );
      failed = true;
    }
  }
  if (files.length === 0) continue;
  // One program per package, resolved from the package directory (its own
  // dependencies), with Node.js types when the package has them.
  const hasNodeTypes = existsSync(
    join(pkgDir, "node_modules", "@types", "node")
  );
  const result = spawnSync(
    tsc,
    [
      "--ignoreConfig",
      "--noEmit",
      "--pretty",
      "false",
      "--skipLibCheck",
      "false",
      "--strict",
      "--module",
      "node16",
      "--moduleResolution",
      "node16",
      "--target",
      "ES2022",
      "--lib",
      "ES2022,DOM",
      "--types",
      hasNodeTypes ? "node" : "",
      ...files,
    ],
    { cwd: pkgDir, encoding: "utf8" }
  );
  if (result.error) throw result.error;
  // Diagnostics start at column 0; their continuation lines are indented.
  const diagnostics = `${result.stdout}${result.stderr}`
    .split(/\n(?=\S)/)
    .filter((d) => d.trim() !== "");
  const own = diagnostics.filter((d) => !/^[^(]*node_modules[\\/]/.test(d));
  const external = diagnostics.length - own.length;
  if (own.length > 0 || (result.status !== 0 && diagnostics.length === 0)) {
    console.error(own.join("\n"));
    console.error(`check:dts: ${pkg.name} failed`);
    failed = true;
  }
  if (external > 0) {
    const where = new Set(
      diagnostics
        .filter((d) => !own.includes(d))
        .map((d) =>
          d.slice(0, d.indexOf("(")).replace(/^.*node_modules[\\/]/, "")
        )
    );
    console.warn(
      `check:dts: ${pkg.name}: ${external} diagnostics in dependencies (${[
        ...where,
      ].join(", ")})`
    );
  }
  checked += files.length;
}
if (!failed)
  console.log(
    `check:dts: ${checked} declaration entries of our own type-check`
  );
process.exit(failed ? 1 : 0);
