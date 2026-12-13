import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleWorkerOci } from "../scripts/assemble-worker-oci";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import { buildOriginFile, type WorkerBuildOrigin } from "../scripts/worker-build-origin";

const original = {
  sourceRevision: "a".repeat(40),
  signer: {
    workflow: "fixture/gateway/.github/workflows/build.yml",
    revision: "b".repeat(40),
    runId: "7",
    runAttempt: "2",
  },
};
const next = { sourceRevision: "c".repeat(40) };
const workers = ["fixture-js", "fixture-python"];

async function stage(root: string, origin: WorkerBuildOrigin, python: string) {
  for (const [filename, type, content, id] of [
    ["worker.js", "application/javascript+module", "export default {};", workers[0]],
    ["worker.py", "text/x-python", python, workers[1]],
  ]) {
    await writePrebuiltWorker(join(root, id), id, {
      main_module: filename,
      modules: [
        {
          name: filename,
          content_type: type,
          content_base64: Buffer.from(content).toString("base64"),
        },
      ],
      compatibility_date: "2026-12-12",
      compatibility_flags: filename.endsWith(".py") ? ["python_workers"] : [],
      bindings: [],
      secret_names: {},
    });
  }
  writeFileSync(join(root, buildOriginFile), JSON.stringify(origin));
}

test("local OCI assembly is deterministic and verified reuse keeps the original build invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-oci-test-"));
  try {
    const staged = join(root, "first");
    const layout = join(root, "layout");
    const repeated = join(root, "repeated");
    await stage(staged, original, "x = 0");
    const first = await assembleWorkerOci(staged, layout, workers, original.sourceRevision);
    const second = await assembleWorkerOci(
      staged,
      repeated,
      [...workers].reverse(),
      original.sourceRevision,
    );
    expect(second).toEqual(first);
    expect(readFileSync(join(layout, "index.json"))).toEqual(
      readFileSync(join(repeated, "index.json")),
    );

    const fresh = join(root, "fresh");
    const mixed = join(root, "mixed");
    await stage(fresh, next, "x = 1");
    const previous = { layout, receiptDigest: first.receiptDigest };
    const later = await assembleWorkerOci(fresh, mixed, workers, next.sourceRevision, previous);
    expect(later.receipt.sourceRevision).toBe(next.sourceRevision);
    const originalJs = first.receipt.workers[workers[0]];
    expect(later.receipt.workers[workers[0]]).toEqual({ ...originalJs, reused: true });
    expect(later.receipt.workers[workers[1]]).toMatchObject({ build: next, reused: false });
    expect(later.receipt.workers[workers[1]].manifest.digest).not.toBe(
      first.receipt.workers[workers[1]].manifest.digest,
    );
    const jsManifest = execFileSync(
      "oras",
      ["manifest", "fetch", "--oci-layout", `${mixed}:${workers[0]}`],
      { encoding: "utf8" },
    );
    expect(JSON.parse(jsManifest)).toMatchObject({
      artifactType: "application/vnd.mcp-gateway.worker-build-output.v1",
      layers: [{ mediaType: "application/vnd.mcp-gateway.worker-build-output.layer.v1.tar+gzip" }],
    });
    const layer = (location: string) =>
      join(location, "blobs/sha256", originalJs.layer.digest.slice(7));
    const paths = execFileSync("tar", ["-tzf", layer(mixed)], { encoding: "utf8" })
      .trim()
      .split("\n");
    expect(paths).toEqual([
      ".cloudflare/output/v0/config.json",
      ".cloudflare/output/v0/workers/default/bundle/worker.js",
      ".cloudflare/output/v0/workers/default/worker.config.json",
    ]);

    const rejected = join(root, "rejected");
    await expect(
      assembleWorkerOci(fresh, rejected, workers, next.sourceRevision, {
        ...previous,
        receiptDigest: "sha256:" + "0".repeat(64),
      }),
    ).rejects.toThrow("receipt digest does not match");
    await expect(
      assembleWorkerOci(fresh, rejected, workers, original.sourceRevision),
    ).rejects.toThrow("source differs from checkout");
    rmSync(layer(layout));
    writeFileSync(layer(layout), "tampered");
    await expect(
      assembleWorkerOci(fresh, rejected, workers, next.sourceRevision, previous),
    ).rejects.toThrow("OCI blob does not match its descriptor");
    expect(existsSync(rejected)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects incomplete or deployment-bearing staged inputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-oci-test-"));
  const staged = join(root, "staged");
  const destination = join(root, "layout");
  try {
    await stage(staged, next, "x = 1");
    await expect(
      assembleWorkerOci(staged, destination, [workers[0]], next.sourceRevision),
    ).rejects.toThrow("Incomplete or unexpected staged Worker set");
    const config = join(
      staged,
      workers[0],
      ".cloudflare/output/v0/workers/default/worker.config.json",
    );
    writeFileSync(
      config,
      JSON.stringify({
        ...JSON.parse(readFileSync(config, "utf8")),
        env: { STAGE_ONLY: { type: "text", value: "private-fixture" } },
      }),
    );
    await expect(
      assembleWorkerOci(staged, destination, workers, next.sourceRevision),
    ).rejects.toThrow("invalid portable Worker Build Output");
    expect(existsSync(destination)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
