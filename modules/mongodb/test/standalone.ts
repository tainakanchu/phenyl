/** A MongoDB that is not a replica set, and so has no transactions. */
import { spawn, spawnSync } from "child_process";
import { once } from "events";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

/**
 * It needs mongod itself, which an external MongoDB (MONGODB_URL) may not come
 * with.
 */
export const hasMongod = spawnSync("mongod", ["--version"]).status === 0;

export type Standalone = { url: string; stop: () => Promise<void> };

export function startStandalone(port: number): Standalone {
  const dir = mkdtempSync(path.join(tmpdir(), "phenyl-standalone-"));
  const mongod = spawn(
    "mongod",
    ["--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1"],
    { stdio: "ignore" }
  );
  return {
    url: `mongodb://127.0.0.1:${port}`,
    stop: async () => {
      if (mongod.exitCode === null) {
        const exited = once(mongod, "exit");
        mongod.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
