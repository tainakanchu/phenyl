import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

/**
 * Settings shared by every module's vitest.config.mts.
 *
 * - Test files are transformed by Vite (no TypeScript compiler involved).
 *   Type checking of tests stays with `tsc --noEmit` (`type-check` script).
 * - Workspace dependencies (@phenyl/*) resolve to their built CommonJS
 *   entries (the `require` condition of "exports", `test` depends on `build`
 *   in turbo.json), as before the ES module build (ADR-0018). They are
 *   aliased explicitly: left to Vite, the same package was resolved to the
 *   ES module build from one importer and to the CommonJS build from
 *   another within one test run, depending on the environment, which
 *   splits class identity (`instanceof`). They are externalized so Node
 *   loads them as-is instead of being re-transformed by Vite. The ES module
 *   builds are checked by `pnpm check:exports`.
 * - Tests import describe/it/expect/... from "vitest" explicitly (no globals).
 */
const modules = join(dirname(fileURLToPath(import.meta.url)), "modules");

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** `@phenyl/<name>[/<subpath>]` → the CommonJS file of that export. */
function workspaceAliases(): { find: RegExp; replacement: string }[] {
  const aliases: { find: RegExp; replacement: string }[] = [];
  for (const dir of readdirSync(modules)) {
    const pkgPath = join(modules, dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      if (key.includes("*") || typeof value !== "object" || value === null)
        continue;
      const target = (value as { require?: { default?: string } }).require
        ?.default;
      if (!target) continue;
      aliases.push({
        find: new RegExp(`^${escape(pkg.name + key.slice(1))}$`),
        replacement: join(modules, dir, target),
      });
    }
  }
  return aliases;
}

export default defineProject({
  resolve: {
    alias: workspaceAliases(),
  },
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/lib/**"],
    server: {
      deps: {
        external: [/\/modules\/[^/]+\/lib\//],
      },
    },
  },
});
