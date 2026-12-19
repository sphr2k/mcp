import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkerConfigPath, readBuildOutput } from "@cloudflare/build-output-utils";
import { type Artifact, workerArtifact } from "../scripts/build-workers";
import { validatePrebuiltWorker, writePrebuiltWorker } from "../scripts/package-worker-set";

test("workerArtifact carries container exports and definitions", async () => {
  const artifact = workerArtifact(
    {
      name: "fixture-yt-dlp",
      entrypoint: "src/worker.ts",
      compatibilityDate: "2026-12-12",
      compatibilityFlags: ["nodejs_compat"],
      path: "/mcp",
      containers: {
        YTDLP_CONTAINER: {
          name: "fixture-yt-dlp-container",
          className: "YtDlpContainer",
          dockerfile: "Dockerfile",
          instanceType: "lite",
        },
      },
      secrets: {},
    },
    undefined,
    "worker.js",
    [
      {
        name: "worker.js",
        content_type: "application/javascript+module",
        content_base64: btoa("export class YtDlpContainer {}; export default {};"),
      },
    ],
  );
  const root = mkdtempSync(join(tmpdir(), "container-prebuilt-"));
  try {
    await writePrebuiltWorker(root, "yt-dlp", artifact);
    await validatePrebuiltWorker(
      join(import.meta.dir, "../node_modules/.bin/cf"),
      root,
      "yt-dlp",
      root,
      artifact.containers,
    );
    expect((await readBuildOutput(root)).containers).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  expect(artifact.exports).toEqual({
    YtDlpContainer: {
      type: "durable-object",
      storage: "sqlite",
      container: "fixture-yt-dlp-container",
    },
  });
  expect(artifact.containers).toEqual([
    {
      binding: "YTDLP_CONTAINER",
      class_name: "YtDlpContainer",
      name: "fixture-yt-dlp-container",
      instance_type: "lite",
    },
  ]);
});

test("prebuilt output keeps typed modules and exports while omitting deployment fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "prebuilt-worker-"));
  const fixture = (name: string, type: string, data: string) => ({
    name,
    content_type: type,
    content_base64: Buffer.from(data).toString("base64"),
  });
  const artifact: Artifact = {
    main_module: "worker.py",
    modules: [
      fixture("worker.py", "text/x-python", "x = 1"),
      fixture("python_modules/workers/runtime.js", "application/javascript+module", "export {};"),
      fixture("python_modules/example.bin", "application/octet-stream", "\0\x01"),
      fixture("assets/solver.wasm", "application/wasm", "\0asm"),
    ],
    compatibility_date: "2026-12-12",
    compatibility_flags: ["python_workers"],
    bindings: [{ name: "PRODUCTION_VAR", type: "plain_text", text: "private-fixture-value" }],
    secret_names: { PRODUCTION_SECRET: "PRIVATE_SECRET_REFERENCE" },
    exports: { State: { type: "durable-object", storage: "sqlite" } },
    containers: [
      {
        binding: "YTDLP_CONTAINER",
        class_name: "YtDlpContainer",
        name: "fixture-yt-dlp-container",
        instance_type: "lite",
      },
    ],
  };
  try {
    await writePrebuiltWorker(root, "fixture", artifact);
    const worker = (await readBuildOutput(root)).workers.default;
    expect(worker.config.manifest).toMatchObject({
      mainModule: "worker.py",
      modules: {
        "worker.py": { type: "python" },
        "python_modules/workers/runtime.js": { type: "esm" },
        "python_modules/example.bin": { type: "data" },
        "assets/solver.wasm": { type: "wasm" },
      },
    });
    expect(worker.config.exports).toEqual(artifact.exports);
    expect(JSON.parse(readFileSync(join(root, "container.json"), "utf8"))).toEqual(
      artifact.containers,
    );
    expect(worker.config.workersDev).toBe(false);
    expect(worker.config.env).toBeUndefined();
    expect(readFileSync(getWorkerConfigPath(root), "utf8")).not.toMatch(
      /PRODUCTION_|private-fixture-value|PRIVATE_SECRET_REFERENCE/,
    );
    expect(readFileSync(join(worker.bundleDir!, "worker.py"), "utf8")).toBe("x = 1");
    const missingMain = { ...artifact, main_module: "missing.py" };
    await expect(writePrebuiltWorker(root, "fixture", missingMain)).rejects.toThrow(
      "missing main module",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
