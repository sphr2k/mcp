import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { CloudflareBuild } from "../src/cli/cloudflare-build";
import {
  assertInternalWorkersPrivate,
  type BuildTarget,
  loadConfig,
  resolveWithin,
  type StandaloneWorker,
} from "../src/cli/config";
import { prepareBuild } from "../src/cli/reconcile";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";

export type Artifact = {
  main_module: string;
  modules: { name: string; content_type: string; content_base64: string }[];
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Record<string, string>[];
  exports?: Record<string, { type: "durable-object"; storage: "sqlite"; container?: string }>;
  /** Container definitions attached to Durable Object classes of this Worker. */
  containers?: Array<{
    binding: string;
    class_name: string;
    name: string;
    instance_type: string;
  }>;
  secret_names: Record<string, string>;
};

export interface BuildOptions {
  /** Build a code-only set using logical IDs and omitting deployment bindings. */
  portable?: true;
  /** Link dependencies installed from the checked-out Worker lockfiles. */
  frozenWorkerDependencies?: true;
  /** Reuse artifacts whose inputs are unchanged. Omit to always build. */
  cacheDir?: string;
  /** Progress lines without build output, which may contain secrets. */
  log?: (line: string) => void;
  /** Shared store of prebuilt artifacts, consulted on a local cache miss. */
  remote?: { get(key: string): Promise<Artifact | undefined> };
  /** Called with the store key of every artifact this run built itself. */
  onBuilt?: (key: string, artifact: Artifact) => void;
}

/** Where an artifact came from when it was not built in this run. */
type Hit = readonly [Artifact, "cached" | "from CI"];

// Files that shape every build; a change invalidates all cached artifacts.
const controllerFiles = [
  "scripts/build-workers.ts",
  "scripts/build-python-worker.ts",
  "scripts/zip-python-modules.py",
  "scripts/sync-python-upstreams.ts",
  "src/cli/cloudflare-build.ts",
  "src/cli/reconcile.ts",
  "src/cli/source.ts",
  "src/cli/worker-fingerprint.ts",
  "package.json",
  "bun.lock",
];

export function artifactCache(root: string, options: BuildOptions) {
  const controller = createHash("sha256");
  if (options.portable) controller.update("portable-worker-v1\0");
  if (options.frozenWorkerDependencies) {
    controller.update("frozen-worker-dependencies-v1\0");
    for (const file of ["scripts/build-oci-packages", "scripts/package-worker-set.ts"])
      controller.update(file).update(readFileSync(join(root, file)));
  }
  for (const file of controllerFiles)
    controller.update(file).update(readFileSync(join(root, file)));
  const digest = controller.digest("hex");
  // The store key covers the build scripts and the Worker's own fingerprint.
  const storeKey = (key: string) => createHash("sha256").update(digest).update(key).digest("hex");
  const path = (key: string) => join(options.cacheDir!, storeKey(key) + ".json");
  function write(key: string, artifact: Artifact) {
    if (!options.cacheDir) return;
    mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
    const file = path(key);
    writeFileSync(file + ".tmp", JSON.stringify(artifact), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
  return {
    async get(key: string): Promise<Hit | undefined> {
      if (options.cacheDir) {
        try {
          return [JSON.parse(readFileSync(path(key), "utf8")), "cached"];
        } catch {
          // Not cached locally.
        }
      }
      const remote = await options.remote?.get(storeKey(key));
      if (!remote) return undefined;
      write(key, remote);
      return [remote, "from CI"];
    },
    set(key: string, artifact: Artifact) {
      write(key, artifact);
      options.onBuilt?.(storeKey(key), artifact);
    },
  };
}

async function step<T>(
  log: BuildOptions["log"],
  name: string,
  run: () => Promise<readonly [T, string | false]>,
) {
  const started = performance.now();
  log?.(`Building ${name}…`);
  const [result, reused] = await run();
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  log?.(`Built ${name} ${reused ? `(${reused})` : `in ${seconds}s`}`);
  return result;
}

export async function buildWorkers(root: string, options: BuildOptions = {}) {
  if (options.frozenWorkerDependencies && !options.portable)
    throw new Error("Frozen Worker dependencies are only available for portable builds");
  const { config, baseDir } = loadConfig(
    join(root, options.portable ? "config/build.yaml" : "config/portal.yaml"),
  );
  if (!options.portable)
    assertInternalWorkersPrivate(
      config,
      JSON.parse(readFileSync(join(root, "tofu/cloudflare.json"), "utf8")).workers,
    );
  const cloudflare = new CloudflareBuild(root);
  const cache = artifactCache(root, options);
  const artifacts: (readonly [string, Artifact])[] = [];
  const targets: BuildTarget[] = [
    ...config.servers.filter((server) => server.deployment === "managed"),
    ...config.workers,
  ];
  for (const target of targets) {
    const server = options.portable ? portableBuildTarget(target) : target;
    const worker = server.worker;
    if ("runtime" in server && server.runtime === "python") {
      const artifact = await step(options.log, worker.name, () =>
        buildPythonWorker(root, baseDir, server, cache),
      );
      artifacts.push([worker.name, artifact] as const);
      continue;
    }
    const artifact = await step(options.log, worker.name, async () => {
      const source = prepareSource(server, baseDir);
      try {
        const fingerprint = workerFingerprint(source.fingerprint, server);
        // The fingerprint covers the source snapshot and every Worker setting.
        const hit = await cache.get(fingerprint);
        if (hit) return hit;
        source.fingerprint = fingerprint;
        let frozenModules: { worker: string; tooling: string } | undefined;
        if (options.frozenWorkerDependencies) {
          if (server.source.type !== "local") throw new Error("Frozen builds need a local Worker");
          frozenModules = {
            worker: resolve(baseDir, server.source.path, "node_modules"),
            tooling: join(root, "node_modules"),
          };
        }
        const build = prepareBuild(server, source, frozenModules);
        const { bundleDir, manifest, hasAssets } = await cloudflare.buildWorker({
          ...build,
          name: worker.name,
          date: worker.compatibilityDate,
          flags: worker.compatibilityFlags,
          vars: worker.vars,
          services: worker.services,
          r2: worker.r2,
          kv: worker.kv,
          containers: worker.containers,
          fingerprint,
        });
        if (hasAssets) throw new Error("Static Worker assets must be declared in OpenTofu");
        const artifact = workerArtifact(
          worker,
          options.portable ? undefined : fingerprint,
          manifest.mainModule,
          terraformModules(bundleDir, manifest),
        );
        cache.set(fingerprint, artifact);
        return [artifact, false as const] as const;
      } catch (error) {
        // Only surface errors from our build runner that already strip compiler diagnostics.
        const detail =
          error instanceof Error && error.message.startsWith("cf ") ? `: ${error.message}` : "";
        throw new Error(`Unable to build ${server.worker.name} for OpenTofu${detail}`);
      } finally {
        source.cleanup();
      }
    });
    artifacts.push([worker.name, artifact] as const);
  }
  return Object.fromEntries(artifacts);
}

type WorkerSettings = BuildTarget["worker"];
export type Cache = ReturnType<typeof artifactCache>;

function portableBuildTarget<T extends BuildTarget>(target: T): T {
  const { entrypoint, compatibilityDate, compatibilityFlags, durableObjects, containers } =
    target.worker;
  return {
    ...target,
    worker: {
      name: target.id,
      entrypoint,
      compatibilityDate,
      compatibilityFlags,
      path: "/mcp",
      durableObjects,
      containers,
      secrets: {},
    },
  };
}

export function workerArtifact(
  worker: WorkerSettings,
  fingerprint: string | undefined,
  mainModule: string,
  modules: Artifact["modules"],
): Artifact {
  const bindings = [
    // An internal Worker keeps exactly its declared bindings: no fingerprint variable.
    ...Object.entries({
      ...worker.vars,
      ...(fingerprint ? { MCP_DEPLOY_FINGERPRINT: fingerprint } : {}),
    }).map(([name, text]) => ({ name, type: "plain_text", text })),
    ...Object.entries(worker.services ?? {}).map(([name, target]) => ({
      name,
      type: "service",
      service: target.worker,
      environment: "production",
    })),
    ...Object.entries(worker.r2 ?? {}).map(([name, target]) => ({
      name,
      type: "r2_bucket",
      bucket_name: target.bucket,
    })),
    // OpenTofu replaces the namespace title with the ID of the namespace it manages.
    ...Object.entries(worker.kv ?? {}).map(([name, target]) => ({
      name,
      type: "kv_namespace",
      namespace_id: target.namespace,
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  const containers = Object.entries(worker.containers ?? {})
    .map(([binding, target]) => ({
      binding,
      class_name: target.className,
      name: target.name,
      instance_type: target.instanceType,
    }))
    .sort((a, b) => a.binding.localeCompare(b.binding));
  const containerByClass = new Map(containers.map((c) => [c.class_name, c.name]));
  if (containers.length) {
    const main = modules.find((module) => module.name === mainModule);
    if (!main) throw new Error("Missing container Worker entrypoint");
    const { exports } = new Bun.Transpiler({ loader: "js" }).scan(
      Buffer.from(main.content_base64, "base64"),
    );
    for (const name of containerByClass.keys()) {
      if (!exports.includes(name)) throw new Error("Missing container class export");
    }
  }
  const exportClasses = new Set([...(worker.durableObjects ?? []), ...containerByClass.keys()]);
  return {
    main_module: mainModule,
    modules,
    compatibility_date: worker.compatibilityDate,
    compatibility_flags: worker.compatibilityFlags,
    bindings,
    exports: Object.fromEntries(
      [...exportClasses].sort().map((className) => [
        className,
        containerByClass.has(className)
          ? {
              type: "durable-object" as const,
              storage: "sqlite" as const,
              container: containerByClass.get(className)!,
            }
          : { type: "durable-object" as const, storage: "sqlite" as const },
      ]),
    ),
    ...(containers.length ? { containers } : {}),
    secret_names: Object.fromEntries(
      Object.entries(worker.secrets).map(([name, reference]) => [name, reference.env]),
    ),
  };
}

/** Cloudflare's Worker size limit, checked on the uncompressed modules. */
export const WORKER_SIZE_LIMIT = 64 * 1024 * 1024;

export function assertWorkerSize(name: string, modules: Artifact["modules"]) {
  const bytes = modules.reduce(
    (total, module) => total + Buffer.byteLength(module.content_base64, "base64"),
    0,
  );
  if (bytes > WORKER_SIZE_LIMIT)
    throw new Error(
      `${name} is ${(bytes / 1048576).toFixed(1)} MiB uncompressed, over the 64 MiB Worker limit`,
    );
}

/** Committed tree of a path; undefined when it has local changes (then never cached). */
function committedTree(root: string, path: string): string | undefined {
  try {
    const status = execFileSync("git", ["status", "--porcelain", "--", path], {
      cwd: root,
      encoding: "utf8",
    });
    if (status.trim()) return undefined;
    return execFileSync("git", ["rev-parse", "HEAD:" + path], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
}

/** The Wrangler settings pywrangler needs, derived from the Portal config. */
export function pythonWranglerConfig(worker: WorkerSettings): string {
  return (
    JSON.stringify(
      {
        name: worker.name,
        main: worker.entrypoint,
        compatibility_date: worker.compatibilityDate,
        compatibility_flags: worker.compatibilityFlags,
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * A standalone Python Worker builds in its local source directory: prepare.sh
 * fetches pinned sources and syncs the locked Pyodide packages, then
 * build-python-worker.ts writes Build Output. No Access gate is added.
 */
export async function buildPythonWorker(
  root: string,
  baseDir: string,
  server: StandaloneWorker,
  cache: Cache,
): Promise<readonly [Artifact, string | false]> {
  const { worker } = server;
  if (server.source.type !== "local")
    throw new Error(`${worker.name}: Python Workers build from a local source`);
  const dir = join(baseDir, server.source.path);
  const relativeDir = relative(root, dir);
  if (relativeDir.startsWith(".."))
    throw new Error(`${worker.name}: source outside the repository`);
  const tree = committedTree(root, relativeDir);
  const fingerprint = createHash("sha256")
    .update(tree ?? "uncommitted")
    .update(JSON.stringify({ worker, runtime: server.runtime }))
    .digest("hex");
  const hit = tree ? await cache.get("python:" + fingerprint) : undefined;
  if (hit) return hit;
  const entry = worker.entrypoint.replace(/^src\//, "");
  const options = { timeout: 600_000, stdio: "pipe" as const };
  try {
    // pywrangler reads the Worker settings from a Wrangler file. Generate it from
    // config/portal.yaml (git-ignored) unless the directory commits its own.
    if (!existsSync(join(dir, "wrangler.toml")) && !existsSync(join(dir, "wrangler.jsonc")))
      writeFileSync(join(dir, "wrangler.jsonc"), pythonWranglerConfig(worker));
    if (existsSync(join(dir, "prepare.sh")))
      execFileSync("sh", ["prepare.sh"], { ...options, cwd: dir });
    execFileSync(
      "bun",
      [
        "scripts/build-python-worker.ts",
        relativeDir,
        worker.name,
        entry,
        worker.compatibilityDate,
        worker.compatibilityFlags.join(","),
      ],
      { ...options, cwd: root },
    );
  } catch {
    // Build output can contain secrets; report only which Worker failed.
    throw new Error(`Unable to build the Python Worker ${worker.name} for OpenTofu`);
  }
  const {
    workers: { default: output },
  } = await readBuildOutput(dir);
  if (
    !output.config.manifest ||
    !output.bundleDir ||
    output.assetsDir ||
    output.config.name !== worker.name
  )
    throw new Error(`Invalid Build Output for ${worker.name}`);
  const modules = terraformModules(output.bundleDir, output.config.manifest);
  assertWorkerSize(worker.name, modules);
  const artifact = workerArtifact(
    worker,
    server.auth.type === "internal" ? undefined : fingerprint,
    output.config.manifest.mainModule,
    modules,
  );
  if (tree) cache.set("python:" + fingerprint, artifact);
  return [artifact, false as const] as const;
}

type WorkerOutput = Awaited<ReturnType<typeof readBuildOutput>>["workers"]["default"];
type Manifest = NonNullable<WorkerOutput["config"]["manifest"]>;

export const contentTypes: Partial<Record<Manifest["modules"][string]["type"], string>> = {
  esm: "application/javascript+module",
  python: "text/x-python",
  data: "application/octet-stream",
  // A precompiled WebAssembly module; Workers cannot compile WASM from bytes at runtime.
  wasm: "application/wasm",
};

function terraformModules(bundleDir: string, manifest: Manifest) {
  return Object.entries(manifest.modules)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([name, module]) => {
      if (module.type === "sourcemap") return [];
      const contentType = contentTypes[module.type];
      if (!contentType) throw new Error(`Unsupported Worker module type ${module.type}`);
      return [
        {
          name,
          content_type: contentType,
          content_base64: readFileSync(resolveWithin(bundleDir, name)).toString("base64"),
        },
      ];
    });
}
