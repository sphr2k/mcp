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
    smoke: z
      .object({
        tool: z.string().max(200),
        argumentsJson: z.string().max(20_000),
        expectedText: z.string().max(500),
        expectedTools: z.array(z.string().min(1).max(200)).max(200),
        responses: z
          .array(
            z
              .object({
                method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
                path: z.string().max(1000),
                status: z.number().int().min(200).max(599),
                bodyJson: z.string().max(20_000),
              })
              .strict(),
          )
          .max(16),
      })
      .strict(),
    reference: z
      .object({
        module: z.string().max(300),
        factory: z.string().max(100),
        sdk: z.enum(["v1", "v2", "none"]),
        argumentsJson: z.string().max(20_000),
      })
      .strict(),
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
    "TARGET: Cloudflare Workers, one stateless Streamable HTTP MCP endpoint compatible with the upstream SDK's supported MCP versions.",
    "CONTRACT: Return exactly one JSON object matching the supplied JSON Schema. No Markdown.",
    "OUTPUT files must live only under src/__mcp_adapter__/ and entrypoint must be within that directory.",
    "For MCP SDK v1 use the upstream McpServer factory and WebStandardStreamableHTTPServerTransport from @modelcontextprotocol/sdk/server/webStandardStreamableHttp.js, creating a fresh server and stateless transport for each request.",
    "For MCP SDK v2 use createMcpHandler from agents/mcp/server and a fresh v2 McpServer factory.",
    "The build pipeline already inlines static relative JSON reads of the form createRequire(import.meta.url)('../package.json'); do not reject a repository solely for that pattern. Other dynamic filesystem or native Node APIs still require compatibility evidence.",
    "Reuse the upstream project's existing MCP tool definitions and handlers; do not reimplement functionality.",
    "An upstream CommonJS MCP server must NOT be returned directly from its legacy factory.",
    "Expose exactly /mcp. Require a trusted Cloudflare Access runtime context (ctx.access), returning HTTP 401 before MCP handling if absent. Never trust caller-supplied headers or static bearer tokens.",
    "Reject missing/invalid tokens with HTTP 401; require token length >=32.",
    "Do not read or write secrets. All external API credentials are Worker env bindings (no env files).",
    "Non-secret Worker settings are available as env bindings; use the configured values rather than process.env.",
    "Configured non-secret bindings:",
    JSON.stringify(server.worker.vars ?? {}),
    "Do not log credentials, call external systems, change files or execute repository code.",
    "Do not touch or import from the internet. Inspect only current source tree.",
    "If the source is STDIO-only, relies on native Node APIs, cannot be safely adapted, or",
    "you cannot identify each secret binding, respond status=unsupported with reason, entrypoint='', files=[], dependencies=[].",
    "dependencies is an array of {name, version} entries; versions must be fixed registry versions, never git/file/url/latest.",
    "For a ready adapter provide smoke: tool (one real tool name), argumentsJson (valid JSON object with valid arguments), expectedText (nonempty text expected in a successful result), expectedTools (all upstream tool names for the configured settings), and responses (mock HTTP responses for every external request the tool needs, each with method, URL pathname, status and valid JSON bodyJson). Use fictional values and never use credentials. For unsupported, use empty smoke values and arrays.",
    "For a ready adapter also provide reference: module is the existing upstream source file, factory is its actual exported server factory identifier, sdk is v1 or v2, argumentsJson is a JSON array of arguments to invoke the unchanged factory. To inject fake Worker bindings in the reference, encode them as {\"$binding\":\"BINDING_NAME\"}; use {\"$runtime\":\"fetch\"} for a fetch function bound to the Worker global. Use configured non-secret settings or literals for other arguments. The verifier will run the original factory and compare tool schemas and results. If no original factory can be called this way, return unsupported. For unsupported use reference={module:'',factory:'',sdk:'none',argumentsJson:''}.",
    "You may inspect files using read-only shell commands such as rg, sed and cat. Do not execute repository code, install packages, change files, access the network, or deploy.",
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
  if (
    !a.reference.module ||
    a.reference.module.startsWith("/") ||
    a.reference.module.split("/").includes("..") ||
    a.reference.module.startsWith("src/__mcp_adapter__/") ||
    !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(a.reference.factory) ||
    a.reference.sdk === "none" ||
    !existsSync(join(root, a.reference.module))
  )
    throw new Error("A ready adapter needs an existing upstream reference factory");
  if (
    !a.smoke.tool ||
    !a.smoke.expectedText ||
    !a.smoke.expectedTools.includes(a.smoke.tool) ||
    new Set(a.smoke.expectedTools).size !== a.smoke.expectedTools.length
  )
    throw new Error("A ready adapter needs a tool invocation and distinct expected tool names");
  try {
    const args = JSON.parse(a.smoke.argumentsJson);
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error();
    if (!Array.isArray(JSON.parse(a.reference.argumentsJson))) throw new Error();
    for (const response of a.smoke.responses) {
      if (
        !response.path.startsWith("/") ||
        response.path.includes("?") ||
        response.path.includes("#")
      )
        throw new Error();
      JSON.parse(response.bodyJson);
    }
    if (
      new Set(a.smoke.responses.map((response) => `${response.method} ${response.path}`)).size !==
      a.smoke.responses.length
    )
      throw new Error();
  } catch {
    throw new Error("Invalid adapter smoke test arguments or mock responses");
  }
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
  verify: (candidate: AdapterResponse) => void = () => {},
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
        verify(result);
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith("Adapter unsupported:")) throw error;
        if (attempt === 3)
          throw new Error(
            `Codex adapter did not satisfy its contract after ${attempt} attempts: ${message}`,
          );
        const diagnostic =
          message.length > 2000
            ? `${message.slice(0, 1000)}\n...\n${message.slice(-1000)}`
            : message;
        feedback = `\nThe previous response was rejected by the validator: ${diagnostic}\nReturn a corrected complete JSON response.`;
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
