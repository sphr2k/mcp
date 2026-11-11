import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { copyGeneratedWorker } from "../src/cli/add";
import { generateOpenApiWorker } from "../src/cli/openapi";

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
        servers: [{ url: "https://example.com" }],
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
    result = generateOpenApiWorker("example", spec);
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
