// Guard run by `pnpm release` before anything is built or published.
// Publishing a version to npm cannot be undone, so refuse when:
//
// - changesets are pending (.changeset/*.md other than README.md): the
//   versions have not been bumped yet (`pnpm version-packages` was not run
//   and merged), so the current, possibly never-released versions would be
//   published. In pre mode (.changeset/pre.json) consumed changesets stay in
//   the directory, so this check is skipped there.
// - the non-private workspace packages do not all have the same version:
//   they form one `fixed` group (ADR-0017), so a mismatch means the
//   versioning step went wrong.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const changesetDir = join(root, ".changeset");
const errors = [];

const preMode = existsSync(join(changesetDir, "pre.json"));
if (!preMode) {
  const pending = readdirSync(changesetDir).filter(
    (f) => f.endsWith(".md") && f !== "README.md"
  );
  if (pending.length > 0) {
    errors.push(
      `${pending.length} changeset(s) are pending (${pending.join(", ")}).\n` +
        "  Run `pnpm version-packages`, merge the result, and release from that commit."
    );
  }
}

// The workspace as pnpm sees it (honours the exclusions in pnpm-workspace.yaml).
const ls = spawnSync("pnpm", ["ls", "-r", "--depth", "-1", "--json"], {
  cwd: root,
  encoding: "utf8",
});
if (ls.status !== 0) {
  console.error(ls.stderr || ls.stdout);
  console.error("check-release: `pnpm ls -r` failed");
  process.exit(1);
}
const packages = JSON.parse(ls.stdout).filter(
  (p) => p.path !== root && !p.private
);
const versions = new Map();
for (const p of packages) {
  const names = versions.get(p.version) ?? [];
  names.push(p.name);
  versions.set(p.version, names);
}
if (versions.size !== 1) {
  errors.push(
    "The published packages do not share one version (fixed group, ADR-0017):\n" +
      [...versions]
        .map(([v, names]) => `  ${v}: ${names.sort().join(", ")}`)
        .join("\n")
  );
}

if (errors.length > 0) {
  console.error("check-release: refusing to publish.\n");
  for (const e of errors) console.error(`- ${e}\n`);
  process.exit(1);
}
console.log(
  `check-release: ${packages.length} packages at ${[...versions.keys()][0]}` +
    (preMode ? " (pre mode)" : "") +
    ", no pending changesets."
);
