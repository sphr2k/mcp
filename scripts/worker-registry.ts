/**
 * Prebuilt Worker artifacts in GHCR. CI pushes one OCI artifact per build-store
 * key with ORAS; plans pull it over the registry HTTP API instead of building.
 * Artifacts hold code and binding names only, never secret values.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Artifact } from "./build-workers";

export const repository = "sphr2k/mcp-gateway/worker-releases";
// The release JSON, zstd-compressed (base64 modules shrink to roughly a fifth).
export const mediaType = "application/vnd.mcp-gateway.worker-release.v1+json+zstd";
const registry = "https://ghcr.io";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A GitHub token that can read packages: CI's token, or the local gh login. */
export function githubToken(): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    return undefined;
  }
}

/** Reads artifacts by key; a missing or unreadable one is a miss, never an error. */
export function ghcrStore(token: string, fetcher: Fetch = (url, init) => fetch(url, init)) {
  let bearer: Promise<string | undefined> | undefined;
  async function registryToken() {
    const response = await fetcher(
      `${registry}/token?service=ghcr.io&scope=repository:${repository}:pull`,
      { headers: { authorization: "Basic " + btoa("token:" + token) } },
    );
    if (!response.ok) return undefined;
    const { token: value } = (await response.json()) as { token?: unknown };
    return typeof value === "string" ? value : undefined;
  }
  return {
    async get(key: string): Promise<Artifact | undefined> {
      if (!/^[a-f0-9]{64}$/.test(key)) return undefined;
      try {
        bearer ??= registryToken();
        const auth = await bearer;
        if (!auth) return undefined;
        const headers = { authorization: "Bearer " + auth };
        const manifest = await fetcher(`${registry}/v2/${repository}/manifests/${key}`, {
          headers: { ...headers, accept: "application/vnd.oci.image.manifest.v1+json" },
        });
        if (!manifest.ok) return undefined;
        const { layers } = (await manifest.json()) as {
          layers?: { mediaType?: string; digest?: string }[];
        };
        const layer = layers?.find((entry) => entry.mediaType === mediaType);
        if (!layer?.digest?.startsWith("sha256:")) return undefined;
        const blob = await fetcher(`${registry}/v2/${repository}/blobs/${layer.digest}`, {
          headers,
        });
        if (!blob.ok) return undefined;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        // The manifest names the content; refuse anything that does not hash to it.
        if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== layer.digest)
          return undefined;
        return JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(bytes))) as Artifact;
      } catch {
        return undefined;
      }
    },
  };
}
