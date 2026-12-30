// Writes the pinned station index as one asset per tile: assets/tiles/<lat>/<lon>.json.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import pin from "./stations-pin.json" with { type: "json" };
import { tileDegrees } from "./src/stations";

const registry = "ghcr.io";

/** Reads content from the public registry and checks its digest. */
async function read(repository: string, kind: "manifests" | "blobs", digest: string) {
  const login = await fetch(`https://${registry}/token?scope=repository:${repository}:pull`);
  const { token } = z.object({ token: z.string() }).parse(await login.json());
  const response = await fetch(`https://${registry}/v2/${repository}/${kind}/${digest}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.oci.image.manifest.v1+json",
    },
  });
  if (!response.ok) throw new Error(`${repository}@${digest}: HTTP ${response.status}`);
  const content = await response.bytes();
  const actual = `sha256:${new Bun.CryptoHasher("sha256").update(content).digest("hex")}`;
  if (actual !== digest) throw new Error(`${repository}: expected ${digest}, got ${actual}`);
  return content;
}
const json = (content: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(content));

/** Reads the only layer of an artifact. */
async function layer(reference: string) {
  const match = /^ghcr\.io\/([^:@]+)(?::[^@]+)?@(sha256:[a-f0-9]{64})$/.exec(reference);
  if (!match) throw new Error(`not pinned by digest: ${reference}`);
  const manifest = z
    .object({ layers: z.tuple([z.object({ digest: z.string() })]) })
    .parse(json(await read(match[1], "manifests", match[2])));
  return read(match[1], "blobs", manifest.layers[0].digest);
}

const record = z
  .object({
    artifacts: z.object({
      "stations-index": z.object({ repository: z.string(), digest: z.string() }),
    }),
  })
  .parse(json(await layer(pin.artifact)));
const { repository, digest } = record.artifacts["stations-index"];
const files = await new Bun.Archive(await layer(`${repository}@${digest}`)).files();
const [indexFile, pack] = [files.get("index.json"), files.get("pack.bin")];
if (!indexFile || !pack) throw new Error("the station index lacks index.json or pack.bin");
// The contract is in pipelines/stations/stations/tiles.py.
const index = z
  .object({
    format: z.literal("stations-pack/v1"),
    build: z.string(),
    tileDegrees: z.literal(tileDegrees),
    tiles: z.record(z.string().regex(/^-?\d+\/-?\d+$/), z.tuple([z.number(), z.number()])),
  })
  .parse(JSON.parse(await indexFile.text()));

const directory = join(import.meta.dir, "assets/tiles");
await rm(directory, { recursive: true, force: true });
const content = await pack.bytes();
const tiles = Object.entries(index.tiles);
if (!tiles.length) throw new Error("the station index is empty");
for (const [key, [offset, length]] of tiles)
  await Bun.write(join(directory, `${key}.json`), content.subarray(offset, offset + length));
console.log(`station index ${index.build}: ${tiles.length} tiles`);
