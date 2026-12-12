import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assembleWorkerOci } from "../scripts/assemble-worker-oci";
import { packageWorkerSpdx } from "../scripts/package-worker-spdx";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import { buildOriginFile } from "../scripts/worker-build-origin";

const withSyft = process.env.WORKER_SPDX_TEST === "1" ? test : test.skip;
const names = ["fresh-worker", "stable-worker"];
const sha256 = (bytes: Buffer) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

async function stage(root: string, revision: string, freshContent: string) {
  const workers = Object.fromEntries(
    names.map((name) => {
      const body = `export default { fetch: () => new Response("${name === names[0] ? freshContent : "same"}") };`;
      return [
        name,
        { body, buildKey: createHash("sha256").update(name).update(body).digest("hex") },
      ];
    }),
  );
  for (const [name, { body }] of Object.entries(workers)) {
    await writePrebuiltWorker(join(root, name), name, {
      main_module: "worker.js",
      modules: [
        {
          name: "worker.js",
          content_type: "application/javascript+module",
          content_base64: Buffer.from(body).toString("base64"),
        },
      ],
      compatibility_date: "2026-12-12",
      compatibility_flags: [],
      bindings: [],
      secret_names: {},
    });
  }
  writeFileSync(
    join(root, buildOriginFile),
    JSON.stringify({
      sourceRevision: revision,
      cacheScope: "fixture",
      workers: Object.fromEntries(
        Object.entries(workers).map(([name, { buildKey }]) => [
          name,
          { buildKey, build: { sourceRevision: revision } },
        ]),
      ),
    }),
  );
}

withSyft(
  "scans pinned lock and bundle bytes for fresh Workers only",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-spdx-test-"));
    const checkout = join(dir, "source");
    const owner = resolve(import.meta.dir, "..");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: checkout,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    const commit = (message: string) =>
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--allow-empty",
        "-qm",
        message,
      );
    try {
      mkdirSync(join(checkout, "config"), { recursive: true });
      for (const name of names) {
        const source = join(checkout, "workers", name);
        mkdirSync(source, { recursive: true });
        for (const file of ["package.json", "bun.lock"])
          copyFileSync(join(owner, "workers/welo", file), join(source, file));
      }
      writeFileSync(
        join(checkout, "config/build.yaml"),
        JSON.stringify({
          version: 2,
          portal: {
            id: "mcp",
            name: "fixture",
            hostname: "mcp.example.com",
            workersDevSubdomain: "example",
          },
          servers: [],
          workers: names.map((id) => ({
            id,
            name: id,
            source: { type: "local", path: `../workers/${id}` },
            worker: { name: id, entrypoint: "worker.js", compatibilityDate: "2026-12-12" },
            auth: { type: "oauth" },
          })),
        }),
      );
      git("init", "-q");
      git("add", ".");
      commit("fixture predecessor");
      const predecessor = git("rev-parse", "HEAD");
      commit("fixture current");
      const current = git("rev-parse", "HEAD");
      const oldStage = join(dir, "old-stage");
      const oldLayout = join(dir, "old-layout");
      const freshStage = join(dir, "fresh-stage");
      const freshLayout = join(dir, "fresh-layout");
      await stage(oldStage, predecessor, "previous");
      await stage(freshStage, current, "fresh");
      const old = await assembleWorkerOci(oldStage, oldLayout, names, predecessor);
      const fresh = await assembleWorkerOci(freshStage, freshLayout, names, current, {
        layout: oldLayout,
        receiptDigest: old.receiptDigest,
      });
      const assembly = { layout: freshLayout, receiptDigest: fresh.receiptDigest };
      const relativeLock = "workers/fresh-worker/bun.lock";
      const expectedLock = sha256(
        execFileSync("git", ["cat-file", "blob", `${current}:${relativeLock}`], { cwd: checkout }),
      );
      // The dirty worktree copy must not be cataloged.
      writeFileSync(join(checkout, relativeLock), "https://fixture:dummy@example.com");

      const output = join(dir, "spdx");
      const result = packageWorkerSpdx(checkout, assembly, output);
      expect(result.reused).toEqual([names[1]]);
      expect(readdirSync(output).sort()).toEqual([names[0] + ".spdx.json", "spdx-index.json"]);
      const report = readFileSync(join(output, names[0] + ".spdx.json"));
      const index = JSON.parse(readFileSync(join(output, "spdx-index.json"), "utf8"));
      expect(index.sourceRevision).toBe(current);
      expect(index.generated[names[0]]).toMatchObject({
        manifestDigest: fresh.receipt.workers[names[0]].manifest.digest,
        layerDigest: fresh.receipt.workers[names[0]].layer.digest,
        reportDigest: sha256(report),
        inputs: { [relativeLock]: expectedLock },
      });
      expect(report.toString()).not.toContain(dir);
      const payload = JSON.parse(report.toString());
      expect(payload.spdxVersion).toBe("SPDX-2.3");
      expect(payload.creationInfo.creators).toContain("Tool: syft-1.57.2");
      expect(
        payload.packages.some((pkg: { sourceInfo?: string }) =>
          pkg.sourceInfo?.includes("input/bun.lock"),
        ),
      ).toBe(true);

      const denied = join(dir, "denied");
      const digest = fresh.receipt.workers[names[0]].layer.digest.slice(7);
      const layer = join(freshLayout, "blobs/sha256", digest);
      rmSync(layer);
      writeFileSync(layer, "corrupt");
      expect(() => packageWorkerSpdx(checkout, assembly, denied)).toThrow(
        "OCI blob does not match its descriptor",
      );
      expect(existsSync(denied)).toBe(false);
      git("add", relativeLock);
      commit("fixture credential in versioned input");
      const invalid = git("rev-parse", "HEAD");
      const invalidStage = join(dir, "invalid-stage");
      const invalidLayout = join(dir, "invalid-layout");
      await stage(invalidStage, invalid, "invalid");
      const malformed = await assembleWorkerOci(invalidStage, invalidLayout, names, invalid);
      expect(() =>
        packageWorkerSpdx(
          checkout,
          {
            layout: invalidLayout,
            receiptDigest: malformed.receiptDigest,
          },
          denied,
        ),
      ).toThrow("Worker input contains a credential reference");
      expect(existsSync(denied)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);
