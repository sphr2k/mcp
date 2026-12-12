import { expect, test } from "bun:test";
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
} from "../scripts/assemble-worker-oci";
import { writePrebuiltWorker } from "../scripts/package-worker-set";
import {
  buildOriginFile,
  type WorkerBuildOrigin,
  workerBuildOrigin,
} from "../scripts/worker-build-origin";

const ciCheckout = process.env.WORKER_RELEASE_CI_CHECKOUT;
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
      expect(names).toHaveLength(8);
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
