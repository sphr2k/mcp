import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  artifactType,
  assembleWorkerOci,
  configuredWorkerNames,
  readPrevious,
} from "../scripts/assemble-worker-oci";
import { restorePreviousWorkerPackages } from "../scripts/previous-worker-packages";
import { workerCacheComment } from "../scripts/worker-build-cache-evidence";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import {
  buildOriginFile,
  type WorkerBuildOrigin,
  workerBuildOrigin,
  workerCacheScope,
} from "../scripts/worker-build-origin";

// The validator needs a clean sphr2k/ci checkout at the same pin CI uses
// (.github/workflows/ci.yml). Outside CI, clone that pin into a temp dir.
// Keep the SHA in sync with ci.yml.
const sharedCiPin = "3e5f3fcc87e2c87bf1fa37f753b3d5c3006bbb66";
const ownedCheckout = process.env.WORKER_RELEASE_CI_CHECKOUT
  ? undefined
  : mkdtempSync(join(tmpdir(), "worker-release-ci-"));
if (ownedCheckout) {
  execFileSync("git", ["clone", "--quiet", "https://github.com/sphr2k/ci", ownedCheckout]);
  execFileSync("git", ["-C", ownedCheckout, "checkout", "--quiet", sharedCiPin]);
}
const ciCheckout = process.env.WORKER_RELEASE_CI_CHECKOUT ?? ownedCheckout;
afterAll(() => {
  if (ownedCheckout) rmSync(ownedCheckout, { recursive: true, force: true });
});
const withValidator = ciCheckout ? test : test.skip;
const builder = {
  workflow: "sphr2k/mcp/.github/workflows/build-workers.yml",
  revision: "a".repeat(40),
  runId: "7",
  runAttempt: "2",
};

async function stage(
  root: string,
  names: string[],
  origin: WorkerBuildOrigin,
  reuseName: string,
  suffix: string,
) {
  const workers = Object.fromEntries(
    names.map((name) => {
      const text = `export default { fetch: () => new Response("${name === reuseName ? "unchanged" : suffix}") };`;
      return [
        name,
        { text, buildKey: createHash("sha256").update(name).update(text).digest("hex") },
      ];
    }),
  );
  for (const [name, { text }] of Object.entries(workers)) {
    await writePrebuiltWorker(join(root, name), name, {
      main_module: "worker.js",
      modules: [
        {
          name: "worker.js",
          content_type: "application/javascript+module",
          content_base64: Buffer.from(text).toString("base64"),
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
      sourceRevision: origin.sourceRevision,
      cacheScope: "fixture",
      workers: Object.fromEntries(
        Object.entries(workers).map(([name, { buildKey }]) => [name, { buildKey, build: origin }]),
      ),
    }),
  );
}

withValidator(
  "projects all Workers with original reuse provenance through the actual CI validator",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-record-test-"));
    const root = join(dir, "gateway");
    const repo = resolve(import.meta.dir, "..");
    const policyFile = join(dir, "policy.json");
    const qualificationFile = join(dir, "qualification.json");
    const currentLayout = join(dir, "current-layout");
    const recordPath = join(dir, "record.json");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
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
        "-qm",
        message,
      );
    try {
      mkdirSync(join(root, "config"), { recursive: true });
      copyFileSync(join(repo, "config/build.yaml"), join(root, "config/build.yaml"));
      git("init", "-q");
      git("add", "config/build.yaml");
      commit("fixture predecessor");
      const old = { sourceRevision: git("rev-parse", "HEAD"), signer: builder };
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
        "fixture current",
      );
      const current = {
        sourceRevision: git("rev-parse", "HEAD"),
        signer: { ...builder, runId: "8" },
      };
      const buildEnv = {
        GITHUB_ACTIONS: "true",
        GITHUB_SHA: current.sourceRevision,
        GITHUB_WORKFLOW_REF: `${builder.workflow}@refs/heads/main`,
        GITHUB_WORKFLOW_SHA: current.sourceRevision,
        GITHUB_RUN_ID: current.signer.runId,
        GITHUB_RUN_ATTEMPT: current.signer.runAttempt,
      };
      expect(workerBuildOrigin(root, buildEnv)).toEqual({ sourceRevision: current.sourceRevision });
      expect(
        workerBuildOrigin(root, {
          ...buildEnv,
          WORKER_BUILD_JOB_WORKFLOW_REF: buildEnv.GITHUB_WORKFLOW_REF,
          WORKER_BUILD_JOB_WORKFLOW_SHA: current.sourceRevision,
        }),
      ).toEqual({ sourceRevision: current.sourceRevision });
      expect(
        workerBuildOrigin(root, {
          ...buildEnv,
          WORKER_BUILD_JOB_WORKFLOW_REF: `${builder.workflow}@${builder.revision}`,
          WORKER_BUILD_JOB_WORKFLOW_SHA: builder.revision,
        }),
      ).toEqual(current);
      expect(
        workerBuildOrigin(root, {
          ...buildEnv,
          WORKER_BUILD_JOB_WORKFLOW_REF: `${builder.workflow}@${builder.revision}`,
          WORKER_BUILD_JOB_WORKFLOW_SHA: current.sourceRevision,
        }),
      ).toEqual({ sourceRevision: current.sourceRevision });
      const qualification = {
        workflow: "sphr2k/ci/.github/workflows/qualify-continuous.yml",
        revision: git("-C", ciCheckout!, "rev-parse", "HEAD"),
        runId: "9",
        runAttempt: "1",
      };
      const names = configuredWorkerNames(root).sort();
      expect(names).toContain("imtakt-plus");
      expect(names).toContain("youtube");
      expect(names).toContain("youtube-media");
      expect(names).toHaveLength(11);
      const reused = names[0];
      const fresh = names[1];
      const oldStage = join(dir, "old-stage");
      const currentStage = join(dir, "current-stage");
      const oldLayout = join(dir, "old-layout");
      await stage(oldStage, names, old, reused, "old");
      await stage(currentStage, names, current, reused, "current");
      const predecessor = await assembleWorkerOci(oldStage, oldLayout, names, old.sourceRevision);
      const result = await assembleWorkerOci(
        currentStage,
        currentLayout,
        names,
        current.sourceRevision,
        {
          layout: oldLayout,
          receiptDigest: predecessor.receiptDigest,
        },
      );

      // Fixture metadata only. The real validator checks the record and policy;
      // this test creates or accepts no signed evidence.
      const policy = {
        qualifiers: { [qualification.workflow]: [qualification.revision] },
        components: Object.fromEntries(
          names.map((name) => [
            name,
            {
              kind: "oci",
              repository: "ghcr.io/sphr2k/mcp/worker-build-output",
              artifactType,
              builders: { [builder.workflow]: [builder.revision] },
              buildTests: ["worker-prebuilt-dry-run"],
              qualificationTests: ["oci-inventory"],
              reuseTests: ["oci-previous-release"],
            },
          ]),
        ),
      };
      writeFileSync(policyFile, JSON.stringify(policy));
      writeFileSync(qualificationFile, JSON.stringify(qualification));
      const invoke = (
        output: string,
        receiptDigest = result.receiptDigest,
        env: Record<string, string> = {},
      ) =>
        execFileSync(
          process.execPath,
          [
            "--no-env-file",
            "-e",
            `import { prepareWorkerReleaseRecord } from ${JSON.stringify(join(repo, "scripts/prepare-worker-release-record.ts"))};
prepareWorkerReleaseRecord(...${JSON.stringify([
              root,
              { layout: currentLayout, receiptDigest },
              policyFile,
              qualificationFile,
              ciCheckout,
              output,
            ])});`,
          ],
          {
            env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, ...env },
            stdio: "pipe",
          },
        );
      invoke(recordPath);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      expect(record.sourceRevision).toBe(current.sourceRevision);
      expect(record.qualification).toEqual(qualification);
      expect(Object.keys(record.artifacts)).toEqual(names);
      expect(record.artifacts[reused].digest).toBe(
        predecessor.receipt.workers[reused].manifest.digest,
      );
      expect(record.artifacts[reused].build).toEqual({
        sourceRevision: old.sourceRevision,
        transport: "ghcr-v1",
        signer: old.signer,
      });
      expect(record.artifacts[fresh].build).toEqual({
        sourceRevision: current.sourceRevision,
        transport: "ghcr-v1",
        signer: current.signer,
      });

      const denied = join(dir, "denied.json");
      const replaceReceipt = (value: typeof result.receipt) => {
        const content = JSON.stringify(value);
        writeFileSync(join(currentLayout, "assembly.json"), content);
        return "sha256:" + createHash("sha256").update(content).digest("hex");
      };
      expect(() =>
        invoke(denied, result.receiptDigest, {
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "sphr2k/mcp",
          GITHUB_REF: "refs/heads/main",
          GITHUB_REF_PROTECTED: "false",
          GITHUB_SHA: current.sourceRevision,
          GITHUB_RUN_ID: qualification.runId,
          GITHUB_RUN_ATTEMPT: qualification.runAttempt,
        }),
      ).toThrow("does not match the current protected-main run");
      const unsigned = structuredClone(result.receipt);
      delete unsigned.workers[reused].build.signer;
      expect(() => invoke(denied, replaceReceipt(unsigned))).toThrow(
        "original hosted build invocation is missing",
      );
      replaceReceipt(result.receipt);
      const indexPath = join(currentLayout, "index.json");
      const originalIndex = readFileSync(indexPath, "utf8");
      const truncated = JSON.parse(originalIndex);
      truncated.manifests.pop();
      writeFileSync(indexPath, JSON.stringify(truncated));
      expect(() => invoke(denied)).toThrow("OCI index differs");
      writeFileSync(indexPath, originalIndex);
      writeFileSync(join(root, "dirty"), "fixture");
      expect(() => invoke(denied)).toThrow("requires a clean Git checkout");
      rmSync(join(root, "dirty"));
      writeFileSync(
        qualificationFile,
        JSON.stringify({ ...qualification, revision: "b".repeat(40) }),
      );
      expect(() => invoke(denied)).toThrow("match the qualification revision");
      writeFileSync(qualificationFile, JSON.stringify(qualification));
      const partial = structuredClone(policy);
      delete partial.components[reused];
      writeFileSync(policyFile, JSON.stringify(partial));
      expect(() => invoke(denied)).toThrow("Worker inventory differs");
      const withoutReuse = structuredClone(policy);
      withoutReuse.components[reused].reuseTests = [];
      writeFileSync(policyFile, JSON.stringify(withoutReuse));
      expect(() => invoke(denied)).toThrow("reuse requires previous release qualification");
      const wrongRepository = structuredClone(policy);
      wrongRepository.components[fresh].repository = "ghcr.io/fixture/elsewhere";
      writeFileSync(policyFile, JSON.stringify(wrongRepository));
      expect(() => invoke(denied)).toThrow("invalid component repository");
      const matchedSigner = structuredClone(result.receipt);
      matchedSigner.workers[fresh].build.signer = qualification;
      const overlappingPolicy = structuredClone(policy);
      overlappingPolicy.components[fresh].builders[qualification.workflow] = [
        qualification.revision,
      ];
      writeFileSync(policyFile, JSON.stringify(overlappingPolicy));
      expect(() => invoke(denied, replaceReceipt(matchedSigner))).toThrow(
        "OCI build and release qualification require distinct signers or invocations",
      );
      expect(existsSync(denied)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

withValidator("restores original frozen build evidence only from the verified input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "gateway-prior-packages-"));
  const names = ["cacheable", "legacy"];
  const old = { sourceRevision: "a".repeat(40), signer: builder };
  const current = "b".repeat(40);
  const qualifier = {
    workflow: "sphr2k/ci/.github/workflows/qualify-continuous.yml",
    revision: "c".repeat(40),
    runId: "9",
    runAttempt: "1",
  };
  const cacheScope = workerCacheScope(true);
  try {
    const staged = join(directory, "staged");
    await stage(staged, names, old, "cacheable", "old");
    const layout = join(directory, "layout");
    const { receipt } = await assembleWorkerOci(staged, layout, names, old.sourceRevision);
    const policy = {
      qualifiers: { [qualifier.workflow]: [qualifier.revision] },
      components: Object.fromEntries(
        names.map((name) => [
          name,
          {
            kind: "oci",
            repository: "ghcr.io/sphr2k/mcp/" + name,
            artifactType,
            builders: { [builder.workflow]: [builder.revision] },
            buildTests: ["oci-package-build"],
            qualificationTests: ["oci-inventory"],
            reuseTests: ["oci-previous-release"],
          },
        ]),
      ),
    };
    writeFileSync(
      join(directory, "record.json"),
      JSON.stringify({
        schemaVersion: 2,
        profile: "continuous",
        sourceRepository: "sphr2k/mcp",
        sourceRef: "refs/heads/main",
        sourceRevision: old.sourceRevision,
        qualification: qualifier,
        artifacts: Object.fromEntries(
          names.map((name) => [
            name,
            {
              repository: policy.components[name].repository,
              digest: receipt.workers[name].manifest.digest,
              mediaType: receipt.workers[name].manifest.mediaType,
              build: { ...old, transport: "ghcr-v1" },
            },
          ]),
        ),
      }),
    );
    mkdirSync(join(directory, "spdx"));
    const report = (name: string, comment?: string) =>
      JSON.stringify({ spdxVersion: "SPDX-2.3", name, comment });
    const reportPath = join(directory, "spdx/cacheable.spdx.json");
    const priorWorker = receipt.workers.cacheable;
    const evidence = {
      worker: "cacheable",
      sourceRevision: old.sourceRevision,
      manifestDigest: priorWorker.manifest.digest,
      buildKey: priorWorker.buildKey,
      cacheScope,
    };
    const comment = workerCacheComment("Existing SPDX comment.", evidence);
    expect(comment.startsWith("Existing SPDX comment.\n")).toBe(true);
    const original = report("cacheable", comment);
    writeFileSync(reportPath, original);
    writeFileSync(
      join(directory, "spdx/legacy.spdx.json"),
      report("legacy", "Unmarked prior build."),
    );
    const restore = (cache: string, sourceRevision = current) =>
      restorePreviousWorkerPackages(
        directory,
        join(directory, cache),
        JSON.stringify(policy),
        ciCheckout!,
        names,
        sourceRevision,
      );

    const restored = restore("valid");
    expect(restored).toBeDefined();
    expect(restored!.reports.get("cacheable")?.toString()).toBe(original);
    expect(restored!.reports.has("legacy")).toBe(false);
    expect(readPrevious(restored!.previous).workers).toEqual({
      cacheable: { ...priorWorker, reused: true },
    });
    expect(restore("same-source", old.sourceRevision)).toBeUndefined();

    writeFileSync(
      reportPath,
      report(
        "cacheable",
        workerCacheComment(undefined, { ...evidence, cacheScope: "other scope" }),
      ),
    );
    expect(restore("foreign-scope")).toBeUndefined();
    writeFileSync(
      reportPath,
      report("cacheable", workerCacheComment(undefined, { ...evidence, sourceRevision: current })),
    );
    expect(() => restore("wrong-source")).toThrow("differs from the release record");
    writeFileSync(reportPath, report("cacheable", comment + "\n" + comment));
    expect(() => restore("duplicate")).toThrow("Duplicate Worker SPDX build cache evidence");
    writeFileSync(reportPath, report("cacheable", comment.replace(evidence.buildKey, "invalid")));
    expect(() => restore("invalid-key")).toThrow();
    writeFileSync(reportPath, original);
    const layer = join(layout, "blobs/sha256", priorWorker.layer.digest.slice(7));
    rmSync(layer);
    writeFileSync(layer, "damaged layer");
    expect(() => restore("damaged")).toThrow("OCI blob does not match its descriptor");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
