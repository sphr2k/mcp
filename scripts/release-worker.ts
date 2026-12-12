/**
 * Releases one Worker through the Cloudflare API, called by OpenTofu's
 * `terraform_data.release`. OpenTofu tracks only the release digest, so a
 * refresh never reads Worker modules back from Cloudflare.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Cloudflare, { toFile } from "cloudflare";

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
  /** Multipart upload with raw module bytes, for releases too large for a JSON body. */
  uploadVersion(
    scriptName: string,
    metadata: Record<string, unknown>,
    modules: Release["modules"],
  ): Promise<{ id: string }>;
  deploy(scriptName: string, versionId: string, digest: string): Promise<unknown>;
}

/**
 * The JSON version API carries modules base64-encoded; above this raw size the
 * request exceeds Cloudflare's body limit ("multipart: message too large").
 */
export const JSON_UPLOAD_LIMIT = 32 * 1024 * 1024;

function rawSize(modules: Release["modules"]): number {
  return modules.reduce(
    (total, module) => total + Buffer.byteLength(module.content_base64, "base64"),
    0,
  );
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
  const metadata = {
    main_module: release.main_module,
    compatibility_date: release.compatibility_date,
    compatibility_flags: release.compatibility_flags,
    ...(release.exports ? { exports: release.exports } : {}),
    // OpenTofu fills absent optional attributes with null; the API rejects them.
    bindings: input.bindings.map((binding) =>
      Object.fromEntries(Object.entries(binding).filter(([, value]) => value !== null)),
    ),
    annotations: { "workers/message": "mcp-gateway release " + input.digest.slice(0, 12) },
  };
  const version =
    rawSize(release.modules) > JSON_UPLOAD_LIMIT
      ? await api.uploadVersion(input.workerName, metadata, release.modules)
      : await api.createVersion(input.workerId, { ...metadata, modules: release.modules });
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
    async uploadVersion(scriptName, metadata, modules) {
      const files = await Promise.all(
        modules.map((module) =>
          toFile(Buffer.from(module.content_base64, "base64"), module.name, {
            type: module.content_type,
          }),
        ),
      );
      const version = await client.workers.scripts.versions.create(scriptName, {
        account_id: accountId,
        metadata,
        files,
      } as unknown as Parameters<typeof client.workers.scripts.versions.create>[1]);
      if (!version.id) throw new Error("Cloudflare returned no version ID");
      return { id: version.id };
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

/** Cloudflare's error codes and messages, with every binding value redacted. */
export function describeApiError(error: unknown, bindings: Binding[]): string {
  if (!(error instanceof Cloudflare.APIError)) return "";
  const secrets = bindings
    .map((binding) => binding.text)
    .filter((text): text is string => typeof text === "string" && text.length >= 4);
  const redact = (text: string) =>
    secrets.reduce((result, secret) => result.split(secret).join("[redacted]"), text);
  const details = (error.errors ?? [])
    .map((entry) => `${entry.code ?? "?"}: ${redact(String(entry.message ?? ""))}`)
    .join("; ");
  return details ? ": " + details : "";
}

if (import.meta.main) {
  let bindings: Binding[] = [];
  try {
    const workerName = required("MCP_WORKER_NAME");
    const digest = required("MCP_RELEASE_DIGEST");
    bindings = JSON.parse(required("MCP_WORKER_BINDINGS"));
    const versionId = await releaseWorker(cloudflareApi(required("MCP_ACCOUNT_ID")), {
      workerName,
      workerId: required("MCP_WORKER_ID"),
      digest,
      release: loadRelease(required("MCP_WORKER_RELEASES"), digest),
      bindings,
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
    console.error(message + status + describeApiError(error, bindings));
    process.exitCode = 1;
  }
}
