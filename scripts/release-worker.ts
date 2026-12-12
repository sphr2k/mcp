/**
 * Releases one Worker through the Cloudflare API, called by OpenTofu's
 * `terraform_data.release`. OpenTofu tracks only the release digest, so a
 * refresh never reads Worker modules back from Cloudflare.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Cloudflare from "cloudflare";

export interface Release {
  main_module: string;
  modules: { name: string; content_type: string; content_base64: string }[];
  compatibility_date: string;
  compatibility_flags: string[];
  exports?: Record<string, { type: string; storage: string }>;
}

function digestOf(release: Release): string {
  const { main_module, modules, compatibility_date, compatibility_flags, exports } = release;
  return createHash("sha256")
    .update(
      JSON.stringify({ main_module, modules, compatibility_date, compatibility_flags, exports }),
    )
    .digest("hex");
}

/** Stores the code of a build, content-addressed, and returns its digest. */
export function storeRelease(dir: string, release: Release): string {
  const { main_module, modules, compatibility_date, compatibility_flags, exports } = release;
  const stored: Release = { main_module, modules, compatibility_date, compatibility_flags };
  if (exports && Object.keys(exports).length) stored.exports = exports;
  const digest = digestOf(stored);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, digest + ".json");
  writeFileSync(file + ".tmp", JSON.stringify(stored), { mode: 0o600 });
  renameSync(file + ".tmp", file);
  return digest;
}

export function loadRelease(dir: string, digest: string): Release {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid release digest");
  let release: Release;
  try {
    release = JSON.parse(readFileSync(join(dir, digest + ".json"), "utf8"));
  } catch {
    throw new Error(
      "Release " + digest + " is not in the local store; run bun run tofu plan again",
    );
  }
  if (digestOf(release) !== digest)
    throw new Error("Release " + digest + " does not match its digest");
  return release;
}

type Binding = Record<string, unknown>;

interface Api {
  createVersion(workerId: string, params: Record<string, unknown>): Promise<{ id: string }>;
  deploy(scriptName: string, versionId: string, digest: string): Promise<unknown>;
}

/** Uploads the release with its bindings as a new version, then sends all traffic to it. */
export async function releaseWorker(
  api: Api,
  input: {
    workerName: string;
    workerId: string;
    digest: string;
    release: Release;
    bindings: Binding[];
  },
): Promise<string> {
  const { release } = input;
  const version = await api.createVersion(input.workerId, {
    main_module: release.main_module,
    modules: release.modules,
    compatibility_date: release.compatibility_date,
    compatibility_flags: release.compatibility_flags,
    ...(release.exports ? { exports: release.exports } : {}),
    // OpenTofu fills absent optional attributes with null; the API rejects them.
    bindings: input.bindings.map((binding) =>
      Object.fromEntries(Object.entries(binding).filter(([, value]) => value !== null)),
    ),
    annotations: { "workers/message": "mcp-gateway release " + input.digest.slice(0, 12) },
  });
  await api.deploy(input.workerName, version.id, input.digest);
  return version.id;
}

function cloudflareApi(accountId: string): Api {
  const client = new Cloudflare({ apiToken: process.env.CLOUDFLARE_API_TOKEN });
  return {
    async createVersion(workerId, params) {
      return client.workers.beta.workers.versions.create(workerId, {
        account_id: accountId,
        ...params,
      } as Parameters<typeof client.workers.beta.workers.versions.create>[1]);
    },
    deploy(scriptName, versionId, digest) {
      return client.workers.scripts.deployments.create(scriptName, {
        account_id: accountId,
        strategy: "percentage",
        versions: [{ percentage: 100, version_id: versionId }],
        annotations: { "workers/message": "mcp-gateway release " + digest.slice(0, 12) },
      });
    },
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name);
  return value;
}

if (import.meta.main) {
  try {
    const workerName = required("MCP_WORKER_NAME");
    const digest = required("MCP_RELEASE_DIGEST");
    const versionId = await releaseWorker(cloudflareApi(required("MCP_ACCOUNT_ID")), {
      workerName,
      workerId: required("MCP_WORKER_ID"),
      digest,
      release: loadRelease(required("MCP_WORKER_RELEASES"), digest),
      bindings: JSON.parse(required("MCP_WORKER_BINDINGS")),
    });
    console.error(`Released ${workerName} as version ${versionId}`);
  } catch (error) {
    // Never print request details: the bindings carry secret values.
    const status =
      error instanceof Cloudflare.APIError ? ` (HTTP ${error.status ?? "unknown"})` : "";
    const message =
      error instanceof Cloudflare.APIError
        ? "Cloudflare rejected the release"
        : error instanceof Error
          ? error.message
          : "Release failed";
    console.error(message + status);
    process.exitCode = 1;
  }
}
