import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { z } from "zod";
import type { WorkerServer } from "./config";
import { ensureGeneratedPath } from "./source";
import { codexJsonSchema } from "./codex-schema";

const answerSchema = z
  .object({
    contractVersion: z.literal(1),
    status: z.enum(["ready", "unsupported"]),
    reason: z.string().max(1000),
    entrypoint: z.string(),
    files: z
      .array(z.object({ path: z.string(), content: z.string().max(50_000) }).strict())
      .max(12),
    dependencies: z.record(z.string(), z.string()).refine((o) => Object.keys(o).length <= 16),
  })
  .strict();
// Structured Outputs requires closed objects, so dynamic dependencies travel
// as name/version entries and are converted to the package map after validation.
const wireSchema = answerSchema.extend({
  dependencies: z.array(z.object({ name: z.string(), version: z.string() }).strict()).max(16),
});
export type AdapterResponse = z.infer<typeof answerSchema>;

/** This prompt is a deterministic compiler instruction, not an open-ended coding task. */
export function adapterPrompt(server: WorkerServer, sourceSha: string): string {
  return [
    "You are a compatibility adapter compiler, NOT a project engineer.",
    "INPUT: The current directory is the pinned, read-only MCP server source tree.",
    "SOURCE SHA256:",
    sourceSha,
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
    "you cannot identify each secret binding, respond status=unsupported with reason, entrypoint='', files=[], dependencies=[].",
    "dependencies is an array of {name, version} entries; versions must be fixed registry versions, never git/file/url/latest.",
    "No shell commands, scripts, permissions or deployment actions in the output.",
    "Source entrypoint hint:",
    server.worker.entrypoint,
    "Server id:",
    server.id,
    "Server label:",
    server.name,
    "Declared URL pathname:",
    server.worker.path,
    "Return JSON now.",
  ].join("\n");
}
export function validateAdapter(raw: unknown, root: string) {
  const a = answerSchema.parse(raw);
  if (a.status === "unsupported") {
    if (a.entrypoint !== "" || a.files.length || Object.keys(a.dependencies).length)
      throw new Error("Unsupported adapter must set entrypoint empty, files=[], dependencies={}");
    throw new Error("Adapter unsupported: " + a.reason);
  }
  if (!a.files.length || a.files.length > 12) throw new Error("Adapter must provide files");
  if (a.files.reduce((sum, f) => sum + f.content.length, 0) > 120_000)
    throw new Error("Adapter exceeds size budget");
  const names = new Set<string>();
  for (const f of a.files) {
    ensureGeneratedPath(root, f.path);
    if (names.has(f.path)) throw new Error("Duplicate generated file path");
    names.add(f.path);
    if (/\b(eval\s*\(|new\s+Function\s*\(|child_process|execSync\s*\()/.test(f.content))
      throw new Error("Generated adapter contains prohibited dynamic execution");
  }
  ensureGeneratedPath(root, a.entrypoint);
  if (!names.has(a.entrypoint)) throw new Error("Adapter entrypoint must be included in files");
  for (const [name, version] of Object.entries(a.dependencies)) {
    if (
      !/^(?:@[-\w.]+\/)?[-\w.]+$/.test(name) ||
      !/^\d+\.\d+\.\d+(?:-[\w.]+)?(?:\+[\w.]+)?$/.test(version)
    ) {
      throw new Error("Invalid dependency pin: " + name);
    }
  }
  return a;
}
export function generateAdapter(
  server: WorkerServer,
  root: string,
  fingerprint: string,
  run: (
    args: string[],
    options: { cwd: string; input: string; env: Record<string, string> },
  ) => void = (args, options) => {
    execFileSync("codex", args, {
      ...options,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      timeout: 300_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  },
): AdapterResponse {
  const dir = mkdtempSync(join(tmpdir(), "mcp-codex-contract-"));
  try {
    const schemaPath = join(dir, "schema.json");
    writeFileSync(schemaPath, JSON.stringify(codexJsonSchema(wireSchema)), { mode: 0o600 });
    const out = join(dir, "result.json");
    const model = server.adapter.model;
    // Explicit allowlist of variables. Never give Codex Cloudflare credentials or Bring secrets.
    const pass = ["HOME", "PATH", "CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY"];
    const env = Object.fromEntries(
      pass.filter((k) => process.env[k]).map((k) => [k, process.env[k]!]),
    );
    let feedback = "";
    let result: AdapterResponse | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      rmSync(out, { force: true });
      run(
        [
          "exec",
          "--model",
          model,
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          "--output-schema",
          schemaPath,
          "--output-last-message",
          out,
          "-",
        ],
        { cwd: root, input: adapterPrompt(server, fingerprint) + feedback, env },
      );
      try {
        if (!existsSync(out)) throw new Error("Codex returned no adapter output");
        const raw = wireSchema.parse(JSON.parse(readFileSync(out, "utf8")));
        const dependencies = Object.fromEntries(
          raw.dependencies.map(({ name, version }) => [name, version]),
        );
        if (Object.keys(dependencies).length !== raw.dependencies.length)
          throw new Error("Duplicate dependency name");
        result = validateAdapter({ ...raw, dependencies }, root);
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith("Adapter unsupported:")) throw error;
        if (attempt === 3)
          throw new Error(
            `Codex adapter did not satisfy its contract after ${attempt} attempts: ${message}`,
          );
        feedback = `\nThe previous response was rejected by the validator: ${message.slice(0, 2000)}\nReturn a corrected complete JSON response.`;
      }
    }
    if (!result) throw new Error("Adapter generation failed");
    for (const f of result.files) {
      const path = ensureGeneratedPath(root, f.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, f.content, { mode: 0o644 });
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
