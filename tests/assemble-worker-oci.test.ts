import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/cli/config";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";
import { assembleWorkerOci, readPrevious } from "../scripts/assemble-worker-oci";
import { type Artifact, artifactCache } from "../scripts/build-workers";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import {
  buildOriginFile,
  type WorkerBuildOrigin,
  workerCacheScope,
} from "../scripts/worker-build-origin";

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
  writeFileSync(
    join(root, buildOriginFile),
    JSON.stringify({
      sourceRevision: origin.sourceRevision,
      cacheScope: "fixture",
      workers: {
        [workers[0]]: { buildKey: "1".repeat(64), build: origin },
        [workers[1]]: {
          buildKey: createHash("sha256").update(python).digest("hex"),
          build: origin,
        },
      },
    }),
  );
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

test("previous receipt without portable build keys cannot enter the cache", () => {
  const root = mkdtempSync(join(tmpdir(), "worker-oci-test-"));
  try {
    const old = JSON.stringify({
      schemaVersion: 1,
      sourceRevision: next.sourceRevision,
      workers: {},
    });
    writeFileSync(join(root, "assembly.json"), old);
    const receiptDigest = "sha256:" + createHash("sha256").update(old).digest("hex");
    expect(() => readPrevious({ layout: root, receiptDigest })).toThrow(
      "Previous receipt lacks verified portable build keys",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the portable store restores a verified Worker before its compiler can run", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-cache-test-"));
  const fixture = join(root, "fixture");
  const repo = resolve(import.meta.dir, "..");
  const logical = "fixture-worker";
  const priorStage = join(root, "prior-stage");
  const warmStage = join(root, "warm-stage");
  const priorLayout = join(root, "prior-layout");
  const warmLayout = join(root, "warm-layout");
  const source = "export default { fetch: () => new Response('fixture') };";
  const artifact: Artifact = {
    main_module: "worker.js",
    modules: [
      {
        name: "worker.js",
        content_type: "application/javascript+module",
        content_base64: Buffer.from(source).toString("base64"),
      },
    ],
    compatibility_date: "2026-12-12",
    compatibility_flags: [],
    bindings: [],
    secret_names: {},
  };
  const write = (file: string, text: string) => {
    const path = join(fixture, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: fixture, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    mkdirSync(fixture);
    for (const entry of ["scripts", "src", "package.json", "bun.lock"])
      cpSync(join(repo, entry), join(fixture, entry), { recursive: true });
    write(".gitignore", "node_modules\n");
    symlinkSync(join(repo, "node_modules"), join(fixture, "node_modules"));
    write("worker/src/index.ts", source);
    write("tofu/cloudflare.json", '{"workers":{}}');
    write(
      "config/build.yaml",
      JSON.stringify({
        version: 2,
        portal: {
          id: "mcp",
          name: "fixture",
          hostname: "mcp.example.com",
          workersDevSubdomain: "example",
        },
        servers: [],
        workers: [
          {
            id: logical,
            name: "Fixture Worker",
            source: { type: "local", path: "../worker" },
            worker: {
              name: logical,
              entrypoint: "src/index.ts",
              compatibilityDate: "2026-12-12",
              compatibilityFlags: [],
            },
            auth: { type: "oauth" },
          },
        ],
      }),
    );
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "test fixture",
    );
    const currentRevision = git("rev-parse", "HEAD");
    const { config, baseDir } = loadConfig(join(fixture, "config/build.yaml"));
    const worker = config.workers[0];
    const prepared = prepareSource(worker, baseDir);
    let buildKey: string | undefined;
    try {
      artifactCache(fixture, {
        portable: true,
        onBuilt: (key) => {
          buildKey = key;
        },
      }).set(workerFingerprint(prepared.fingerprint, worker), artifact);
    } finally {
      prepared.cleanup();
    }
    await writePrebuiltWorker(join(priorStage, logical), logical, artifact);
    writeFileSync(
      join(priorStage, buildOriginFile),
      JSON.stringify({
        sourceRevision: original.sourceRevision,
        cacheScope: workerCacheScope(),
        workers: { [logical]: { buildKey, build: original } },
      }),
    );
    const prior = await assembleWorkerOci(
      priorStage,
      priorLayout,
      [logical],
      original.sourceRevision,
    );

    // This source has no Worker package.json. The normal compiler path fails
    // before bundling, so only a real build-store hit can stage it.
    const stageWithCache = (destination: string) => {
      const pack = `import { packageWorkerSet } from ${JSON.stringify(join(repo, "scripts/package-worker-set.ts"))};
await packageWorkerSet(${JSON.stringify(fixture)}, ${JSON.stringify(destination)}, ${JSON.stringify(
        {
          layout: priorLayout,
          receiptDigest: prior.receiptDigest,
        },
      )});`;
      return execFileSync(process.execPath, ["--no-env-file", "-e", pack], {
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
        encoding: "utf8",
        stdio: "pipe",
      });
    };
    const log = stageWithCache(warmStage);
    expect(log).toContain("(verified local prebuilt)");
    expect(git("status", "--porcelain")).toBe("");
    const result = await assembleWorkerOci(warmStage, warmLayout, [logical], currentRevision);
    expect(result.receipt.workers[logical]).toEqual({
      ...prior.receipt.workers[logical],
      reused: true,
    });

    write("worker/src/index.ts", source + "\n// new input");
    git("add", "worker/src/index.ts");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "change Worker source",
    );
    const miss = join(root, "miss");
    expect(() => stageWithCache(miss)).toThrow(`Unable to build ${logical}`);
    expect(existsSync(miss)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
