// Builds the package in the current directory (each package's `build`
// script) into CommonJS and ES modules (docs/adr/0018-esm-cjs-dual-output.md):
//
// - lib/        CommonJS (`tsc -p tsconfig.build.json`), the `require`
//               condition, `main` and `types`, as before.
// - lib/esm/    ES modules (the `import` condition and `module`), with a
//               `{"type":"module"}` package.json. Either compiled from src
//               (`module: esnext`), or, for the packages that must exist
//               once per process (SINGLE_INSTANCE), thin entries that
//               re-export the CommonJS build, so that `import` and
//               `require` share one instance.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, relative } from "node:path";
import { root, SINGLE_INSTANCE } from "./packages.mjs";

const tsc = join(root, "node_modules", ".bin", "tsc");
const pkgDir = process.cwd();
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const esmDir = join(pkgDir, "lib", "esm");

function run(args) {
  const result = spawnSync(tsc, args, { cwd: pkgDir, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** The entry points of `exports` (not patterns): [cjsFile, esmFile]. */
function entryPoints() {
  const entries = [];
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    if (key.includes("*") || typeof value !== "object") continue;
    entries.push([value.require.default, value.import.default]);
  }
  if (entries.length === 0) {
    throw new Error(`${pkg.name}: no "exports" entry points`);
  }
  return entries;
}

rmSync(esmDir, { recursive: true, force: true });
run(["-p", "tsconfig.build.json"]);

if (SINGLE_INSTANCE.has(pkg.name)) {
  const require = createRequire(join(pkgDir, "package.json"));
  for (const [cjsFile, esmFile] of entryPoints()) {
    const names = Object.keys(require(join(pkgDir, cjsFile))).sort();
    if (names.includes("default")) {
      throw new Error(`${pkg.name}: ${cjsFile} has a default export`);
    }
    const target = join(pkgDir, esmFile);
    const from = posix.relative(
      posix.dirname(esmFile),
      cjsFile.replace(/^\.\//, "")
    );
    const header = `// ES module entry of ${pkg.name}: re-exports the CommonJS build, so that\n// \`import\` and \`require\` share one instance (ADR-0018).\n`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      `${header}export {\n${names.map((n) => `  ${n},\n`).join("")}} from "${from}";\n`
    );
    writeFileSync(
      target.replace(/\.js$/, ".d.ts"),
      `${header}export * from "${from}";\n`
    );
  }
} else {
  run([
    "-p",
    "tsconfig.build.json",
    "--module",
    "esnext",
    "--moduleResolution",
    "bundler",
    "--outDir",
    relative(pkgDir, esmDir),
  ]);
}
mkdirSync(esmDir, { recursive: true });
writeFileSync(
  join(esmDir, "package.json"),
  `${JSON.stringify({ type: "module" }, null, 2)}\n`
);
