// Shared by the build and the release checks.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Packages with module-level state that must not be duplicated
 * (docs/adr/0018-esm-cjs-dual-output.md): their ES module entries re-export
 * the CommonJS build. client: the operation id fallback counter, the
 * exported error classes and symbols; react: the React context of
 * PhenylProvider; redux: the connection probe tokens and the `actions` /
 * `reducer` singletons.
 */
export const SINGLE_INSTANCE = new Set([
  "@phenylene/sync-client",
  "@phenylene/react",
  "@phenylene/redux",
]);

/** The published packages: [directory, package.json]. */
export function publicPackages() {
  const modules = join(root, "modules");
  return readdirSync(modules)
    .sort()
    .map((name) => join(modules, name))
    .filter((dir) => existsSync(join(dir, "package.json")))
    .map((dir) => [
      dir,
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
    ])
    .filter(
      ([, pkg]) => !pkg.private && pkg.name !== "@phenyl/api-explorer-client"
    );
}
