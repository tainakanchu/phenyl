// CommonJS in both builds (a .cts file is emitted as .cjs): it needs
// `require.resolve.paths`, which ES modules do not have.
import * as fs from "node:fs";
import * as path from "node:path";

/** The directory of the installed package `name`, as seen from here. */
export const pkgDir = (name: string): string => {
  const dir = (require.resolve.paths(name) || []).find((p) =>
    fs.existsSync(path.join(p, name, "package.json"))
  );

  if (!dir) {
    throw new Error(`Cannot find ${name}`);
  }

  return path.join(dir, name);
};
