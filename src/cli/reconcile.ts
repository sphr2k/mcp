import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, isAbsolute, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import type { BuildTarget } from "./config";
import { resolveWithin } from "./config";
import type { PreparedSource } from "./source";
import { generateAdapter } from "./adapter";
import { verifyAdapter } from "./adapter-check";

type FrozenModules = { worker: string; tooling: string };

export function prepareBuild(
  server: BuildTarget,
  source: PreparedSource,
  frozenModules?: FrozenModules,
) {
  const root = source.path;
  let entrypoint = server.worker.entrypoint;
  if ("adapter" in server && server.adapter.mode === "codex") {
    if (frozenModules) throw new Error("Frozen Worker builds require a native entrypoint");
    const adapter = generateAdapter(server, root, source.fingerprint, undefined, (candidate) =>
      verifyAdapter(server, root, candidate, source.fingerprint),
    );
    entrypoint = adapter.entrypoint;
    return { root, entrypoint, prebuilt: true };
  }
  if (!existsSync(resolveWithin(root, entrypoint)))
    throw new Error("Build entrypoint missing: " + entrypoint);
  if (!existsSync(join(root, "package.json")))
    throw new Error("Worker project needs package.json: " + server.id);
  const packagePath = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  pkg.devDependencies = {
    ...pkg.devDependencies,
    cf: "1.0.0-beta.26",
    "@cloudflare/vite-plugin": "2.0.0-beta.v.9",
    vite: "8.3.5",
  };
  writeFileSync(packagePath, JSON.stringify(pkg, null, 2));
  // A standalone Worker is a public OAuth server, a public or signed endpoint, or has no route
  // at all (internal); none of them gets a controller Access gate.
  if (
    server.auth.type === "oauth" ||
    server.auth.type === "signed" ||
    server.auth.type === "public" ||
    server.auth.type === "internal"
  )
    return installDependencies(root, entrypoint, frozenModules);
  // Every native entrypoint gets an independent, controller-owned Access gate.
  // Source code from a foreign repository must never be trusted to enforce auth.
  const protectedEntrypoint = "src/__mcp_gateway__/entrypoint.ts";
  const wrapperPath = resolveWithin(root, protectedEntrypoint);
  if (existsSync(wrapperPath)) throw new Error("Reserved Access wrapper path exists");
  mkdirSync(dirname(wrapperPath), { recursive: true });
  let importPath = relative(dirname(wrapperPath), resolveWithin(root, entrypoint)).replaceAll(
    "\\",
    "/",
  );
  if (!importPath.startsWith(".")) importPath = "./" + importPath;
  const durableClasses = [
    ...new Set([
      ...(server.worker.durableObjects ?? []),
      ...Object.values(server.worker.containers ?? {}).map((container) => container.className),
    ]),
  ];
  writeFileSync(
    wrapperPath,
    `import upstream from ${JSON.stringify(importPath)};\n` +
      (durableClasses.length
        ? `export { ${durableClasses.join(", ")} } from ${JSON.stringify(importPath)};\n`
        : "") +
      `export default { fetch(request: Request, env: unknown, ctx: { access?: unknown }) {\n` +
      `  if (!ctx?.access) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });\n` +
      `  return upstream.fetch(request, env, ctx);\n` +
      `}, ...(typeof upstream.scheduled === "function" ? { scheduled: upstream.scheduled.bind(upstream) } : {}) };\n`,
    { flag: "wx" },
  );
  return installDependencies(root, protectedEntrypoint, frozenModules);
}

function copyFrozenModules(source: string, destination: string) {
  cpSync(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  for (const entry of readdirSync(destination, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const target = readlinkSync(join(entry.parentPath, entry.name));
    if (
      isAbsolute(target) ||
      relative(destination, resolve(entry.parentPath, target)).startsWith("..")
    )
      throw new Error("Frozen Worker dependency links outside the copied module tree");
  }
}

function installDependencies(root: string, entrypoint: string, frozenModules?: FrozenModules) {
  if (frozenModules) {
    const modules = join(root, "node_modules");
    copyFrozenModules(frozenModules.worker, modules);
    const missing = ["cf", "vite", "@cloudflare/vite-plugin", ".bin/vite"].filter(
      (name) => !existsSync(join(modules, name)),
    );
    if (missing.length) {
      const tooling = join(root, ".gateway-build-tools", "node_modules");
      copyFrozenModules(frozenModules.tooling, tooling);
      for (const name of missing) {
        const path = join(modules, name);
        mkdirSync(dirname(path), { recursive: true });
        symlinkSync(relative(dirname(path), join(tooling, name)), path);
      }
    }
    return { root, entrypoint, prebuilt: false };
  }
  // Build from a sanitized source snapshot; dependency lifecycle scripts are forbidden.
  execFileSync("bun", ["install", "--ignore-scripts", "--no-save"], {
    cwd: root,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
    stdio: "pipe",
  });
  return { root, entrypoint, prebuilt: false };
}
