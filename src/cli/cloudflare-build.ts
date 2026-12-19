import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execa, type Options as ExecaOptions } from "execa";
import { readBuildOutput } from "@cloudflare/build-output-utils";

type WorkerDeploy = {
  root: string;
  entrypoint: string;
  name: string;
  date: string;
  flags: string[];
  vars?: Record<string, string>;
  services?: Record<string, { worker: string }>;
  r2?: Record<string, { bucket: string }>;
  kv?: Record<string, { namespace: string }>;
  containers?: Record<
    string,
    { name: string; className: string; dockerfile: string; instanceType: string }
  >;
  prebuilt?: boolean;
  fingerprint: string;
};
type Runner = (binary: string, args: string[], options: ExecaOptions) => Promise<unknown>;

/** Only Worker bundling and local builds invoke cf. */
export class CloudflareBuild {
  constructor(
    private readonly projectRoot: string,
    private readonly profile = process.env.CF_MCP_PROFILE,
    private readonly run: Runner = async (bin, args, options) => {
      await execa(bin, args, options);
    },
    private readonly inspect: typeof readBuildOutput = readBuildOutput,
  ) {}

  private async cf(args: string[], cwd: string): Promise<void> {
    try {
      await this.run(
        resolve(this.projectRoot, "node_modules/.bin/cf"),
        [...args, ...(this.profile ? ["--profile", this.profile] : [])],
        { cwd, timeout: 120_000, maxBuffer: 24 * 1024 * 1024 },
      );
    } catch (error: unknown) {
      // Never return stderr/stdout; compiler diagnostics might include secrets.
      const code =
        typeof error === "object" && error !== null && "exitCode" in error
          ? String(error.exitCode)
          : "unknown";
      throw new Error(`cf ${args[0]} failed (exit ${code}); inspect the CLI in a trusted terminal`);
    }
  }

  async deployWorker(args: WorkerDeploy): Promise<void> {
    await this.buildWorker(args);
    await this.cf(["deploy", "--prebuilt", "--mode", "production"], args.root);
  }

  async buildWorker({
    root,
    entrypoint,
    name,
    date,
    flags,
    vars,
    services,
    r2,
    kv,
    containers,
    prebuilt,
    fingerprint,
  }: WorkerDeploy) {
    if (!prebuilt) {
      const config = {
        name,
        entrypoint: "./" + entrypoint,
        compatibilityDate: date,
        compatibilityFlags: flags,
        workersDev: true,
        observability: { enabled: true },
        env: {
          ...Object.fromEntries(
            Object.entries({ ...vars, MCP_DEPLOY_FINGERPRINT: fingerprint }).map(([key, value]) => [
              key,
              { type: "text", value },
            ]),
          ),
          ...Object.fromEntries(
            Object.entries(services ?? {}).map(([key, target]) => [
              key,
              { type: "worker", worker: target.worker },
            ]),
          ),
          ...Object.fromEntries(
            Object.entries(r2 ?? {}).map(([key, target]) => [
              key,
              { type: "r2", name: target.bucket },
            ]),
          ),
          ...Object.fromEntries(Object.keys(kv ?? {}).map((key) => [key, { type: "kv" }])),
          ...Object.fromEntries(
            Object.entries(containers ?? {}).map(([key, target]) => [
              key,
              { type: "durable-object", worker: name, exportName: target.className },
            ]),
          ),
        },
      };
      const containerList = Object.values(containers ?? {});
      if (containerList.length) {
        // Same shape as scripts/dev-config.ts: defineContainer per binding, DO-class
        // export carrying the container, and the top-level containers array so
        // `cf build` records both in Build Output.
        const defs = containerList
          .map(
            (c, i) =>
              `const c${i} = defineContainer(${JSON.stringify({
                name: c.name,
                image: { dockerfile: "./" + c.dockerfile },
                instanceType: c.instanceType,
              })});`,
          )
          .join("\n");
        const exportEntries = containerList
          .map(
            (c, i) =>
              `    ${JSON.stringify(c.className)}: exports.durableObject({ storage: "sqlite", container: c${i} })`,
          )
          .join(",\n");
        const refs = containerList.map((_, i) => `c${i}`).join(", ");
        writeFileSync(
          join(root, "cloudflare.config.ts"),
          `import { defineConfig, defineContainer, exports } from "cf/config";\n${defs}\n` +
            `export default defineConfig({\n  containers: [${refs}],\n  worker: {${JSON.stringify(config, null, 2).slice(1, -1)},\n  "exports": {\n${exportEntries}\n  }\n}\n});\n`,
        );
      } else {
        writeFileSync(
          join(root, "cloudflare.config.ts"),
          `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: ${JSON.stringify(config)} });\n`,
        );
      }
      writeFileSync(
        join(root, "vite.config.ts"),
        'import { cloudflare } from "@cloudflare/vite-plugin";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [cloudflare()] });\n',
      );
      await this.cf(["build"], root);
    }
    // Inspect the actual prebuilt artifact, not cf's human-readable log output.
    const output = await this.inspect(root);
    const worker = output.workers.default;
    if (!worker?.config?.manifest?.mainModule || !worker.bundleDir)
      throw new Error(`Invalid Cloudflare Build Output for ${name}`);
    if (worker.config.name !== name)
      throw new Error(`Cloudflare Build Output names ${worker.config.name}, expected ${name}`);
    const fingerprintBinding = worker.config.env?.MCP_DEPLOY_FINGERPRINT;
    if (fingerprintBinding?.type !== "text" || fingerprintBinding.value !== fingerprint)
      throw new Error(
        `Cloudflare Build Output fingerprint differs from desired revision for ${name}`,
      );
    return {
      bundleDir: worker.bundleDir,
      manifest: worker.config.manifest,
      hasAssets: !!worker.assetsDir,
    };
  }
}
