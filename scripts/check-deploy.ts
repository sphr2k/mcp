// `cf deploy --dry-run` for every Portal-managed JavaScript Worker, using a config
// generated from config/portal.yaml. Pass Worker ids to check only those.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/cli/config";
import { writeDevConfig } from "./dev-config";

const root = resolve(import.meta.dir, "..");
const { config } = loadConfig(join(root, "config/portal.yaml"));
const wanted = process.argv.slice(2);
const ids = config.servers
  .flatMap((s) =>
    s.deployment === "managed" && s.adapter.mode === "native" && s.source.type === "local"
      ? [s.id]
      : [],
  )
  .filter((id) => !wanted.length || wanted.includes(id));
let failed = false;
try {
  for (const id of ids) {
    writeDevConfig(root, id);
    console.log(`[${id}] cf deploy --dry-run`);
    const proc = Bun.spawn(["node_modules/.bin/cf", "deploy", "--dry-run"], {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await proc.exited) !== 0) {
      console.error(`[${id}] cf deploy --dry-run failed`);
      failed = true;
    }
  }
} finally {
  rmSync(join(root, "cloudflare.config.ts"), { force: true });
}
process.exit(failed ? 1 : 0);
