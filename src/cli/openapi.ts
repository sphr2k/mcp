import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { ADAPTER_SOURCE, stripPlayground } from "../../scripts/openapi-adapter.ts";

export function isSafeApiBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      value.length <= 4096
    );
  } catch {
    return false;
  }
}

/** Parser diagnostics can echo source excerpts, including credentials; never forward them. */
function safeParseOpenApi(content: string): unknown {
  try {
    return parse(content, { uniqueKeys: true });
  } catch {
    throw new Error("Invalid OpenAPI specification: unable to parse JSON or YAML");
  }
}

export function openApiServers(content: string): Array<{ url: string; description?: string }> {
  const spec: unknown = safeParseOpenApi(content);
  if (!spec || typeof spec !== "object" || !("servers" in spec) || !Array.isArray(spec.servers))
    return [];
  const servers: Array<{ url: string; description?: string }> = [];
  for (const entry of spec.servers) {
    if (!entry || typeof entry !== "object" || typeof entry.url !== "string") continue;
    const expanded = entry.url.replace(/\{([^{}]+)\}/g, (match: string, key: string) => {
      const value = entry.variables?.[key]?.default;
      return typeof value === "string" || typeof value === "number" ? String(value) : match;
    });
    if (
      !isSafeApiBaseUrl(expanded) ||
      /[{}]/.test(expanded) ||
      servers.some((server) => server.url === expanded)
    )
      continue;
    servers.push({
      url: expanded,
      ...(typeof entry.description === "string" && entry.description.trim()
        ? { description: entry.description.trim().slice(0, 120) }
        : {}),
    });
  }
  return servers;
}

/** Fetch remote specifications once; the generator consumes the same snapshot. */
export async function inspectOpenApiSpec(spec: string): Promise<{
  input: string;
  servers: ReturnType<typeof openApiServers>;
  multipleServers: boolean;
  verify(): void;
  cleanup(): void;
}> {
  if (/^https?:\/\//i.test(spec)) {
    const url = new URL(spec);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      throw new Error("OpenAPI URL must be HTTPS without credentials, query or fragment");
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok)
      throw new Error(`Could not fetch OpenAPI specification (HTTP ${response.status})`);
    const content = await response.text();
    if (Buffer.byteLength(content) > 4 * 1024 * 1024)
      throw new Error("OpenAPI specification exceeds 4 MiB");
    const servers = openApiServers(content);
    const doc = safeParseOpenApi(content) as { servers?: unknown[] };
    const multipleServers = Array.isArray(doc?.servers) && doc.servers.length > 1;
    const temp = mkdtempSync(join(tmpdir(), "mcp-openapi-spec-"));
    const input = join(temp, "openapi.yaml");
    try {
      writeFileSync(input, content, { mode: 0o600 });
    } catch (error) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    return {
      input,
      servers,
      multipleServers,
      verify() {},
      cleanup: () => rmSync(temp, { recursive: true, force: true }),
    };
  }
  const input = resolve(spec);
  if (!existsSync(input)) throw new Error("OpenAPI file not found");
  const content = readFileSync(input, "utf8");
  if (Buffer.byteLength(content) > 4 * 1024 * 1024)
    throw new Error("OpenAPI specification exceeds 4 MiB");
  return {
    input,
    servers: openApiServers(content),
    multipleServers: (() => {
      const doc = safeParseOpenApi(content) as { servers?: unknown[] };
      return Array.isArray(doc?.servers) && doc.servers.length > 1;
    })(),
    verify() {
      if (readFileSync(input, "utf8") !== content)
        throw new Error("OpenAPI specification changed during selection; retry");
    },
    cleanup() {},
  };
}

/** Generate in isolation; never forward credentials or generator diagnostics to the terminal. */
export function generateOpenApiWorker(id: string, spec: string, baseUrl?: string) {
  const temp = mkdtempSync(join(tmpdir(), "mcp-openapi-"));
  const output = join(temp, "worker");
  try {
    let input = spec;
    if (/^https?:\/\//i.test(spec)) {
      const url = new URL(spec);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error("OpenAPI URL must be HTTPS without credentials, query or fragment");
    } else input = resolve(spec);
    if (!input.startsWith("https://") && !existsSync(input))
      throw new Error("OpenAPI file not found");
    try {
      execFileSync(
        process.execPath,
        [
          resolve(
            import.meta.dir,
            "../../node_modules/openapi-mcp-generator/bin/openapi-mcp-generator.js",
          ),
          "--input",
          input,
          "--output",
          output,
          "--server-name",
          id,
          "--server-version",
          "1.0.0",
          "--transport",
          "cloudflare-worker",
          "--inbound-auth",
          "bearer",
          ...(baseUrl ? ["--base-url", baseUrl] : []),
        ],
        {
          stdio: "pipe",
          timeout: 120_000,
          env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
        },
      );
    } catch {
      throw new Error(
        "OpenAPI generation failed; check that the specification is valid OpenAPI 3 and has an unambiguous server URL",
      );
    }
    const example = readFileSync(join(output, ".dev.vars.example"), "utf8");
    const secrets = [...example.matchAll(/^# ([A-Z_][A-Z0-9_]*)="\.\.\."$/gm)]
      .map((match) => match[1])
      .filter(
        (name) =>
          !["MCP_AUTH_TOKEN", "MCP_AUTH_TOKENS", "MCP_ALLOW_MISSING_CREDENTIALS"].includes(name) &&
          !name.endsWith("_TOKEN_URL"),
      );
    const index = join(output, "src/index.ts");
    writeFileSync(index, stripPlayground(readFileSync(index, "utf8")));
    rmSync(join(output, "src/playground.ts"), { force: true });
    writeFileSync(join(output, "src/adapter.ts"), ADAPTER_SOURCE);
    writeFileSync(
      join(output, "src/gateway.ts"),
      `import { serveGenerated } from "./adapter";\nconst headers = { "Cache-Control": "no-store", "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" };\nconst reply = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers });\nexport default {\n  fetch(request: Request, env: Record<string, string>, ctx: { access?: unknown }) {\n    if (!ctx.access) return reply(401, "unauthorized");\n    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");\n    return serveGenerated(request, env);\n  },\n};\n`,
    );
    execFileSync("bun", ["install", "--ignore-scripts"], {
      cwd: output,
      stdio: "pipe",
      timeout: 120_000,
    });
    rmSync(join(output, "node_modules"), { recursive: true, force: true });
    return {
      output,
      secrets: [...new Set(secrets)],
      cleanup: () => rmSync(temp, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
