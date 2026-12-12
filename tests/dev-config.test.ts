import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assertInternalWorkersPrivate,
  loadConfig,
  type BuildTarget,
  type StandaloneWorker,
} from "../src/cli/config";
import { devConfigSource, devWorkerConfig, writeDevConfig } from "../scripts/dev-config";
import { pythonWranglerConfig, workerArtifact } from "../scripts/build-workers";

const { config } = loadConfig("config/build.yaml");
const targets: BuildTarget[] = [
  ...config.servers.flatMap((s) => (s.deployment === "managed" ? [s] : [])),
  ...config.workers,
];
const server = (id: string) => targets.find((s) => s.id === id)!;

test("the generated dev config carries the date, flags and bindings of build.yaml", () => {
  const offers = server("offers");
  const generated = devWorkerConfig(offers, "./src/index.ts", "f".repeat(64));
  expect(generated.compatibilityDate).toBe(offers.worker.compatibilityDate);
  expect(generated.compatibilityFlags).toEqual(offers.worker.compatibilityFlags);
  expect(generated.env.UPSTREAM).toEqual({ type: "worker", worker: "fixture-offers-python" });
  expect(generated.env.MCP_DEPLOY_FINGERPRINT).toEqual({ type: "text", value: "f".repeat(64) });
  const bring = devWorkerConfig(server("bring"), "./workers/bring/src/index.ts");
  expect(bring.env).toEqual({ BRING_CREDENTIALS: { type: "secret" } });
  expect(devConfigSource(bring)).toContain('"name": "fixture-bring"');
});

test("writeDevConfig writes a root config with a root-relative entrypoint", () => {
  const root = resolve(".");
  const file = join(root, "cloudflare.config.ts");
  expect(existsSync(file)).toBe(false);
  try {
    expect(writeDevConfig(root, "bring")).toBe(file);
    const text = readFileSync(file, "utf8");
    expect(text).toContain('"entrypoint": "./workers/bring/src/index.ts"');
    expect(text).toContain('"compatibilityDate": "' + server("bring").worker.compatibilityDate);
  } finally {
    rmSync(file, { force: true });
  }
  expect(() => writeDevConfig(root, "offers-python")).toThrow("only local JavaScript Workers");
  expect(() => writeDevConfig(root, "nope")).toThrow("Unknown managed Worker id");
});

test("a Python Worker's Wrangler file is generated from the Portal config", () => {
  const worker = server("offers-python").worker;
  expect(JSON.parse(pythonWranglerConfig(worker))).toEqual({
    name: "fixture-offers-python",
    main: "src/index.py",
    compatibility_date: "2026-12-12",
    compatibility_flags: ["python_workers"],
  });
});

test("the internal Offers Worker keeps exactly its declared bindings", () => {
  const worker = server("offers-python") as StandaloneWorker;
  expect(worker.auth.type).toBe("internal");
  const artifact = workerArtifact(worker.worker, undefined, "index.py", []);
  expect(artifact.bindings).toEqual([]);
  expect(artifact.secret_names).toEqual({});
  expect(artifact.compatibility_flags).toEqual(["python_workers"]);
  // Other Workers still carry the deploy fingerprint.
  const bring = workerArtifact(server("bring").worker, "abc", "index.js", []);
  expect(bring.bindings.map(({ name }) => name)).toContain("MCP_DEPLOY_FINGERPRINT");
});

test("an internal Worker needs a private workers.dev and preview setting in OpenTofu", () => {
  const tofu = { "fixture-offers-python": { subdomain_enabled: false, previews_enabled: false } };
  expect(() => assertInternalWorkersPrivate(config, tofu)).not.toThrow();
  expect(() =>
    assertInternalWorkersPrivate(config, {
      ...tofu,
      "fixture-offers-python": { ...tofu["fixture-offers-python"], subdomain_enabled: true },
    }),
  ).toThrow("is internal");
  expect(() =>
    assertInternalWorkersPrivate(config, { ...tofu, "fixture-offers-python": {} }),
  ).toThrow("is internal");
  expect(() => assertInternalWorkersPrivate(config, {})).toThrow("is internal");
});
