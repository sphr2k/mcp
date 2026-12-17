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
  const { config } = loadConfig("config/build.yaml");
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

// prepareBuild runs a networked `bun install`; match installDependencies' timeout.
test("a standalone build keeps its own entrypoint without the Access gate", () => {
  const path = mkdtempSync(join(tmpdir(), "standalone-build-"));
  try {
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "package.json"), '{"type":"module","private":true}');
    writeFileSync(join(path, "src/index.ts"), "export default {};\n");
    const { config } = loadConfig("config/build.yaml");
    const worker = config.workers.find(({ id }) => id === "gmail-filters")!;
    const build = prepareBuild(worker, { path, fingerprint: "fixture", cleanup() {} });
    expect(build.entrypoint).toBe("src/index.ts");
    expect(existsSync(join(path, "src/__mcp_gateway__"))).toBe(false);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}, 120_000);

test("a Python standalone Worker parses and Workers are size-checked", async () => {
  const python = schema.safeParse({
    version: 2,
    portal,
    servers: [],
    workers: [
      {
        ...standalone,
        runtime: "python",
        worker: { ...standalone.worker, entrypoint: "src/worker.py" },
      },
    ],
  });
  expect(python.success && python.data.workers[0]?.runtime).toBe("python");
  const { config } = loadConfig("config/build.yaml");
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

test("pure-Python packages are zipped; native and path-reading ones stay files", () => {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "zip-modules-"));
  try {
    const modules = join(root, "python_modules");
    const write = (path: string, text = "x = 1\n") => {
      mkdirSync(join(modules, path, ".."), { recursive: true });
      writeFileSync(join(modules, path), text);
    };
    write("pure/__init__.py");
    write("pure/README.md", "docs");
    write("pure-1.0.dist-info/METADATA", "Name: pure\n");
    write("native/__init__.py");
    write("native/_ext.cpython-314-wasm32-emscripten.so", "\0");
    write("pathy/__init__.py");
    write("pathy/data.json", "{}");
    const out = join(root, "modules.zip");
    const zipped = JSON.parse(
      execFileSync("python3", ["scripts/zip-python-modules.py", modules, out, "pathy"], {
        encoding: "utf8",
      }),
    );
    expect(zipped).toEqual(["pure", "pure-1.0.dist-info"]);
    const names = execFileSync(
      "python3",
      ["-c", "import sys, zipfile; print(sorted(zipfile.ZipFile(sys.argv[1]).namelist()))", out],
      { encoding: "utf8" },
    );
    expect(names).toContain("pure/__init__.py");
    expect(names).toContain("pure-1.0.dist-info/METADATA");
    expect(names).not.toContain("README.md");
    expect(names).not.toContain("native");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const offersPython = {
  id: "offers-python",
  name: "Offers Python",
  source: { type: "local", path: "../workers/offers-python" },
  runtime: "python",
  worker: {
    name: "mcp-offers-python",
    entrypoint: "src/index.py",
    compatibilityDate: "2026-11-08",
    compatibilityFlags: ["python_workers"],
  },
  auth: { type: "internal" },
};
const caller = {
  id: "offers",
  name: "Offers",
  deployment: "managed",
  source: { type: "local", path: "../workers/offers" },
  worker: {
    name: "mcp-offers",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-11-08",
    services: { UPSTREAM: { worker: "mcp-offers-python" } },
  },
  auth: {
    type: "access-service-token",
    clientIdEnv: "MCP_ACCESS_CLIENT_ID",
    clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
  },
};
const withAccess = {
  ...portal,
  workerAccessApplicationId: crypto.randomUUID(),
  workerAccessServiceTokenId: crypto.randomUUID(),
};
const internalConfig = (overrides: Record<string, unknown> = {}, worker: object = offersPython) =>
  schema.safeParse({
    version: 2,
    portal: withAccess,
    servers: [caller],
    workers: [worker],
    ...overrides,
  });

test("the repository declares Offers Python as an internal Python Worker", () => {
  const { config } = loadConfig("config/build.yaml");
  const worker = config.workers.find(({ id }) => id === "offers-python");
  expect(worker?.auth.type).toBe("internal");
  expect(worker?.runtime).toBe("python");
  expect(config.servers.some(({ id }) => id === "offers-python")).toBe(false);
});

test("an internal Worker bound by another Worker is accepted", () => {
  expect(internalConfig().success).toBe(true);
});

test("an internal Worker has no public route, Access or OAuth", () => {
  // Unbound: nothing reaches it, so it is not a valid internal Worker.
  const unbound = internalConfig({ servers: [] });
  expect(unbound.error?.issues.map(({ message }) => message)).toContain(
    "Internal Worker must be reached through another Worker's service binding",
  );
  // Access, OAuth and route settings cannot ride along with the internal type.
  for (const extra of [
    { clientIdEnv: "MCP_ACCESS_CLIENT_ID" },
    { applicationId: crypto.randomUUID() },
    { provider: "oauth" },
  ])
    expect(
      internalConfig({}, { ...offersPython, auth: { type: "internal", ...extra } }).success,
    ).toBe(false);
  expect(
    internalConfig({}, { ...offersPython, worker: { ...offersPython.worker, subdomain: true } })
      .success,
  ).toBe(false);
  expect(
    internalConfig({}, { ...offersPython, worker: { ...offersPython.worker, routes: ["x/*"] } })
      .success,
  ).toBe(false);
  // Access Service Auth is a Portal-upstream concern, not a standalone Worker's.
  expect(
    internalConfig({}, { ...offersPython, auth: (caller as { auth: object }).auth }).success,
  ).toBe(false);
  // An internal Worker is never a Portal server.
  expect(
    internalConfig({
      servers: [
        caller,
        {
          id: "public-offers",
          name: "Public",
          deployment: "external",
          url: "https://example.com/mcp",
          worker: { name: "mcp-offers-python" },
          auth: { type: "none" },
        },
      ],
    }).error?.issues.map(({ message }) => message),
  ).toContain("Internal Worker cannot be a Portal upstream");
  expect(
    schema.safeParse({
      version: 2,
      portal: withAccess,
      servers: [{ ...caller, id: "x", auth: { type: "internal" } }],
    }).success,
  ).toBe(false);
});

test("an internal JavaScript Worker builds without the Access gate or an OAuth server", () => {
  const path = mkdtempSync(join(tmpdir(), "internal-build-"));
  try {
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "package.json"), '{"type":"module","private":true}');
    writeFileSync(join(path, "src/index.ts"), "export default {};\n");
    const parsed = internalConfig(
      {},
      {
        ...offersPython,
        runtime: "js",
        worker: { ...offersPython.worker, entrypoint: "src/index.ts" },
      },
    );
    expect(parsed.success).toBe(true);
    const worker = parsed.data!.workers[0]!;
    const build = prepareBuild(worker, { path, fingerprint: "fixture", cleanup() {} });
    expect(build.entrypoint).toBe("src/index.ts");
    expect(existsSync(join(path, "src/__mcp_gateway__"))).toBe(false);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("gateway add inherits the shared compatibility date", async () => {
  const { sharedCompatibilityDate } = await import("../src/cli/add");
  const { config } = loadConfig("config/build.yaml");
  const dates = new Set([
    ...config.servers.flatMap((s) =>
      s.deployment === "managed" ? [s.worker.compatibilityDate] : [],
    ),
    ...config.workers.map((w) => w.worker.compatibilityDate),
  ]);
  expect(dates.size).toBe(1);
  expect(sharedCompatibilityDate(config)).toBe([...dates][0]);
  expect(sharedCompatibilityDate({ servers: [], workers: [] })).toBe(
    new Date().toISOString().slice(0, 10),
  );
});
