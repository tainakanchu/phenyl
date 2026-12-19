// Compiles consumer.ts as a consumer of the built packages under each
// moduleResolution, then runs the node16 outputs (CommonJS and ES module)
// with Node.js. node10 needs TypeScript 6 (TypeScript 7 removed it).
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsc7 = join(here, "..", "..", "node_modules", ".bin", "tsc");
const tsc6 = join(
  dirname(require.resolve("typescript-6/package.json")),
  "bin",
  "tsc"
);
const out = join(here, "tmp");

const common = {
  strict: true,
  target: "ES2022",
  lib: ["ES2022", "DOM"],
  types: [],
  skipLibCheck: true,
  jsx: "react-jsx",
};
const cases = [
  // name, compiler, file extension, package type, options, run with Node
  [
    "node10",
    [process.execPath, tsc6],
    ".ts",
    "commonjs",
    {
      module: "commonjs",
      moduleResolution: "node10",
      ignoreDeprecations: "6.0",
    },
    false,
  ],
  [
    "node16-cjs",
    [tsc7],
    ".ts",
    "commonjs",
    { module: "node16", moduleResolution: "node16" },
    true,
  ],
  [
    "node16-esm",
    [tsc7],
    ".ts",
    "module",
    { module: "node16", moduleResolution: "node16" },
    true,
  ],
  [
    "nodenext-esm",
    [tsc7],
    ".mts",
    "commonjs",
    { module: "nodenext", moduleResolution: "nodenext" },
    true,
  ],
  [
    "bundler",
    [tsc7],
    ".ts",
    "module",
    { module: "esnext", moduleResolution: "bundler" },
    false,
  ],
];

rmSync(out, { recursive: true, force: true });
let failed = false;
for (const [name, [cmd, ...args], ext, type, options, runIt] of cases) {
  const dir = join(out, name);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(here, "consumer.ts"), join(dir, `consumer${ext}`));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { ...common, ...options, outDir: "dist", rootDir: "." },
      files: [`consumer${ext}`],
    })
  );
  const result = spawnSync(cmd, [...args, "-p", dir], { encoding: "utf8" });
  if (result.status !== 0) {
    console.error(`${name}: compile failed\n${result.stdout}${result.stderr}`);
    failed = true;
    continue;
  }
  if (runIt) {
    const js = join(dir, "dist", `consumer${ext.replace("ts", "js")}`);
    const code =
      type === "module" || ext === ".mts"
        ? `const m = await import(${JSON.stringify(`file://${js}`)});`
        : `const m = (await import("node:module")).createRequire(import.meta.url)(${JSON.stringify(js)});`;
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `${code} const bad = [...Object.entries(m.values).filter(([, v]) => typeof v !== "function" && typeof v !== "object"), ...Object.entries(m.classes).filter(([, v]) => typeof v !== "function" || typeof v.prototype !== "object")]; if (bad.length) { console.error(bad); process.exit(1); }`,
      ],
      { encoding: "utf8", cwd: dir }
    );
    if (run.status !== 0) {
      console.error(`${name}: run failed\n${run.stdout}${run.stderr}`);
      failed = true;
      continue;
    }
  }
  console.log(`ts-consumer: ${name} ok`);
}
process.exit(failed ? 1 : 0);
