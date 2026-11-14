import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { copyGeneratedWorker } from "../src/cli/add";
import {
  generateOpenApiWorker,
  openApiServers,
  inspectOpenApiSpec,
  isSafeApiBaseUrl,
} from "../src/cli/openapi";

test("generates a bearer-protected MCP Worker from an OpenAPI file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openapi-test-"));
  let result: ReturnType<typeof generateOpenApiWorker> | undefined;
  try {
    const spec = join(dir, "spec.json");
    writeFileSync(
      spec,
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Example", version: "1.0.0" },
        servers: [{ url: "https://test.example.com" }, { url: "https://api.example.com" }],
        paths: {
          "/items": {
            get: { operationId: "listItems", responses: { "200": { description: "OK" } } },
          },
        },
        components: {
          securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "X-API-Key" } },
        },
        security: [{ apiKey: [] }],
      }),
    );
    result = generateOpenApiWorker("example", spec, "https://api.example.com");
    expect(readFileSync(join(result.output, "src/index.ts"), "utf8")).toContain(
      'const DEFAULT_BASE_URL = "https://api.example.com"',
    );
    expect(result.secrets).toEqual(["APIKEY_API_KEY"]);
    execFileSync("bun", ["install", "--ignore-scripts", "--frozen-lockfile"], {
      cwd: result.output,
      stdio: "pipe",
    });
    execFileSync("bun", ["run", "typecheck"], { cwd: result.output, stdio: "pipe" });
    const worker = (await import(join(result.output, "src/gateway.ts"))).default;
    const request = () =>
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    expect((await worker.fetch(request(), { MCP_UPSTREAM_TOKEN: "wrong" })).status).toBe(401);
    const response = await worker.fetch(request(), { MCP_UPSTREAM_TOKEN: "test-token" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("listItems");
  } finally {
    result?.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("saves generated files without replacing an existing worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "openapi-save-"));
  try {
    const source = join(dir, "source");
    const target = join(dir, "worker");
    mkdirSync(join(source, "src"), { recursive: true });
    writeFileSync(join(source, "src", "index.ts"), "generated");
    copyGeneratedWorker(source, target);
    expect(readFileSync(join(target, "src", "index.ts"), "utf8")).toBe("generated");
    expect(() => copyGeneratedWorker(source, target)).toThrow();
    expect(existsSync(join(target, "src", "index.ts"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discovers generic OpenAPI servers and expands defaults without exposing credentials", async () => {
  const yaml = `openapi: 3.0.0
servers:
  - url: https://{environment}.example.com/v1
    description: Primary
    variables:
      environment:
        default: api
  - url: https://test.example.com/v1
    description: Test
  - url: https://user:secret@example.com
  - url: /relative
`;
  expect(openApiServers(yaml)).toEqual([
    { url: "https://api.example.com/v1", description: "Primary" },
    { url: "https://test.example.com/v1", description: "Test" },
  ]);
  expect(openApiServers('{"openapi":"3.0.0"}')).toEqual([]);
  expect(isSafeApiBaseUrl("https://example.com/path?token=secret")).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), "openapi-spec-"));
  try {
    const file = join(dir, "api.yaml");
    writeFileSync(file, yaml);
    const inspection = await inspectOpenApiSpec(file);
    expect(inspection.servers).toHaveLength(2);
    writeFileSync(file, "servers: []");
    expect(() => inspection.verify()).toThrow("changed during selection");
    inspection.cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenAPI parser never leaks credentials embedded in malformed source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openapi-leak-test-"));
  try {
    const secret = "SECRET_CREDENTIAL_DO_NOT_LOG_8c647ac";
    const source = join(dir, "unsafe.yaml");
    writeFileSync(
      source,
      "openapi: 3.0.0\nservers:\n  - url: https://api.example.org\n  malformed: [" + secret + "\n",
    );
    try {
      openApiServers(readFileSync(source, "utf8"));
      throw new Error("Expected parser failure");
    } catch (error) {
      expect(String(error)).toContain("Invalid OpenAPI specification");
      expect(String(error)).not.toContain(secret);
    }
    try {
      await inspectOpenApiSpec(source);
      throw new Error("Expected inspector failure");
    } catch (error) {
      expect(String(error)).toContain("Invalid OpenAPI specification");
      expect(String(error)).not.toContain(secret);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
