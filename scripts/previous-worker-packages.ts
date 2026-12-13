import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  descriptor,
  manifestType,
  type Receipt,
  refName,
  verifiedWorkerLayer,
  verifiedWorkerManifest,
} from "./assemble-worker-oci";
import { validateWorkerReleaseRecord } from "./prepare-worker-release-record";
import { readWorkerCacheEvidence } from "./worker-build-cache-evidence";
import { workerCacheScope } from "./worker-build-origin";

const indexSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal("application/vnd.oci.image.index.v1+json").optional(),
  manifests: z.array(
    descriptor.extend({
      mediaType: z.literal(manifestType),
      annotations: z.object({ [refName]: z.string() }),
    }),
  ),
});
const spdxSchema = z.object({
  spdxVersion: z.literal("SPDX-2.3"),
  name: z.string(),
  comment: z.string().optional(),
});

function readRegularFile(path: string) {
  if (!lstatSync(path).isFile()) throw new Error("Previous package input must be a regular file");
  return readFileSync(path);
}

/** Restore only from the shared builder's independently authenticated local input. */
export function restorePreviousWorkerPackages(
  directory: string,
  cache: string,
  policy: string,
  ciCheckout: string,
  names: string[],
  sourceRevision: string,
) {
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory())
    throw new Error("Previous packages must be an absolute directory");
  const layout = join(directory, "layout");
  const spdx = join(directory, "spdx");
  const blobPath = "blobs/sha256";
  for (const path of [spdx, layout, join(layout, "blobs"), join(layout, blobPath)]) {
    if (!lstatSync(path).isDirectory()) throw new Error("Previous package directory is invalid");
  }
  const recordJson = readRegularFile(join(directory, "record.json")).toString();
  const record = JSON.parse(validateWorkerReleaseRecord(recordJson, policy, ciCheckout));
  const index = readRegularFile(join(layout, "index.json"));
  const layoutVersion = readRegularFile(join(layout, "oci-layout"));
  if (JSON.parse(layoutVersion.toString()).imageLayoutVersion !== "1.0.0")
    throw new Error("Previous OCI layout version is invalid");

  const manifests = indexSchema.parse(JSON.parse(index.toString())).manifests;
  const byName = new Map(manifests.map((manifest) => [manifest.annotations[refName], manifest]));
  if (
    manifests.length !== names.length ||
    !names.every((name) => byName.has(name) && Object.hasOwn(record.artifacts, name))
  )
    throw new Error("Previous OCI inventory differs from the release inventory");

  const cacheScope = workerCacheScope(true);
  const workers: Receipt["workers"] = {};
  const reports = new Map<string, Buffer>();
  const buildKeys = new Set<string>();
  const blobNames = new Set<string>();
  for (const name of names) {
    const { annotations: _annotations, ...manifest } = byName.get(name)!;
    const artifact = record.artifacts[name];
    if (artifact.digest !== manifest.digest || artifact.mediaType !== manifest.mediaType)
      throw new Error(`${name}: previous manifest differs from the release record`);
    const { config, layers } = verifiedWorkerManifest(layout, manifest);
    const [layer] = layers;
    verifiedWorkerLayer(layout, manifest, layer);
    for (const { digest } of [manifest, config, layer])
      blobNames.add(digest.slice("sha256:".length));

    const report = readRegularFile(join(spdx, name + ".spdx.json"));
    const document = spdxSchema.parse(JSON.parse(report.toString()));
    if (document.name !== name) throw new Error(`${name}: previous SPDX Worker differs`);
    const evidence = readWorkerCacheEvidence(document.comment);
    if (!evidence) continue;
    if (
      evidence.worker !== name ||
      evidence.sourceRevision !== artifact.build.sourceRevision ||
      evidence.manifestDigest !== manifest.digest
    )
      throw new Error(`${name}: previous SPDX build evidence differs from the release record`);
    // Same-source reruns need fresh invocation evidence. The continuous release
    // policy treats only components built at an older revision as reused.
    if (evidence.cacheScope !== cacheScope || evidence.sourceRevision === sourceRevision) continue;
    if (buildKeys.has(evidence.buildKey)) throw new Error("Duplicate previous Worker build key");
    buildKeys.add(evidence.buildKey);
    workers[name] = {
      manifest,
      layer,
      buildKey: evidence.buildKey,
      build: { sourceRevision: evidence.sourceRevision, signer: artifact.build.signer },
      reused: true,
    };
    reports.set(name, report);
  }

  if (!reports.size) return undefined;
  mkdirSync(join(cache, blobPath), { recursive: true });
  for (const name of blobNames)
    copyFileSync(join(layout, blobPath, name), join(cache, blobPath, name));
  writeFileSync(join(cache, "index.json"), index);
  writeFileSync(join(cache, "oci-layout"), layoutVersion);
  const receipt = JSON.stringify({
    schemaVersion: 2,
    sourceRevision: record.sourceRevision,
    cacheScope,
    workers,
  });
  writeFileSync(join(cache, "assembly.json"), receipt, { flag: "wx" });
  return {
    previous: {
      layout: cache,
      receiptDigest: "sha256:" + createHash("sha256").update(receipt).digest("hex"),
    },
    reports,
  };
}
