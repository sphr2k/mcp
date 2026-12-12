import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ghcrStore, mediaType, repository } from "../scripts/worker-registry";

const key = "a".repeat(64);
const artifact = { main_module: "index.js", modules: [], bindings: [], secret_names: {} };
const bytes = Bun.zstdCompressSync(JSON.stringify(artifact));
const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");

function registry(blob: Uint8Array = bytes, layerDigest = digest) {
  const seen: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    seen.push(url);
    const auth = new Headers(init?.headers).get("authorization");
    if (url.startsWith("https://ghcr.io/token?")) {
      expect(url).toContain(`repository:${repository}:pull`);
      expect(auth).toBe("Basic " + btoa("token:gh-token"));
      return Response.json({ token: "registry-token" });
    }
    expect(auth).toBe("Bearer registry-token");
    if (url.endsWith(`/manifests/${key}`))
      return Response.json({ layers: [{ mediaType, digest: layerDigest }] });
    if (url.endsWith(`/blobs/${layerDigest}`)) return new Response(Buffer.from(blob));
    return new Response(null, { status: 404 });
  };
  return { fetcher, seen };
}

test("an artifact is pulled by key and checked against its digest", async () => {
  const { fetcher, seen } = registry();
  const store = ghcrStore("gh-token", fetcher);
  expect(await store.get(key)).toEqual(artifact as never);
  expect(await store.get("b".repeat(64))).toBeUndefined();
  // One registry token serves every lookup in a run.
  expect(seen.filter((url) => url.includes("/token?"))).toHaveLength(1);
});

test("tampered, malformed or unknown artifacts are a miss, not an error", async () => {
  const tampered = registry(Bun.zstdCompressSync('{"main_module":"evil.js"}'));
  expect(await ghcrStore("gh-token", tampered.fetcher).get(key)).toBeUndefined();
  const unsafe = registry(bytes, "md5:abc");
  expect(await ghcrStore("gh-token", unsafe.fetcher).get(key)).toBeUndefined();
  expect(await ghcrStore("gh-token", registry().fetcher).get("../escape")).toBeUndefined();
  const offline = ghcrStore("gh-token", async () => {
    throw new Error("offline");
  });
  expect(await offline.get(key)).toBeUndefined();
});
