/** Package synced Python modules as Cloudflare Build Output, deployed via cf --prebuilt. */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";

const root = resolve(process.argv[2] ?? "workers/offers-python");
const name = process.argv[3] ?? "mcp-offers-python";
const entry = process.argv[4] ?? "index.py";
const compatibilityDate = process.argv[5] ?? "2026-11-08";
const compatibilityFlags = process.argv[6]?.split(",") ?? ["python_workers"];
const src = join(root, "src");
const runtime = join(root, "python_modules");
const output = join(root, ".cloudflare/output/v0");
const bundle = join(output, "workers/default/bundle");
if (!/^[A-Za-z0-9_]+\.py$/.test(entry) || !existsSync(join(src, entry)))
  throw new Error("Python entrypoint missing");
if (!existsSync(join(runtime, "workers/__init__.py")))
  throw new Error("Python runtime not synced; run uv run pywrangler dev first");

rmSync(join(root, ".cloudflare/output"), { recursive: true, force: true });
mkdirSync(bundle, { recursive: true });
const modules: Record<string, { type: "python" | "data" | "esm" }> = {};
const walk = (base: string, dir: string) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Unsupported symlink: " + entry.name);
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__") continue;
      walk(base, path);
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith(".pyc") || entry.name === ".synced") continue;
    const relativePath = relative(base, path).replaceAll("\\", "/");
    const rel = base === runtime ? "python_modules/" + relativePath : relativePath;
    const dest = join(bundle, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(path, dest);
    modules[rel] =
      rel.endsWith(".py") && base === src
        ? { type: "python" }
        : base === runtime && rel.startsWith("python_modules/workers/") && /\.m?js$/.test(rel)
          ? { type: "esm" }
          : { type: "data" };
  }
};
walk(src, src);
walk(runtime, runtime);
modules[entry] = { type: "python" };
mkdirSync(output, { recursive: true });
writeFileSync(
  join(output, "config.json"),
  JSON.stringify({ buildContext: { isPreview: false, mode: "production" } }),
);
writeFileSync(
  join(output, "workers/default/worker.config.json"),
  JSON.stringify({
    name,
    compatibilityDate,
    compatibilityFlags,
    workersDev: false,
    manifest: { type: "complete", mainModule: entry, modules },
  }),
);
const parsed = await readBuildOutput(root);
console.log(
  JSON.stringify({
    name,
    modules: Object.keys(modules).length,
    mainModule: parsed.workers.default.config.manifest?.mainModule,
  }),
);
