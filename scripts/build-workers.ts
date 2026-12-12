import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { CloudflareBuild } from "../src/cli/cloudflare-build";
import { type BuildTarget, loadConfig, resolveWithin } from "../src/cli/config";
import { prepareBuild } from "../src/cli/reconcile";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";

export async function buildWorkers(root: string) {
  const { config, baseDir } = loadConfig(join(root, "config/portal.yaml"));
  const cloudflare = new CloudflareBuild(root);
  const artifacts = [];
  const targets: BuildTarget[] = [
    ...config.servers.filter((server) => server.deployment === "managed"),
    ...config.workers,
  ];
  for (const server of targets) {
    const source = prepareSource(server, baseDir);
    try {
      const worker = server.worker;
      const fingerprint = workerFingerprint(source.fingerprint, server);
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

      artifacts.push([
        worker.name,
        {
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
        },
      ] as const);
    } catch (error) {
      // Only surface errors from our build runner that already strip compiler diagnostics.
      const detail =
        error instanceof Error && error.message.startsWith("cf ") ? `: ${error.message}` : "";
      throw new Error(`Unable to build ${server.worker.name} for OpenTofu${detail}`);
    } finally {
      source.cleanup();
    }
  }
  return { ...Object.fromEntries(artifacts), "mcp-offers-python": await buildOffersRuntime(root) };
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

async function buildOffersRuntime(root: string) {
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
