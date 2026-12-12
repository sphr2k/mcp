import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, schema } from "../src/cli/config";
import { prepareBuild } from "../src/cli/reconcile";

const portal = {
  id: "mcp",
  name: "MCP",
  hostname: "mcp.example.com",
  workersDevSubdomain: "example",
};
const standalone = {
  id: "gmail-filters",
  name: "Gmail Filters",
  source: { type: "local", path: "../workers/gmail-filters" },
  worker: {
    name: "mcp-gmail-filters",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-12",
    kv: { OAUTH_KV: { namespace: "fixture-oauth-kv" } },
    secrets: { GOOGLE_OAUTH_CLIENT_ID: { env: "GMAIL_FILTERS_GOOGLE_CLIENT_ID" } },
  },
  auth: { type: "oauth" },
};

test("the repository declares Gmail Filters as a standalone OAuth Worker", () => {
  const { config } = loadConfig("config/portal.yaml");
  const worker = config.workers.find(({ id }) => id === "gmail-filters");
  expect(worker?.auth.type).toBe("oauth");
  expect(worker?.worker.kv?.OAUTH_KV?.namespace).toBe("fixture-oauth-kv");
  expect(config.servers.some(({ id }) => id === "gmail-filters")).toBe(false);
});

test("standalone Workers share Worker naming and binding rules", () => {
  expect(schema.safeParse({ version: 2, portal, servers: [], workers: [standalone] }).success).toBe(
    true,
  );
  const duplicate = schema.safeParse({
    version: 2,
    portal,
    servers: [],
    workers: [standalone, { ...standalone, id: "other" }],
  });
  expect(duplicate.error?.issues.map(({ message }) => message)).toContain("Duplicate Worker name");
  const conflict = schema.safeParse({
    version: 2,
    portal,
    servers: [],
    workers: [
      {
        ...standalone,
        worker: { ...standalone.worker, secrets: { OAUTH_KV: { env: "OAUTH_KV" } } },
      },
    ],
  });
  expect(conflict.error?.issues.map(({ message }) => message)).toContain(
    "KV binding conflicts with an existing binding",
  );
  const unguarded = schema.safeParse({
    version: 2,
    portal,
    servers: [],
    workers: [{ ...standalone, auth: { type: "none" } }],
  });
  expect(unguarded.success).toBe(false);
});

test("a standalone build keeps its own entrypoint without the Access gate", () => {
  const path = mkdtempSync(join(tmpdir(), "standalone-build-"));
  try {
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "package.json"), '{"type":"module","private":true}');
    writeFileSync(join(path, "src/index.ts"), "export default {};\n");
    const { config } = loadConfig("config/portal.yaml");
    const worker = config.workers.find(({ id }) => id === "gmail-filters")!;
    const build = prepareBuild(worker, { path, fingerprint: "fixture", cleanup() {} });
    expect(build.entrypoint).toBe("src/index.ts");
    expect(existsSync(join(path, "src/__mcp_gateway__"))).toBe(false);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("a Python standalone Worker is declared and size-checked", async () => {
  const { config } = loadConfig("config/portal.yaml");
  const workspace = config.workers.find(({ id }) => id === "google-workspace-mcp");
  expect(workspace?.runtime).toBe("python");
  expect(config.workers.find(({ id }) => id === "gmail-filters")?.runtime).toBe("js");
  const { assertWorkerSize, WORKER_SIZE_LIMIT } = await import("../scripts/build-workers");
  const module = (bytes: number) => ({
    name: "m",
    content_type: "application/octet-stream",
    content_base64: Buffer.alloc(bytes).toString("base64"),
  });
  expect(() => assertWorkerSize("ok", [module(WORKER_SIZE_LIMIT)])).not.toThrow();
  expect(() => assertWorkerSize("big", [module(WORKER_SIZE_LIMIT), module(1)])).toThrow(
    "over the 64 MiB Worker limit",
  );
});
