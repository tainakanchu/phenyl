// Packs every published package (`pnpm pack`, as `changeset publish`
// publishes it; run `pnpm build` first, `pnpm check:pack` does) and checks
// the tarballs:
//
// - no sources, tests or configuration (src/, test/, tsconfig*, vitest*);
// - every path the manifest names (main, module, types, browser, the
//   targets of "exports", files) is in the tarball (a nonexistent `types`
//   such as D15's, or a `files` entry such as http-client's former
//   global-fetch.js, fails);
// - @arethetypeswrong/cli finds no problem in the types of any entry point
//   under node10, node16 (CommonJS and ES module) and bundler resolution.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicPackages, root } from "./packages.mjs";

const attw = join(root, "node_modules", ".bin", "attw");
const out = mkdtempSync(join(tmpdir(), "phenyl-pack-"));
const forbidden =
  /^(src|test|type-test|examples)\/|^tsconfig[^/]*\.json$|^vitest[^/]*$|\.test\.[^/]+$/;

/** Every path named by the manifest (relative, without "./"). */
function declaredPaths(pkg) {
  const paths = new Set();
  const add = (p) => typeof p === "string" && paths.add(p.replace(/^\.\//, ""));
  add(pkg.main);
  // Without it Node.js reads lib/esm as CommonJS (or, from 22.12 on, guesses).
  if (pkg.module) add("lib/esm/package.json");
  add(pkg.module);
  add(pkg.types);
  for (const [from, to] of Object.entries(pkg.browser ?? {})) {
    add(from);
    add(to);
  }
  const visit = (value) => {
    if (typeof value === "string") add(value);
    else if (value && typeof value === "object")
      Object.values(value).forEach(visit);
  };
  visit(pkg.exports);
  // CHANGELOG.md is written by `changeset version`, at release time.
  for (const file of pkg.files ?? []) if (file !== "CHANGELOG.md") add(file);
  return [...paths];
}

function present(path, files) {
  if (path.includes("*")) {
    const [prefix, suffix] = path.split("*");
    return files.some((f) => f.startsWith(prefix) && f.endsWith(suffix));
  }
  return files.includes(path) || files.some((f) => f.startsWith(`${path}/`));
}

let failed = false;
try {
  for (const [dir, pkg] of publicPackages()) {
    const problems = [];
    const dest = join(out, pkg.name.replace("/", "__"));
    const pack = spawnSync("pnpm", ["pack", "--pack-destination", dest], {
      cwd: dir,
      encoding: "utf8",
    });
    if (pack.status !== 0) {
      console.error(
        `check:pack: ${pkg.name}: pnpm pack failed\n${pack.stderr}`
      );
      failed = true;
      continue;
    }
    const tarball = join(
      dest,
      readdirSync(dest).find((f) => f.endsWith(".tgz"))
    );
    const list = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
    const files = list.stdout
      .split("\n")
      .filter(Boolean)
      .map((f) => f.replace(/^package\//, ""));
    for (const f of files) {
      if (forbidden.test(f)) problems.push(`packs ${f}`);
    }
    for (const p of declaredPaths(pkg)) {
      if (!present(p, files)) problems.push(`${p} is declared but not packed`);
    }
    const types = spawnSync(attw, [tarball, "--format", "ascii"], {
      encoding: "utf8",
    });
    if (types.status !== 0) {
      problems.push(`attw:\n${types.stdout}${types.stderr}`);
    }
    if (problems.length > 0) {
      failed = true;
      for (const p of problems) console.error(`check:pack: ${pkg.name}: ${p}`);
    } else {
      console.log(`check:pack: ${pkg.name}: ${files.length} files`);
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
