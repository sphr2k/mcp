import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { z } from "zod";
import { cloudflareCredentials } from "../src/cli/cloudflare-auth";
import { buildWorkers } from "./build-workers";
import { ghcrStore, githubToken } from "./worker-registry";
import { storeRelease } from "./release-worker";

const gatewaySchema = z.object({
  account_id: z.string().regex(/^[a-f0-9]{32}$/),
  servers: z.record(
    z.string(),
    z.object({
      credential_bearer: z.string().optional(),
      credential_headers: z.record(z.string(), z.string()).optional(),
    }),
  ),
});

const optionsWithValues = new Set([
  "backup",
  "deprecation",
  "exclude",
  "exclude-file",
  "generate-config-out",
  "lock-timeout",
  "parallelism",
  "replace",
  "state",
  "state-out",
  "target",
  "target-file",
  "var",
  "var-file",
]);

export function needsWorkerArtifacts([command, ...args]: string[]): boolean {
  if (args.some((arg) => ["-h", "-help", "--help"].includes(arg))) return false;
  if (command === "plan") return true;
  if (command !== "apply") return false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return index === args.length - 1;
    if (!arg.startsWith("-") || arg === "-") return false;
    if (optionsWithValues.has(arg.replace(/^-{1,2}/, ""))) index++;
  }
  return true;
}

async function run(): Promise<number> {
  const args = Bun.argv.slice(2);
  if (!args.length) throw new Error("Usage: bun scripts/tofu.ts <OpenTofu arguments>");

  const root = resolve(import.meta.dir, "..");
  const tofuDir = join(root, "tofu");
  const stateDir = join(
    process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
    "mcp-gateway",
  );
  const overlay = join(stateDir, "cloudflare-overlay/tofu.tfrc");
  // A saved plan names release digests; apply reads their code from here.
  const releaseStore = join(stateDir, "worker-releases");
  if (!existsSync(overlay))
    throw new Error("Install the Gateway Cloudflare provider overlay first");

  const gateway = gatewaySchema.parse(
    JSON.parse(readFileSync(join(tofuDir, "cloudflare.json"), "utf8")),
  );
  console.error("Checking Cloudflare and Doppler logins…");
  const cloudflare = await cloudflareCredentials(root);
  if (cloudflare.accountId !== gateway.account_id)
    throw new Error("Cloudflare login does not match the Gateway account");

  const dopplerConfig = process.env.DOPPLER_CONFIG_DIR || join(stateDir, "doppler");
  const dopplerScope = join(stateDir, "tofu-prd");
  const login = await execa(
    "doppler",
    [
      "--config-dir",
      dopplerConfig,
      "configure",
      "get",
      "token",
      "--plain",
      "--scope",
      dopplerScope,
    ],
    { reject: false, stderr: "ignore" },
  );
  if (login.exitCode !== 0 || !login.stdout.startsWith("dp."))
    throw new Error("Doppler login for the local Gateway OpenTofu directory is unavailable");

  const upstreams = Object.entries(gateway.servers)
    .filter(([, server]) => server.credential_bearer || server.credential_headers)
    .map(([id]) => id);

  if (!needsWorkerArtifacts(args)) return runTofu(args);
  const artifactsDir = mkdtempSync(join(tmpdir(), "mcp-tofu-artifacts-"));
  try {
    const artifactFile = join(artifactsDir, "workers.tfvars.json");
    // MCP_TOFU_REBUILD=1 ignores cached Worker builds.
    const worker_artifacts = await buildWorkers(root, {
      cacheDir: process.env.MCP_TOFU_REBUILD ? undefined : join(stateDir, "worker-artifacts"),
      // Artifacts CI built from main; MCP_TOFU_REMOTE=0 builds everything locally.
      remote: remoteStore(),
      log: (line) => console.error(line),
    });
    // Only digests and binding settings enter OpenTofu; the code stays in the release store.
    const worker_releases = Object.fromEntries(
      Object.entries(worker_artifacts).map(([name, { bindings, secret_names, ...release }]) => [
        name,
        { digest: storeRelease(releaseStore, release), bindings, secret_names },
      ]),
    );
    writeFileSync(artifactFile, JSON.stringify({ worker_releases }), { mode: 0o600 });
    return await runTofu([args[0], "-var-file=" + artifactFile, ...args.slice(1)]);
  } finally {
    rmSync(artifactsDir, { recursive: true, force: true });
  }

  async function runTofu(tofuArgs: string[]): Promise<number> {
    const result = await execa(
      "doppler",
      [
        "--config-dir",
        dopplerConfig,
        "run",
        "--project",
        "mcp-gateway",
        "--config",
        "ops",
        "--scope",
        dopplerScope,
        "--only-secrets",
        "AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY",
        "--no-fallback",
        "--",
        "tofu",
        ...tofuArgs,
      ],
      {
        cwd: tofuDir,
        stdio: "inherit",
        reject: false,
        env: {
          AWS_DEFAULT_REGION: "auto",
          AWS_EC2_METADATA_DISABLED: "true",
          AWS_PROFILE: undefined,
          AWS_DEFAULT_PROFILE: undefined,
          AWS_SESSION_TOKEN: undefined,
          AWS_SECURITY_TOKEN: undefined,
          CLOUDFLARE_API_TOKEN: cloudflare.apiToken,
          DOPPLER_TOKEN: login.stdout,
          TF_CLI_CONFIG_FILE: overlay,
          TF_WORKSPACE: "default",
          TF_VAR_adopt_portal_and_tokens: "true",
          TF_VAR_credential_upstreams: JSON.stringify(upstreams),
          MCP_WORKER_RELEASES: releaseStore,
        },
      },
    );
    return result.exitCode ?? 1;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Cannot start Gateway OpenTofu");
    process.exitCode = 1;
  }
}

function remoteStore() {
  if (process.env.MCP_TOFU_REBUILD || process.env.MCP_TOFU_REMOTE === "0") return undefined;
  const token = githubToken();
  return token ? ghcrStore(token) : undefined;
}
