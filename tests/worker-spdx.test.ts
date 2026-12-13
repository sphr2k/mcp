import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleWorkerOci } from "../scripts/assemble-worker-oci";
import { packageWorkerSpdx } from "../scripts/package-worker-spdx";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import { buildOriginFile } from "../scripts/worker-build-origin";

const withSyft = process.env.WORKER_SPDX_TEST === "1" ? test : test.skip;
const names = ["fresh-worker", "stable-worker"];
const dependency = "fixture-lock-dependency";
const sha256 = (bytes: Buffer) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function lockAt(checkout: string, revision: string, name: string) {
  return execFileSync("git", ["cat-file", "blob", `${revision}:workers/${name}/bun.lock`], {
    cwd: checkout,
  });
}

async function stage(checkout: string, root: string, revision: string) {
  const workers = Object.fromEntries(
    names.map((name) => {
      const body = `export default { fetch: () => new Response("${name}") };`;
      return [name, { body, buildKey: sha256(lockAt(checkout, revision, name)).slice(7) }];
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
  "issues current SPDX for a new build key even if the Worker bytes are unchanged",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-spdx-test-"));
    const checkout = join(dir, "source");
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
    const writeInputs = (name: string, version: string) => {
      const source = join(checkout, "workers", name);
      mkdirSync(source, { recursive: true });
      const dependencies = { [dependency]: version };
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({ name, version: "0.0.0", dependencies }),
      );
      writeFileSync(
        join(source, "bun.lock"),
        JSON.stringify({
          lockfileVersion: 1,
          workspaces: { "": { name, dependencies } },
          packages: { [dependency]: [`${dependency}@${version}`, "", {}] },
        }),
      );
    };
    try {
      mkdirSync(join(checkout, "config"), { recursive: true });
      for (const name of names) writeInputs(name, "1.0.0");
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
      writeInputs(names[0], "1.1.0");
      git("add", "workers/" + names[0]);
      commit("update a locked dependency without changing the bundled module");
      const current = git("rev-parse", "HEAD");
      const oldStage = join(dir, "old-stage");
      const oldLayout = join(dir, "old-layout");
      const freshStage = join(dir, "fresh-stage");
      const freshLayout = join(dir, "fresh-layout");
      await stage(checkout, oldStage, predecessor);
      await stage(checkout, freshStage, current);
      const old = await assembleWorkerOci(oldStage, oldLayout, names, predecessor);
      const fresh = await assembleWorkerOci(freshStage, freshLayout, names, current, {
        layout: oldLayout,
        receiptDigest: old.receiptDigest,
      });
      const previousWorker = old.receipt.workers[names[0]];
      const freshWorker = fresh.receipt.workers[names[0]];
      expect(freshWorker.manifest).toEqual(previousWorker.manifest);
      expect(freshWorker.layer).toEqual(previousWorker.layer);
      expect(freshWorker.buildKey).not.toBe(previousWorker.buildKey);
      expect(freshWorker.build.sourceRevision).toBe(current);
      expect(freshWorker.reused).toBe(false);
      expect(fresh.receipt.workers[names[1]]).toEqual({
        ...old.receipt.workers[names[1]],
        reused: true,
      });
      const assembly = { layout: freshLayout, receiptDigest: fresh.receiptDigest };
      const relativeLock = "workers/fresh-worker/bun.lock";
      const expectedLock = sha256(lockAt(checkout, current, names[0]));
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
        manifestDigest: freshWorker.manifest.digest,
        layerDigest: freshWorker.layer.digest,
        buildKey: freshWorker.buildKey,
        reportDigest: sha256(report),
        inputs: { [relativeLock]: expectedLock },
      });
      expect(report.toString()).not.toContain(dir);
      const payload = JSON.parse(report.toString());
      expect(payload.spdxVersion).toBe("SPDX-2.3");
      expect(payload.creationInfo.creators).toContain("Tool: syft-1.57.2");
      const lockedDependencies = payload.packages.filter(
        (pkg: { name: string }) => pkg.name === dependency,
      );
      expect(lockedDependencies).toHaveLength(1);
      expect(lockedDependencies[0]).toMatchObject({
        versionInfo: "1.1.0",
        sourceInfo: expect.stringContaining("input/bun.lock"),
      });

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
      await stage(checkout, invalidStage, invalid);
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
