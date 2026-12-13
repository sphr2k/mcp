import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { loadConfig } from "../src/cli/config";
import {
  buildKeySchema,
  buildOriginFile,
  buildOriginSchema,
  ociDigestSchema,
  stagedBuildSchema,
  workerCacheScope,
  workerSourceRevision,
} from "./worker-build-origin";

export const artifactType = "application/vnd.mcp-gateway.worker-build-output.v1";
const layerType = "application/vnd.mcp-gateway.worker-build-output.layer.v1.tar+gzip";
export const manifestType = "application/vnd.oci.image.manifest.v1+json";
const indexType = "application/vnd.oci.image.index.v1+json";
const emptyType = "application/vnd.oci.empty.v1+json";
export const refName = "org.opencontainers.image.ref.name";
const receiptFile = "assembly.json";

const name = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
export const descriptor = z.object({
  digest: ociDigestSchema,
  size: z.number().int().positive(),
  mediaType: z.string(),
});
const receiptSchema = z.strictObject({
  schemaVersion: z.literal(2),
  sourceRevision: buildOriginSchema.shape.sourceRevision,
  cacheScope: z.string().min(1),
  workers: z.record(
    name,
    z.strictObject({
      manifest: descriptor.extend({ mediaType: z.literal(manifestType) }),
      layer: descriptor.extend({ mediaType: z.literal(layerType) }),
      build: buildOriginSchema,
      buildKey: buildKeySchema,
      reused: z.boolean(),
    }),
  ),
});
const manifestSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal(manifestType),
  artifactType: z.literal(artifactType),
  config: descriptor.extend({ mediaType: z.literal(emptyType) }),
  layers: z.tuple([descriptor.extend({ mediaType: z.literal(layerType) })]),
});

export type Receipt = z.infer<typeof receiptSchema>;
type Descriptor = z.infer<typeof descriptor>;
export type Previous = { layout: string; receiptDigest: string };

export function configuredWorkerNames(root: string) {
  const { config } = loadConfig(join(root, "config/build.yaml"));
  return [
    ...config.servers.flatMap((server) => (server.deployment === "managed" ? [server.id] : [])),
    ...config.workers.map((worker) => worker.id),
  ];
}

function hash(bytes: Buffer) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function describe<T extends string>(bytes: Buffer, mediaType: T) {
  return { digest: hash(bytes), size: bytes.length, mediaType };
}

function verifiedBlob(layout: string, value: Descriptor) {
  const file = join(layout, "blobs/sha256", value.digest.slice("sha256:".length));
  if (!lstatSync(file).isFile()) throw new Error("OCI blob must be a regular file");
  const bytes = readFileSync(file);
  if (bytes.length !== value.size || hash(bytes) !== value.digest)
    throw new Error("OCI blob does not match its descriptor");
  return bytes;
}

export function verifiedWorkerManifest(layout: string, descriptor: Descriptor) {
  const manifest = manifestSchema.parse(JSON.parse(verifiedBlob(layout, descriptor).toString()));
  if (verifiedBlob(layout, manifest.config).toString() !== "{}")
    throw new Error("Worker manifest config is not empty");
  return manifest;
}

export function verifiedWorkerLayer(layout: string, descriptor: Descriptor, layer: Descriptor) {
  const manifest = verifiedWorkerManifest(layout, descriptor);
  const [storedLayer] = manifest.layers;
  if (storedLayer.digest !== layer.digest || storedLayer.size !== layer.size)
    throw new Error("Worker manifest names a different layer");
  return verifiedBlob(layout, storedLayer);
}

export function readPrevious(previous: Previous) {
  const bytes = readFileSync(join(previous.layout, receiptFile));
  if (hash(bytes) !== ociDigestSchema.parse(previous.receiptDigest))
    throw new Error("Previous assembly receipt digest does not match");
  const parsed = receiptSchema.safeParse(JSON.parse(bytes.toString()));
  if (!parsed.success) throw new Error("Previous receipt lacks verified portable build keys");
  if (
    Object.values(parsed.data.workers).some(
      (worker) => !worker.reused && worker.build.sourceRevision !== parsed.data.sourceRevision,
    )
  )
    throw new Error("Previous receipt has inconsistent build origin");
  return parsed.data;
}

function workerIndex(workers: Receipt["workers"]) {
  return {
    schemaVersion: 2,
    mediaType: indexType,
    manifests: Object.entries(workers).map(([id, { manifest }]) => ({
      ...manifest,
      artifactType,
      annotations: { [refName]: id },
    })),
  };
}

export function verifyWorkerOciIndex(layout: string, receipt: Receipt) {
  const actual = JSON.parse(readFileSync(join(layout, "index.json"), "utf8"));
  if (JSON.stringify(actual) !== JSON.stringify(workerIndex(receipt.workers)))
    throw new Error("OCI index differs from the verified Worker receipt");
}

export async function assembleWorkerOci(
  staged: string,
  destination: string,
  expectedNames: string[],
  sourceRevision: string,
  previous?: Previous,
) {
  if (existsSync(destination)) throw new Error("Worker OCI output already exists");
  const workers = z.array(name).nonempty().parse(expectedNames).sort();
  const entries = readdirSync(staged).sort();
  if (JSON.stringify(entries) !== JSON.stringify([buildOriginFile, ...workers]))
    throw new Error("Incomplete or unexpected staged Worker set");
  const origin = JSON.parse(readFileSync(join(staged, buildOriginFile), "utf8"));
  if (origin === null) throw new Error("Build the staged Worker set from a clean Git checkout");
  const stagedBuild = stagedBuildSchema.parse(origin);
  if (stagedBuild.sourceRevision !== sourceRevision)
    throw new Error("Staged Worker source differs from checkout");
  if (JSON.stringify(Object.keys(stagedBuild.workers).sort()) !== JSON.stringify(workers))
    throw new Error("Incomplete or unexpected staged Worker build keys");
  const prior = previous && readPrevious(previous);

  const scratch = mkdtempSync(join(dirname(destination), ".worker-oci-"));
  const layout = join(scratch, "layout");
  const layerFile = "worker.tar.gz";
  const manifestFile = "worker-manifest.json";
  const home = join(scratch, "home");
  try {
    mkdirSync(home);
    const local = (bin: string, args: string[], label: string) => {
      try {
        execFileSync(bin, args, {
          cwd: scratch,
          env: { PATH: process.env.PATH, HOME: home, CI: "true" },
          stdio: "pipe",
          timeout: 120_000,
        });
      } catch {
        throw new Error(label);
      }
    };
    const result: Receipt = {
      schemaVersion: 2,
      sourceRevision,
      cacheScope: stagedBuild.cacheScope,
      workers: {},
    };
    for (const id of workers) {
      const { build, buildKey, reused } = stagedBuild.workers[id];
      if (!reused && build.sourceRevision !== sourceRevision)
        throw new Error(`${id}: fresh Worker source differs from staged checkout`);
      local(
        "python3",
        [join(import.meta.dir, "pack-worker-output.py"), join(staged, id), id, layerFile],
        `${id}: invalid portable Worker Build Output`,
      );
      const layer = describe(readFileSync(join(scratch, layerFile)), layerType);
      const candidate = prior?.workers[id];
      if (
        (reused || stagedBuild.cacheScope !== workerCacheScope(true)) &&
        previous &&
        prior?.cacheScope === stagedBuild.cacheScope &&
        candidate?.buildKey === buildKey &&
        candidate.layer.digest === layer.digest
      ) {
        if (candidate.layer.size !== layer.size)
          throw new Error(`${id}: previous layer size differs`);
        verifiedWorkerLayer(previous.layout, candidate.manifest, layer);
        local(
          "oras",
          [
            "copy",
            "--from-oci-layout",
            "--to-oci-layout",
            `${previous.layout}@${candidate.manifest.digest}`,
            `${layout}:${id}`,
          ],
          `${id}: unable to reuse local OCI Worker`,
        );
        result.workers[id] = { ...candidate, reused: true };
      } else {
        local(
          "oras",
          [
            "push",
            "--oci-layout",
            "--image-spec",
            "v1.1",
            "--artifact-type",
            artifactType,
            "--annotation",
            "org.opencontainers.image.created=1970-01-01T00:00:00Z",
            "--export-manifest",
            manifestFile,
            `${layout}:${id}`,
            `${layerFile}:${layerType}`,
          ],
          `${id}: unable to assemble local OCI Worker`,
        );
        const manifest = describe(readFileSync(join(scratch, manifestFile)), manifestType);
        result.workers[id] = { manifest, layer, build, buildKey, reused: Boolean(reused) };
      }
      if (
        reused &&
        (reused.manifestDigest !== result.workers[id].manifest.digest ||
          reused.layerDigest !== layer.digest ||
          JSON.stringify(result.workers[id].build) !== JSON.stringify(build))
      )
        throw new Error(`${id}: restored Worker differs from its verified OCI artifact`);
      verifiedWorkerLayer(layout, result.workers[id].manifest, layer);
    }

    // ORAS's index annotations depend on the input reference. Keep logical tags
    // only, so fresh assembly and local copy produce the same OCI index.
    writeFileSync(join(layout, "index.json"), JSON.stringify(workerIndex(result.workers)));
    const receipt = Buffer.from(JSON.stringify(result));
    writeFileSync(join(layout, receiptFile), receipt, { flag: "wx" });
    renameSync(layout, destination);
    return { receipt: result, receiptDigest: hash(receipt) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [staged, destination, previous, receiptDigest, ...rest] = process.argv.slice(2);
  if (!staged || !destination || Boolean(previous) !== Boolean(receiptDigest) || rest.length) {
    console.error(
      "Usage: bun run package:worker-oci <staged-set> <new-layout> [<previous-layout> <receipt-sha256>]",
    );
    process.exitCode = 2;
  } else {
    const root = resolve(import.meta.dir, "..");
    const result = await assembleWorkerOci(
      resolve(staged),
      resolve(destination),
      configuredWorkerNames(root),
      workerSourceRevision(root),
      previous && receiptDigest ? { layout: resolve(previous), receiptDigest } : undefined,
    );
    console.log(`Assembled ${Object.keys(result.receipt.workers).length} Worker OCI manifests`);
    console.log(`Assembly receipt ${result.receiptDigest}`);
  }
}
