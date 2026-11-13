/** Python Worker deployment: uv package sync, TS Build Output, authenticated cf upload. */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../workers/offers-python");
const repo = resolve(import.meta.dir, "..");
const run = (command: string, args: string[], cwd: string) =>
  execFileSync(command, args, { cwd, stdio: "inherit" });
run("bun", ["scripts/sync-python-upstreams.ts"], repo);
run("uv", ["run", "pywrangler", "sync"], root);
run("bun", ["scripts/build-python-worker.ts", "workers/offers-python"], repo);
run(
  resolve(repo, "node_modules/.bin/cf"),
  ["deploy", "--prebuilt", ...process.argv.slice(2)],
  root,
);
