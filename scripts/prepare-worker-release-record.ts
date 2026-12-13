import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  artifactType,
  configuredWorkerNames,
  type Previous,
  readPrevious,
  verifiedWorkerLayer,
  verifyWorkerOciIndex,
} from "./assemble-worker-oci";
import { workerBuildOrigin } from "./worker-build-origin";

const sourceRepository = "sphr2k/mcp";
const sourceRef = "refs/heads/main";
const qualifier = "sphr2k/ci/.github/workflows/qualify-continuous.yml";

const validateRecord = `
import json
import sys

sys.path.insert(0, sys.argv[1])
import continuous
import finalize

repo, record_json, policy_json, qualification_json = json.load(sys.stdin)
record = continuous.read_record(record_json)
if qualification_json is not None:
    record["qualification"] = continuous.read_record(qualification_json)
continuous.validate_record(repo, record, continuous.read_record(policy_json))
sys.stdout.write(finalize.record_text(record))
`;

function requireInventory(actual: object, expected: string[]) {
  if (JSON.stringify(Object.keys(actual).sort()) !== JSON.stringify(expected))
    throw new Error("Worker inventory differs from the Gateway configuration");
}

/** Project verified local OCI descriptors into the shared qualifier's record input. */
export function prepareWorkerReleaseRecord(
  root: string,
  assembly: Previous,
  policyFile: string,
  qualificationFile: string,
  ciCheckout: string,
  destination: string,
) {
  const checkout = workerBuildOrigin(root, {});
  if (!checkout) throw new Error("Preparing a release record requires a clean Git checkout");
  const { sourceRevision } = checkout;
  const receipt = readPrevious(assembly);
  if (receipt.sourceRevision !== sourceRevision)
    throw new Error("Assembly source differs from the current checkout");
  const names = configuredWorkerNames(root).sort();
  requireInventory(receipt.workers, names);
  verifyWorkerOciIndex(assembly.layout, receipt);
  const policyJson = readFileSync(policyFile, "utf8");
  const policy = JSON.parse(policyJson);
  if (!policy?.components || typeof policy.components !== "object")
    throw new Error("A continuous release policy with components is required");
  requireInventory(policy.components, names);
  const qualificationJson = readFileSync(qualificationFile, "utf8");
  const qualification = JSON.parse(qualificationJson);
  if (qualification?.workflow !== qualifier)
    throw new Error("The current shared qualification invocation is required");
  const validator = workerBuildOrigin(ciCheckout, {});
  if (!validator || validator.sourceRevision !== qualification.revision)
    throw new Error("Shared CI checkout must be clean and match the qualification revision");
  if (
    process.env.GITHUB_ACTIONS === "true" &&
    (process.env.GITHUB_REPOSITORY !== sourceRepository ||
      process.env.GITHUB_REF !== sourceRef ||
      process.env.GITHUB_REF_PROTECTED !== "true" ||
      process.env.GITHUB_SHA !== sourceRevision ||
      process.env.GITHUB_RUN_ID !== qualification.runId ||
      process.env.GITHUB_RUN_ATTEMPT !== qualification.runAttempt)
  )
    throw new Error("Qualification does not match the current protected-main run");

  const artifacts = Object.fromEntries(
    names.map((name) => {
      const worker = receipt.workers[name];
      const component = policy.components[name];
      if (component?.kind !== "oci" || component.artifactType !== artifactType)
        throw new Error(`${name}: expected a Worker OCI component policy`);
      if (JSON.stringify(component.qualificationTests) !== '["oci-inventory"]')
        throw new Error(`${name}: current inventory qualification is required`);
      const reuse = JSON.stringify(component.reuseTests);
      if (reuse !== "[]" && reuse !== '["oci-previous-release"]')
        throw new Error(`${name}: unsupported reuse qualification tests`);
      if (worker.build.sourceRevision !== sourceRevision && reuse === "[]")
        throw new Error(`${name}: reuse requires previous release qualification`);
      if (!worker.build.signer)
        throw new Error(`${name}: original hosted build invocation is missing`);
      verifiedWorkerLayer(assembly.layout, worker.manifest, worker.layer);
      return [
        name,
        {
          repository: component.repository,
          digest: worker.manifest.digest,
          mediaType: worker.manifest.mediaType,
          build: {
            sourceRevision: worker.build.sourceRevision,
            transport: "ghcr-v1",
            signer: worker.build.signer,
          },
        },
      ];
    }),
  );
  const record = {
    schemaVersion: 2,
    profile: "continuous",
    sourceRepository,
    sourceRef,
    sourceRevision,
    qualification,
    artifacts,
  };
  writeFileSync(
    destination,
    validateWorkerReleaseRecord(JSON.stringify(record), policyJson, ciCheckout, qualificationJson),
    { flag: "wx" },
  );
}

export function validateWorkerReleaseRecord(
  recordJson: string,
  policyJson: string,
  ciCheckout: string,
  qualificationJson?: string,
) {
  return execFileSync(
    "python3",
    ["-I", "-B", "-c", validateRecord, join(ciCheckout, "scripts", "release")],
    {
      input: JSON.stringify([sourceRepository, recordJson, policyJson, qualificationJson]),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 30_000,
    },
  );
}

if (import.meta.main) {
  const [layout, receiptDigest, policy, qualification, ciCheckout, output, ...rest] =
    process.argv.slice(2);
  if (
    !layout ||
    !receiptDigest ||
    !policy ||
    !qualification ||
    !ciCheckout ||
    !output ||
    rest.length
  ) {
    console.error(
      "Usage: bun scripts/prepare-worker-release-record.ts <layout> <receipt-sha256> <policy.json> <qualification.json> <ci-checkout> <new-record.json>",
    );
    process.exitCode = 2;
  } else {
    prepareWorkerReleaseRecord(
      resolve(import.meta.dir, ".."),
      { layout: resolve(layout), receiptDigest },
      resolve(policy),
      resolve(qualification),
      resolve(ciCheckout),
      resolve(output),
    );
  }
}
