import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getWorkerBundleDir,
  getWorkerConfigPath,
  writeRootConfig,
} from "@cloudflare/build-output-utils";
import { resolveWithin } from "../src/cli/config";
import { type Artifact, assertWorkerSize, buildWorkers, contentTypes } from "./build-workers";
import { buildOriginFile, workerBuildOrigin, workerSourceRevision } from "./worker-build-origin";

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
}

function validatePrebuiltWorker(binary: string, cwd: string, name: string, home: string) {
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

async function packageWorkerSet(root: string, destination: string) {
  if (existsSync(destination)) throw new Error("Worker set output already exists");
  const origin = workerBuildOrigin(root);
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

    const workers = await buildWorkers(root, { portable: true, log: console.log });
    const binary = join(root, "node_modules/.bin/cf");
    for (const [name, artifact] of Object.entries(workers)) {
      const target = join(output, name);
      await writePrebuiltWorker(target, name, artifact);
      validatePrebuiltWorker(binary, target, name, home);
    }
    if (origin && workerSourceRevision(root) !== origin.sourceRevision)
      throw new Error("Checkout revision changed during Worker build");
    writeFileSync(join(output, buildOriginFile), JSON.stringify(origin), { flag: "wx" });
    renameSync(output, destination);
    console.log(`Validated ${Object.keys(workers).length} prebuilt Workers`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [destination, ...rest] = process.argv.slice(2);
  if (!destination || rest.length) {
    console.error("Usage: bun run package:workers <new-output-directory>");
    process.exitCode = 2;
  } else {
    await packageWorkerSet(resolve(import.meta.dir, ".."), resolve(destination));
  }
}
