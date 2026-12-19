import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getContainersDir,
  getWorkerBundleDir,
  writeContainerConfig,
  getWorkerConfigPath,
  readBuildOutput,
  writeRootConfig,
} from "@cloudflare/build-output-utils";
import { resolveWithin } from "../src/cli/config";
import { type Previous, readPrevious, verifiedWorkerLayer } from "./assemble-worker-oci";
import { type Artifact, assertWorkerSize, buildWorkers, contentTypes } from "./build-workers";
import {
  buildOriginFile,
  type StagedWorker,
  workerBuildOrigin,
  workerCacheScope,
  workerSourceRevision,
} from "./worker-build-origin";

const moduleTypes = new Map(
  Object.entries(contentTypes).map(([type, mediaType]) => [mediaType, type]),
);

/** Reconstruct complete Build Output from a deployment-free Worker build. */
export async function writePrebuiltWorker(root: string, name: string, artifact: Artifact) {
  if (!artifact.modules.some((module) => module.name === artifact.main_module))
    throw new Error(`${name}: missing main module`);
  assertWorkerSize(name, artifact.modules);
  const bundleDir = getWorkerBundleDir(root);
  const modules = Object.fromEntries(
    artifact.modules.map(({ name: moduleName, content_type, content_base64 }) => {
      const type = moduleTypes.get(content_type);
      if (!type) throw new Error(`${name}: unsupported Worker module type`);
      const file = resolveWithin(bundleDir, moduleName);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(content_base64, "base64"), { flag: "wx" });
      return [moduleName, { type }];
    }),
  );
  writeFileSync(
    getWorkerConfigPath(root),
    JSON.stringify({
      name,
      compatibilityDate: artifact.compatibility_date,
      compatibilityFlags: artifact.compatibility_flags,
      workersDev: false,
      exports: artifact.exports,
      manifest: { type: "complete", mainModule: artifact.main_module, modules },
    }),
    { flag: "wx" },
  );
  await writeRootConfig(root, undefined, { isPreview: false, mode: "production" });
  // Attached-container metadata travels beside the Build Output tree: the
  // Worker config schema has no containers field, but the delivery reads it.
  if (artifact.containers?.length)
    writeFileSync(join(root, "container.json"), JSON.stringify(artifact.containers), {
      flag: "wx",
    });
}

export async function validatePrebuiltWorker(
  binary: string,
  cwd: string,
  name: string,
  home: string,
  containers: Artifact["containers"] = [],
) {
  // cf requires one config per linked export even for a dry-run. The actual
  // image is selected from the qualified record by the private consumer.
  if (existsSync(getContainersDir(cwd))) throw new Error("Unexpected container build output");
  try {
    for (const [index, item] of containers.entries()) {
      if (item.instance_type !== "lite") throw new Error("Unsupported container instance type");
      await writeContainerConfig({
        root: cwd,
        directoryName: String(index),
        config: {
          name: item.name,
          instanceType: item.instance_type,
          maxInstances: 1,
          image: {
            reference: "registry.cloudflare.com/00000000000000000000000000000000/yt-dlp:dry-run",
          },
        },
      });
    }
    runDryRun(binary, cwd, name, home);
  } finally {
    if (containers.length) rmSync(getContainersDir(cwd), { recursive: true, force: true });
  }
}

function runDryRun(binary: string, cwd: string, name: string, home: string) {
  try {
    execFileSync(binary, ["deploy", "--prebuilt", "--dry-run", "--mode", "production"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, CI: "true" },
      stdio: "pipe",
      timeout: 120_000,
    });
  } catch {
    throw new Error(`${name}: cf prebuilt dry-run failed`);
  }
}

async function restoreWorker(layer: Buffer, target: string, name: string, scratch: string) {
  const layerPath = join(scratch, "restored-worker.tar.gz");
  writeFileSync(layerPath, layer);
  try {
    execFileSync(
      "python3",
      [join(import.meta.dir, "pack-worker-output.py"), "unpack", layerPath, name, target],
      { stdio: "pipe", timeout: 120_000 },
    );
    const { config, bundleDir } = (await readBuildOutput(target)).workers.default;
    if (!bundleDir || !config.manifest) throw new Error("Missing Worker modules");
    const artifact: Artifact = {
      main_module: config.manifest.mainModule,
      modules: Object.entries(config.manifest.modules).map(([file, { type }]) => {
        const contentType = contentTypes[type];
        if (!contentType) throw new Error("Unsupported Worker module type");
        return {
          name: file,
          content_type: contentType,
          content_base64: readFileSync(resolveWithin(bundleDir, file)).toString("base64"),
        };
      }),
      compatibility_date: config.compatibilityDate,
      compatibility_flags: config.compatibilityFlags ?? [],
      bindings: [],
      secret_names: {},
      exports: config.exports as Artifact["exports"],
      ...(existsSync(join(target, "container.json"))
        ? {
            containers: JSON.parse(
              readFileSync(join(target, "container.json"), "utf8"),
            ) as Artifact["containers"],
          }
        : {}),
    };
    return artifact;
  } catch {
    throw new Error(`${name}: cached layer is not valid portable Worker Build Output`);
  }
}

export type PackageCache = Previous | { cacheDir: string };

function readPackageCache(previous: PackageCache) {
  if ("cacheDir" in previous) {
    const metadata = JSON.parse(readFileSync(join(previous.cacheDir, "cache.json"), "utf8"));
    return {
      layout: join(previous.cacheDir, "layout"),
      cacheScope: metadata.cacheScope as string,
      workers: metadata.components as Record<
        string,
        { buildKey: string; build: any; manifest: any; layer: any }
      >,
    };
  }
  const prior = readPrevious(previous);
  return { layout: previous.layout, cacheScope: prior.cacheScope, workers: prior.workers };
}

export async function packageWorkerSet(
  root: string,
  destination: string,
  previous?: PackageCache,
  frozenWorkerDependencies?: true,
) {
  if (existsSync(destination)) throw new Error("Worker set output already exists");
  const origin = workerBuildOrigin(root);
  if (previous && !origin) throw new Error("Reuse requires a clean Git checkout");
  if (previous && frozenWorkerDependencies && !origin?.signer)
    throw new Error("Frozen Worker reuse requires a pinned hosted build invocation");
  const prior = previous && readPackageCache(previous);
  const cacheScope = workerCacheScope(frozenWorkerDependencies);
  const priorWorkers = prior?.cacheScope === cacheScope ? Object.entries(prior.workers) : [];
  if (frozenWorkerDependencies && priorWorkers.some(([, worker]) => !worker.build.signer))
    throw new Error("Frozen Worker reuse requires an original hosted build invocation");
  const byKey = new Map(priorWorkers.map(([name, worker]) => [worker.buildKey, { name, worker }]));
  if (byKey.size !== priorWorkers.length) throw new Error("Duplicate previous Worker build key");
  const scratch = mkdtempSync(join(dirname(destination), ".worker-set-"));
  try {
    const home = join(scratch, "home");
    const output = join(scratch, "set");
    mkdirSync(home);
    mkdirSync(output);
    const buildEnvironment = new Set([
      "PATH",
      "TMPDIR",
      "BUN_INSTALL_CACHE_DIR",
      "UV_CACHE_DIR",
      "UV_OFFLINE",
      "UV_PYTHON_INSTALL_DIR",
    ]);
    for (const key of Object.keys(process.env)) {
      if (!buildEnvironment.has(key)) delete process.env[key];
    }
    process.env.HOME = home;
    process.env.CI = "true";

    const builds = new Map<Artifact, StagedWorker>();
    const restoredNames = new Map<Artifact, string>();
    const workers = await buildWorkers(root, {
      portable: true,
      frozenWorkerDependencies,
      // The build store calls get before the compiler. This adapter can only
      // read a pinned local Build Output layout, never legacy release JSON.
      remote: previous && {
        async get(key) {
          const hit = byKey.get(key);
          if (!hit) return undefined;
          const { name, worker } = hit;
          const layer = verifiedWorkerLayer(prior!.layout, worker.manifest, worker.layer);
          const artifact = await restoreWorker(layer, join(output, name), name, scratch);
          builds.set(artifact, {
            buildKey: key,
            build: worker.build,
            reused: { manifestDigest: worker.manifest.digest, layerDigest: worker.layer.digest },
          });
          restoredNames.set(artifact, name);
          return artifact;
        },
      },
      onBuilt(buildKey, artifact) {
        if (origin) builds.set(artifact, { buildKey, build: origin });
      },
      log: (line) => console.log(line.replace(/ \(from CI\)$/, " (verified local prebuilt)")),
    });
    const binary = join(root, "node_modules/.bin/cf");
    const stagedWorkers: Record<string, StagedWorker> = {};
    for (const [name, artifact] of Object.entries(workers)) {
      const target = join(output, name);
      const restored = restoredNames.get(artifact);
      if (restored && restored !== name) throw new Error(`${name}: cached Worker identity differs`);
      if (!restored) await writePrebuiltWorker(target, name, artifact);
      await validatePrebuiltWorker(binary, target, name, home, artifact.containers);
      const build = builds.get(artifact);
      if (origin && !build) throw new Error(`${name}: missing portable build key`);
      if (build) stagedWorkers[name] = build;
    }
    if (origin && workerSourceRevision(root) !== origin.sourceRevision)
      throw new Error("Checkout revision changed during Worker build");
    const staged = origin && {
      sourceRevision: origin.sourceRevision,
      cacheScope,
      workers: stagedWorkers,
    };
    writeFileSync(join(output, buildOriginFile), JSON.stringify(staged), { flag: "wx" });
    renameSync(output, destination);
    console.log(`Validated ${Object.keys(workers).length} prebuilt Workers`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [destination, previous, receiptDigest, ...rest] = process.argv.slice(2);
  const frozen = previous === "--frozen-worker-dependencies" && !receiptDigest;
  if (!destination || (!frozen && Boolean(previous) !== Boolean(receiptDigest)) || rest.length) {
    console.error(
      "Usage: bun run package:workers <new-output-directory> [<previous-layout> <receipt-sha256> | --frozen-worker-dependencies]",
    );
    process.exitCode = 2;
  } else {
    await packageWorkerSet(
      resolve(import.meta.dir, ".."),
      resolve(destination),
      previous && receiptDigest ? { layout: resolve(previous), receiptDigest } : undefined,
      frozen || undefined,
    );
  }
}
