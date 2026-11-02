import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { z } from "zod";
import type { WorkerServer } from "./config";
import { ensureGeneratedPath } from "./source";

const answerSchema = z.object({
  contractVersion: z.literal(1),
  status: z.enum(["ready", "unsupported"]),
  reason: z.string().max(1000),
  entrypoint: z.string(),
  files: z.array(z.object({ path: z.string(), content: z.string().max(50_000) }).strict()).max(12),
  dependencies: z.record(z.string(), z.string()).refine(o => Object.keys(o).length <= 16),
}).strict();
export type AdapterResponse = z.infer<typeof answerSchema>;

/** This prompt is a deterministic compiler instruction, not an open-ended coding task. */
export function adapterPrompt(server: WorkerServer, sourceSha: string): string {
  return [
    "You are a compatibility adapter compiler, NOT a project engineer.",
    "INPUT: The current directory is the pinned, read-only MCP server source tree.",
    "SOURCE SHA256:", sourceSha,
    "TARGET: Cloudflare Workers, one stateless Streamable HTTP MCP endpoint, MCP 2026-07-28 and legacy 2025.",
    "CONTRACT: Return exactly one JSON object matching the supplied JSON Schema. No Markdown.",
    "OUTPUT files must live only under src/__mcp_adapter__/ and entrypoint must be within that directory.",
    "Use createMcpHandler from agents/mcp/server with an ESM McpServer from @modelcontextprotocol/server.",
    "Reuse the upstream project's existing MCP tool definitions and handlers; do not reimplement functionality.",
    "An upstream CommonJS MCP server must NOT be returned directly from its legacy factory.",
    "Expose exactly /mcp. Enforce Authorization: Bearer env.MCP_UPSTREAM_TOKEN in constant time before any MCP handling.",
    "Reject missing/invalid tokens with HTTP 401; require token length >=32.",
    "Do not read or write secrets. All external API credentials are Worker env bindings (no env files).",
    "Do not log credentials, call external systems, change files or run shell commands.",
    "Do not touch or import from the internet. Inspect only current source tree.",
    "If the source is STDIO-only, relies on native Node APIs, cannot be safely adapted, or",
    "you cannot identify each secret binding, respond status=unsupported with reason, entrypoint='', files=[], dependencies={}.",
    "dependencies may only be fixed registry package versions, never git/file/url/latest.",
    "No shell commands, scripts, permissions or deployment actions in the output.",
    "Source entrypoint hint:", server.worker.entrypoint,
    "Server id:", server.id,
    "Server label:", server.name,
    "Declared URL pathname:", server.worker.path,
    "Return JSON now."
  ].join("\n");
}
export function validateAdapter(raw: unknown, root: string) {
  const a = answerSchema.parse(raw);
  if (a.status === "unsupported") {
    if (a.entrypoint !== "" || a.files.length || Object.keys(a.dependencies).length) throw new Error("Unsupported adapter must set entrypoint empty, files=[], dependencies={}");
    throw new Error("Adapter unsupported: " + a.reason);
  }
  if (!a.files.length || a.files.length > 12) throw new Error("Adapter must provide files");
  if (a.files.reduce((sum, f) => sum + f.content.length, 0) > 120_000) throw new Error("Adapter exceeds size budget");
  const names = new Set<string>();
  for (const f of a.files) {
    ensureGeneratedPath(root, f.path);
    if (names.has(f.path)) throw new Error("Duplicate generated file path");
    names.add(f.path);
    if (/\b(eval\s*\(|new\s+Function\s*\(|child_process|execSync\s*\()/.test(f.content)) throw new Error("Generated adapter contains prohibited dynamic execution");
  }
  ensureGeneratedPath(root, a.entrypoint);
  if (!names.has(a.entrypoint)) throw new Error("Adapter entrypoint must be included in files");
  for (const [name, version] of Object.entries(a.dependencies)) {
    if (!/^(?:@[-\w.]+\/)?[-\w.]+$/.test(name) || !/^[~^]?\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(version)) {
      throw new Error("Invalid dependency pin: " + name);
    }
  }
  return a;
}
export function generateAdapter(server: WorkerServer, root: string, fingerprint: string): AdapterResponse {
  const dir = mkdtempSync(join(tmpdir(), "mcp-codex-contract-"));
  try {
    const schemaPath = resolve(import.meta.dir, "../../schemas/adapter-output.schema.json");
    const out = join(dir, "result.json");
    const model = server.adapter.model;
    // Explicit allowlist of variables. Never give Codex Cloudflare credentials or Bring secrets.
    const pass = ["HOME", "PATH", "CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY"];
    const env = Object.fromEntries(pass.filter(k => process.env[k]).map(k => [k, process.env[k]]));
    execFileSync("codex", ["exec", "--model", model, "--sandbox", "read-only",
      "--output-schema", schemaPath, "--output-last-message", out, "-"], {
      cwd: root, input: adapterPrompt(server, fingerprint), encoding: "utf8",
      env, maxBuffer: 2 * 1024 * 1024, timeout: 300_000, stdio: ["pipe", "pipe", "pipe"]
    });
    if (!existsSync(out)) throw new Error("Codex returned no adapter output");
    const result = validateAdapter(JSON.parse(readFileSync(out, "utf8")), root);
    for (const f of result.files) {
      const path = ensureGeneratedPath(root, f.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, f.content, { mode: 0o644 });
    }
    return result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
