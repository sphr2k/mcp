import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRelease, releaseWorker, storeRelease } from "../scripts/release-worker";

const release = {
  main_module: "index.js",
  modules: [
    { name: "index.js", content_type: "application/javascript+module", content_base64: "e30=" },
  ],
  compatibility_date: "2026-12-12",
  compatibility_flags: ["nodejs_compat"],
  exports: {},
};

test("releases are content-addressed and verified on load", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-releases-"));
  try {
    const digest = storeRelease(dir, release);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(storeRelease(dir, { ...release })).toBe(digest);
    expect(loadRelease(dir, digest).modules).toEqual(release.modules);
    expect(storeRelease(dir, { ...release, compatibility_date: "2026-12-13" })).not.toBe(digest);
    writeFileSync(join(dir, digest + ".json"), JSON.stringify({ ...release, main_module: "x.js" }));
    expect(() => loadRelease(dir, digest)).toThrow("does not match");
    expect(() => loadRelease(dir, "0".repeat(64))).toThrow("not in the local store");
    expect(() => loadRelease(dir, "../escape")).toThrow("Invalid release digest");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a release uploads one version with clean bindings, then deploys it fully", async () => {
  const calls: unknown[] = [];
  const id = await releaseWorker(
    {
      async createVersion(workerId, params) {
        calls.push(["version", workerId, params]);
        return { id: "version-1" };
      },
      async uploadVersion() {
        throw new Error("small releases use the JSON API");
      },
      async deploy(scriptName, versionId) {
        calls.push(["deploy", scriptName, versionId]);
      },
    },
    {
      workerName: "mcp-example",
      workerId: "worker-id",
      digest: "a".repeat(64),
      release: { ...release, exports: { Index: { type: "durable-object", storage: "sqlite" } } },
      bindings: [
        { name: "TOKEN", type: "secret_text", text: "value", bucket_name: null, version_id: null },
        { name: "OLD", type: "inherit", text: null, version_id: "latest" },
      ],
    },
  );
  expect(id).toBe("version-1");
  expect(calls).toEqual([
    [
      "version",
      "worker-id",
      {
        main_module: "index.js",
        modules: release.modules,
        compatibility_date: "2026-12-12",
        compatibility_flags: ["nodejs_compat"],
        exports: { Index: { type: "durable-object", storage: "sqlite" } },
        bindings: [
          { name: "TOKEN", type: "secret_text", text: "value" },
          { name: "OLD", type: "inherit", version_id: "latest" },
        ],
        annotations: { "workers/message": "mcp-gateway release aaaaaaaaaaaa" },
      },
    ],
    ["deploy", "mcp-example", "version-1"],
  ]);
});

test("API errors are described without binding values", async () => {
  const { default: Cloudflare } = await import("cloudflare");
  const { describeApiError } = await import("../scripts/release-worker");
  const error = Cloudflare.APIError.generate(
    400,
    { errors: [{ code: 10021, message: "binding TOKEN value s3cr3t-value is invalid" }] },
    undefined,
    new Headers(),
  );
  const text = describeApiError(error, [
    { name: "TOKEN", type: "secret_text", text: "s3cr3t-value" },
  ]);
  expect(text).toContain("10021");
  expect(text).not.toContain("s3cr3t-value");
  expect(describeApiError(new Error("x"), [])).toBe("");
});

test("a release above the JSON limit uploads multipart with raw modules", async () => {
  const { JSON_UPLOAD_LIMIT } = await import("../scripts/release-worker");
  const calls: unknown[] = [];
  const big = Buffer.alloc(JSON_UPLOAD_LIMIT + 1).toString("base64");
  const version = await releaseWorker(
    {
      async createVersion() {
        throw new Error("large releases must not use the JSON API");
      },
      async uploadVersion(scriptName, metadata, modules) {
        calls.push(["upload", scriptName, metadata.main_module, modules.length]);
        expect(metadata).not.toHaveProperty("modules");
        return { id: "version-big" };
      },
      async deploy(scriptName, versionId) {
        calls.push(["deploy", scriptName, versionId]);
      },
    },
    {
      workerName: "mcp-big",
      workerId: "id-big",
      digest: "b".repeat(64),
      release: {
        main_module: "worker.py",
        modules: [{ name: "worker.py", content_type: "text/x-python", content_base64: big }],
        compatibility_date: "2026-12-11",
        compatibility_flags: ["python_workers"],
      },
      bindings: [],
    },
  );
  expect(version).toBe("version-big");
  expect(calls).toEqual([
    ["upload", "mcp-big", "worker.py", 1],
    ["deploy", "mcp-big", "version-big"],
  ]);
});
