import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { parse } from "yaml";
import { schema } from "../src/cli/config";
import {
  type Previous,
  readPrevious,
  verifiedWorkerLayer,
  verifyWorkerOciIndex,
} from "./assemble-worker-oci";

import { type WorkerCacheEvidence, workerCacheComment } from "./worker-build-cache-evidence";
import { workerCacheScope } from "./worker-build-origin";

const syftVersion = "1.57.2";
const javascriptInputs = ["package.json", "bun.lock"];
const pythonInputs = ["pyproject.toml", "uv.lock", "pylock.toml"];
const absolutePath = /(?:^|[\s'",(])(?:\/(?=[A-Za-z0-9._-])|[A-Za-z]:[\\/]|file:\/)/;
const credential =
  /-----BEGIN [^-]*PRIVATE KEY-----|https?:\/\/[^/\s]*@|[?&](?:access_token|api_key|password|signature|secret)=|\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{64,}|(?:AKIA|ASIA)[A-Z0-9]{16})/i;

function sha256(bytes: Buffer | string) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function validatePortableStrings(value: unknown): void {
  if (typeof value === "string") {
    if (absolutePath.test(value) || credential.test(value))
      throw new Error("SPDX contains an absolute path or a credential reference");
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      validatePortableStrings(key);
      validatePortableStrings(nested);
    }
  }
}

function scanEnvironment(home: string) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    SYFT_CHECK_FOR_APP_UPDATE: "false",
    SYFT_ENRICH: "",
    SYFT_LICENSE_CONTENT: "none",
  };
}

function runSyft(args: string[], home: string) {
  try {
    return execFileSync("syft", args, {
      cwd: home,
      env: scanEnvironment(home),
      encoding: "utf8",
      stdio: "pipe",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    throw new Error("Pinned local Syft scan failed");
  }
}

function gitBlobReader(checkout: string, revision: string) {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", args, {
        cwd: checkout,
        stdio: "pipe",
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch {
      throw new Error("Cannot read Worker inputs from the recorded Git revision");
    }
  };
  if (git("cat-file", "-t", revision).toString().trim() !== "commit")
    throw new Error("Worker input revision must name a Git commit");
  const read = (file: string) => git("show", `${revision}:${file}`);
  const tree = (path: string) =>
    git("ls-tree", "-r", "-z", revision, "--", path)
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const [header, file] = row.split("\t");
        const [mode, type, object] = header.split(" ");
        return { mode, type, object, file };
      });
  return { read, tree };
}

function scanInputs(
  git: ReturnType<typeof gitBlobReader>,
  source: string,
  python: boolean,
  destination: string,
) {
  const root = posix.normalize(posix.join("config", source));
  if (posix.isAbsolute(source) || root === "." || root === ".." || root.startsWith("../"))
    throw new Error("Worker source must be inside the versioned Gateway checkout");
  const tree = git.tree(root);
  const required = python ? pythonInputs : javascriptInputs;
  const nested = tree.filter(
    ({ file }) => file.startsWith(root + "/vendor/") && required.includes(posix.basename(file)),
  );
  const selected = [
    ...required.map((file) => root + "/" + file),
    ...nested.map(({ file }) => file),
  ];
  const digests = Object.fromEntries(
    selected.map((file) => {
      if (
        !tree.some(
          (entry) =>
            entry.file === file &&
            entry.type === "blob" &&
            (entry.mode === "100644" || entry.mode === "100755"),
        )
      )
        throw new Error("Missing versioned Worker manifest or lockfile");
      const bytes = git.read(file);
      if (credential.test(bytes.toString()))
        throw new Error("Worker input contains a credential reference");
      const target = join(destination, file.slice(root.length + 1));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: "wx" });
      return [file, sha256(bytes)];
    }),
  );
  const gitlinks = Object.fromEntries(
    tree.filter(({ type }) => type === "commit").map(({ file, object }) => [file, object]),
  );
  if (Object.keys(gitlinks).length) digests[".gitmodules"] = sha256(git.read(".gitmodules"));
  return { digests, gitlinks, lock: python ? "uv.lock" : "bun.lock" };
}

function workerSpdx(report: string, name: string, lock: string, evidence?: WorkerCacheEvidence) {
  const spdx = JSON.parse(report);
  if (
    spdx.spdxVersion !== "SPDX-2.3" ||
    spdx.name !== name ||
    !spdx.creationInfo?.creators?.includes(`Tool: syft-${syftVersion}`) ||
    !Array.isArray(spdx.packages)
  )
    throw new Error(`${name}: expected SPDX 2.3 from pinned Syft`);
  for (const dependency of spdx.packages) {
    if (typeof dependency.sourceInfo === "string")
      dependency.sourceInfo = dependency.sourceInfo.replace(
        /(^|[\s,])\/(?=(?:input|bundle)\/)/g,
        "$1",
      );
  }
  if (
    !spdx.packages.some(
      (dependency: {
        versionInfo?: string;
        sourceInfo?: string;
        externalRefs?: { referenceType: string; referenceLocator: string }[];
      }) =>
        dependency.versionInfo &&
        dependency.sourceInfo?.includes(`input/${lock}`) &&
        dependency.externalRefs?.some(
          (ref) => ref.referenceType === "purl" && ref.referenceLocator.startsWith("pkg:"),
        ),
    )
  )
    throw new Error(`${name}: Syft found no versioned packages in the pinned Worker lockfile`);
  if (evidence) spdx.comment = workerCacheComment(spdx.comment, evidence);
  validatePortableStrings(spdx);
  return JSON.stringify(spdx);
}

export function packageWorkerSpdx(
  checkout: string,
  assembly: Previous,
  destination: string,
  bindFrozenBuild?: true,
) {
  if (existsSync(destination)) throw new Error("Worker SPDX output already exists");
  const receipt = readPrevious(assembly);
  if (bindFrozenBuild && receipt.cacheScope !== workerCacheScope(true))
    throw new Error("Worker SPDX cache evidence requires the current frozen scope");
  verifyWorkerOciIndex(assembly.layout, receipt);
  const git = gitBlobReader(checkout, receipt.sourceRevision);
  const config = schema.parse(parse(git.read("config/build.yaml").toString()));
  const targets = [
    ...config.servers.filter((target) => target.deployment === "managed"),
    ...config.workers,
  ];
  if (
    JSON.stringify(Object.keys(receipt.workers).sort()) !==
    JSON.stringify(targets.map(({ id }) => id).sort())
  )
    throw new Error("Worker OCI inventory differs from the versioned Gateway configuration");
  const scratch = mkdtempSync(join(dirname(destination), ".worker-spdx-"));
  const home = join(scratch, "home");
  const output = join(scratch, "output");
  try {
    mkdirSync(home);
    mkdirSync(output);
    if (
      Object.values(receipt.workers).some((worker) => !worker.reused) &&
      !runSyft(["version"], home)
        .split("\n")
        .some((line) => line.match(/^Version:\s+(\S+)$/)?.[1] === syftVersion)
    )
      throw new Error(`Syft ${syftVersion} is required`);
    const generated: Record<string, object> = {};
    const reused: string[] = [];
    for (const target of targets) {
      const { id } = target;
      const worker = receipt.workers[id];
      const layer = verifiedWorkerLayer(assembly.layout, worker.manifest, worker.layer);
      if (worker.reused) {
        reused.push(id);
        continue;
      }
      if (target.source.type !== "local" || worker.build.sourceRevision !== receipt.sourceRevision)
        throw new Error(`${id}: a fresh versioned Gateway source is required`);
      const scan = join(scratch, id);
      const input = join(scan, "input");
      const bundle = join(scan, "bundle");
      const archive = join(scratch, "worker.tar.gz");
      writeFileSync(archive, layer);
      try {
        execFileSync(
          "python3",
          [join(import.meta.dir, "pack-worker-output.py"), "unpack", archive, id, bundle],
          { cwd: home, env: scanEnvironment(home), stdio: "pipe", timeout: 120_000 },
        );
      } catch {
        throw new Error(`${id}: invalid portable OCI layer`);
      }
      const python = "runtime" in target && target.runtime === "python";
      const inputs = scanInputs(git, target.source.path, python, input);
      const report = workerSpdx(
        runSyft(
          [
            "scan",
            `dir:${scan}`,
            "--source-name",
            id,
            "--source-version",
            receipt.sourceRevision,
            "--quiet",
            "-o",
            "spdx-json",
          ],
          home,
        ),
        id,
        inputs.lock,
        bindFrozenBuild && {
          worker: id,
          sourceRevision: worker.build.sourceRevision,
          manifestDigest: worker.manifest.digest,
          buildKey: worker.buildKey,
          cacheScope: receipt.cacheScope,
        },
      );
      const file = id + ".spdx.json";
      writeFileSync(join(output, file), report, { flag: "wx" });
      generated[id] = {
        manifestDigest: worker.manifest.digest,
        layerDigest: worker.layer.digest,
        buildKey: worker.buildKey,
        report: file,
        reportDigest: sha256(report),
        inputs: inputs.digests,
        gitlinks: inputs.gitlinks,
      };
    }
    const inventory = {
      sourceRevision: receipt.sourceRevision,
      scanner: `syft-${syftVersion}`,
      generated,
      reused,
    };
    validatePortableStrings(inventory);
    writeFileSync(join(output, "spdx-index.json"), JSON.stringify(inventory), { flag: "wx" });
    renameSync(output, destination);
    return inventory;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [checkout, layout, receiptDigest, output, ...rest] = process.argv.slice(2);
  if (!checkout || !layout || !receiptDigest || !output || rest.length) {
    console.error(
      "Usage: bun scripts/package-worker-spdx.ts <source-checkout> <layout> <receipt-sha256> <new-output>",
    );
    process.exitCode = 2;
  } else {
    const result = packageWorkerSpdx(
      resolve(checkout),
      { layout: resolve(layout), receiptDigest },
      resolve(output),
    );
    console.log(
      `Generated ${Object.keys(result.generated).length} Worker SPDX reports, reused ${result.reused.length}`,
    );
  }
}
