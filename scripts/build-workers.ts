import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { CloudflareBuild } from "../src/cli/cloudflare-build";
import { type BuildTarget, loadConfig, resolveWithin } from "../src/cli/config";
import { prepareBuild } from "../src/cli/reconcile";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";

type Artifact = {
  main_module: string;
  modules: { name: string; content_type: string; content_base64: string }[];
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Record<string, string>[];
  exports?: Record<string, { type: string; storage: string }>;
  secret_names: Record<string, string>;
};

export interface BuildOptions {
  /** Reuse artifacts whose inputs are unchanged. Omit to always build. */
  cacheDir?: string;
  /** Progress lines without build output, which may contain secrets. */
  log?: (line: string) => void;
}

// Files that shape every build; a change invalidates all cached artifacts.
const controllerFiles = [
  "scripts/build-workers.ts",
  "scripts/build-python-worker.ts",
  "scripts/sync-python-upstreams.ts",
  "src/cli/cloudflare-build.ts",
  "src/cli/reconcile.ts",
  "src/cli/source.ts",
  "src/cli/worker-fingerprint.ts",
  "package.json",
  "bun.lock",
];

function artifactCache(root: string, options: BuildOptions) {
  const controller = createHash("sha256");
  for (const file of controllerFiles)
    controller.update(file).update(readFileSync(join(root, file)));
  const digest = controller.digest("hex");
  const path = (key: string) =>
    join(
      options.cacheDir!,
      createHash("sha256").update(digest).update(key).digest("hex") + ".json",
    );
  return {
    get(key: string): Artifact | undefined {
      if (!options.cacheDir) return undefined;
      try {
        return JSON.parse(readFileSync(path(key), "utf8"));
      } catch {
        return undefined;
      }
    },
    set(key: string, artifact: Artifact) {
      if (!options.cacheDir) return;
      mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
      const file = path(key);
      writeFileSync(file + ".tmp", JSON.stringify(artifact), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    },
  };
}

async function step<T>(log: BuildOptions["log"], name: string, run: () => Promise<[T, boolean]>) {
  const started = performance.now();
  log?.(`Building ${name}…`);
  const [result, cached] = await run();
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  log?.(`Built ${name} ${cached ? "(cached)" : `in ${seconds}s`}`);
  return result;
}

export async function buildWorkers(root: string, options: BuildOptions = {}) {
  const { config, baseDir } = loadConfig(join(root, "config/portal.yaml"));
  const cloudflare = new CloudflareBuild(root);
  const cache = artifactCache(root, options);
  const artifacts: (readonly [string, Artifact])[] = [];
  const targets: BuildTarget[] = [
    ...config.servers.filter((server) => server.deployment === "managed"),
    ...config.workers,
  ];
  for (const server of targets) {
    const worker = server.worker;
    const artifact = await step(options.log, worker.name, async () => {
      const source = prepareSource(server, baseDir);
      try {
        const fingerprint = workerFingerprint(source.fingerprint, server);
        // The fingerprint covers the source snapshot and every Worker setting.
        const cached = cache.get(fingerprint);
        if (cached) return [cached, true] as const;
        source.fingerprint = fingerprint;
        const build = prepareBuild(server, source);
        const { bundleDir, manifest, hasAssets } = await cloudflare.buildWorker({
          ...build,
          name: worker.name,
          date: worker.compatibilityDate,
          flags: worker.compatibilityFlags,
          vars: worker.vars,
          services: worker.services,
          r2: worker.r2,
          fingerprint,
        });
        if (hasAssets) throw new Error("Static Worker assets must be declared in OpenTofu");
        const modules = terraformModules(bundleDir, manifest);
        const bindings = [
          ...Object.entries({ ...worker.vars, MCP_DEPLOY_FINGERPRINT: fingerprint }).map(
            ([name, text]) => ({ name, type: "plain_text", text }),
          ),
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

        const artifact: Artifact = {
          main_module: manifest.mainModule,
          modules,
          compatibility_date: worker.compatibilityDate,
          compatibility_flags: worker.compatibilityFlags,
          bindings,
          exports: Object.fromEntries(
            [...new Set(worker.durableObjects ?? [])].map((className) => [
              className,
              { type: "durable-object", storage: "sqlite" },
            ]),
          ),
          secret_names: Object.fromEntries(
            Object.entries(worker.secrets).map(([name, reference]) => [name, reference.env]),
          ),
        };
        cache.set(fingerprint, artifact);
        return [artifact, false] as const;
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
  const offers = await step(options.log, "mcp-offers-python", async () => {
    const key = offersRuntimeKey(root);
    const cached = key ? cache.get(key) : undefined;
    if (cached) return [cached, true] as const;
    const artifact = await buildOffersRuntime(root);
    if (key) cache.set(key, artifact);
    return [artifact, false] as const;
  });
  return { ...Object.fromEntries(artifacts), "mcp-offers-python": offers };
}

/**
 * The committed tree of the Python runtime, including its submodule Gitlinks.
 * A dirty or untracked change makes the runtime uncacheable.
 */
function offersRuntimeKey(root: string): string | undefined {
  const path = "workers/offers-python";
  try {
    const status = execFileSync("git", ["status", "--porcelain", "--", path], {
      cwd: root,
      encoding: "utf8",
    });
    if (status.trim()) return undefined;
    const tree = execFileSync("git", ["rev-parse", "HEAD:" + path], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    return "offers-python:" + tree;
  } catch {
    return undefined;
  }
}

type WorkerOutput = Awaited<ReturnType<typeof readBuildOutput>>["workers"]["default"];
type Manifest = NonNullable<WorkerOutput["config"]["manifest"]>;

const contentTypes: Partial<Record<Manifest["modules"][string]["type"], string>> = {
  esm: "application/javascript+module",
  python: "text/x-python",
  data: "application/octet-stream",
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

async function buildOffersRuntime(root: string): Promise<Artifact> {
  const relativePath = "workers/offers-python";
  const runtime = join(root, relativePath);
  const options = { timeout: 120_000, stdio: "pipe" as const };
  try {
    execFileSync("bun", ["scripts/sync-python-upstreams.ts"], { ...options, cwd: root });
    execFileSync("uv", ["run", "--locked", "pywrangler", "sync"], { ...options, cwd: runtime });
    execFileSync("bun", ["scripts/build-python-worker.ts", relativePath], {
      ...options,
      cwd: root,
    });
  } catch {
    throw new Error("Unable to prepare the pinned Offers Python runtime for OpenTofu");
  }
  const {
    workers: { default: worker },
  } = await readBuildOutput(runtime);
  const { name, manifest, compatibilityDate, compatibilityFlags } = worker.config;
  if (
    name !== "mcp-offers-python" ||
    !manifest ||
    !worker.bundleDir ||
    !compatibilityDate ||
    worker.assetsDir
  )
    throw new Error("Invalid Build Output for the private Offers runtime");

  return {
    main_module: manifest.mainModule,
    modules: terraformModules(worker.bundleDir, manifest),
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlags ?? [],
    bindings: [],
    secret_names: {},
  };
}
