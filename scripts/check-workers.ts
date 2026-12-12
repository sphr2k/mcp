// Install, type-check and test every Worker package under workers/.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const workersDir = join(import.meta.dir, "..", "workers");

async function run(name: string, step: string, cwd: string, cmd: string[]) {
  console.log(`[${name}] ${step}`);
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`[${name}] ${step} failed (exit ${code})`);
    process.exit(code || 1);
  }
}

const names = readdirSync(workersDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(workersDir, e.name, "package.json")))
  .map((e) => e.name)
  .sort();

for (const name of names) {
  const cwd = join(workersDir, name);
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  await run(name, "install", cwd, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]);
  if (pkg.scripts?.typecheck) await run(name, "typecheck", cwd, ["bun", "run", "typecheck"]);
  if (pkg.scripts?.test) await run(name, "test", cwd, ["bun", "run", "test"]);
}
