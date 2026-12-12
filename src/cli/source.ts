import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  lstatSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { BuildTarget } from "./config.ts";
import { resolveWithin } from "./config.ts";

const omit = new Set([
  ".git",
  "node_modules",
  ".cloudflare",
  ".wrangler",
  ".wrangler-build",
  ".env",
  ".dev.vars",
  ".mcp-gateway",
  "config",
  "tests",
  "test",
  ".github",
  ".npmrc",
  ".yarnrc",
  ".netrc",
  ".pypirc",
  ".ssh",
  ".aws",
  ".secrets",
  "credentials.json",
  "secrets.yaml",
]);
const prohibited = /(^|\/)(\.env($|\.)|\.dev\.vars($|\.)|\.git($|\/)|node_modules($|\/))/;
export function mirrorSource(src: string, dest: string, root = true): void {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src).sort()) {
    if (
      omit.has(name) ||
      name.startsWith(".env") ||
      name.startsWith(".dev.vars") ||
      /\.(pem|key|p12)$/.test(name)
    )
      continue;
    if (root && (name === "scripts" || name === "README.md" || name === "AGENTS.md")) continue;
    const file = join(src, name);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error("Source contains symlink: " + file);
    if (stat.isDirectory()) mirrorSource(file, join(dest, name), false);
    else if (stat.isFile()) {
      if (stat.size > 4 * 1024 * 1024) throw new Error("Source file too large: " + file);
      copyFileSync(file, join(dest, name));
    }
  }
}
export function hashSource(root: string): string {
  const h = createHash("sha256");
  function walk(path: string, prefix: string) {
    for (const name of readdirSync(path).sort()) {
      const rel = prefix ? prefix + "/" + name : name;
      const full = join(path, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error("Source contains symlink: " + rel);
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) {
        h.update(rel);
        h.update(readFileSync(full));
      }
    }
  }
  walk(root, "");
  return h.digest("hex");
}
export interface PreparedSource {
  path: string;
  fingerprint: string;
  cleanup(): void;
}
export function prepareSource(server: BuildTarget, baseDir: string): PreparedSource {
  const parent = mkdtempSync(join(tmpdir(), "mcp-source-"));
  const target = join(parent, "source");
  try {
    if (server.source.type === "local") {
      // Local source paths are intentionally relative to the YAML file. A
      // sibling/parent directory is legitimate (config/portal.yaml -> ..).
      // Git source subpaths remain sandboxed by resolveWithin().
      const actual = resolve(baseDir, server.source.path);
      if (!existsSync(actual)) throw new Error("Local source not found: " + actual);
      mirrorSource(actual, target);
    } else {
      const repo = join(parent, "checkout");
      execFileSync(
        "git",
        ["clone", "--quiet", "--no-checkout", "--filter=blob:none", server.source.url, repo],
        { stdio: "pipe", timeout: 90_000 },
      );
      execFileSync("git", ["-C", repo, "checkout", "--quiet", "--detach", server.source.ref], {
        stdio: "pipe",
        timeout: 90_000,
      });
      const resolved = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      if (resolved !== server.source.ref) throw new Error("Git checkout SHA mismatch");
      mirrorSource(resolveWithin(repo, server.source.path), target);
    }
    // Check source-based Wrangler entrypoint path is bounded.
    const entrypoint = resolveWithin(target, server.worker.entrypoint);
    if (!existsSync(entrypoint)) {
      if (!("adapter" in server) || server.adapter.mode !== "codex")
        throw new Error("Worker entrypoint missing: " + server.worker.entrypoint);
    }
    return {
      path: target,
      fingerprint: hashSource(target),
      cleanup: () => rmSync(parent, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}
export function ensureGeneratedPath(root: string, path: string): string {
  if (
    isAbsolute(path) ||
    prohibited.test(path) ||
    !path.startsWith("src/__mcp_adapter__/") ||
    path.split("/").includes("..")
  )
    throw new Error("Generated path not permitted: " + path);
  const full = resolveWithin(root, path);
  const dir = resolveWithin(root, "src/__mcp_adapter__");
  if (!full.startsWith(dir + "/"))
    throw new Error("Generated path escaped adapter directory: " + path);
  return full;
}
