/**
 * Conditional Geofabrik -> immutable R2 geo index build.
 * Heavy PBF extraction runs only in Cloudflare Builds, never in Workers.
 * Usage: bun scripts/geo.ts [--dry-run] [--force]
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  canonical,
  tileFor,
  GEO_MANIFEST_KEY,
  GEO_OBJECT_PREFIX,
  type AddressTuple,
  type StoreTuple,
  type GeoManifest,
} from "../workers/offers/src/geo";

type GeoConfig = {
  refreshIntervalDays: number;
  source: string;
  bucket: string;
  maxDownloadBytes: number;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
};
const root = resolve(import.meta.dir, "..");
let config: GeoConfig;
const isDryRun = process.argv.includes("--dry-run");
const force = process.argv.includes("--force") || process.env.GEO_FORCE_REFRESH === "1";
const cfPath = join(root, "node_modules/cf/bin/cf");
const nodeExe = process.env.GEO_NODE_BINARY || "node";
async function command(executable: string, args: string[], capture = false): Promise<string> {
  const child = spawn(executable, args, {
    cwd: root,
    env: process.env,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  let out = "",
    err = "";
  if (capture) {
    child.stdout!.on("data", (x: Buffer) => {
      out += x.toString();
      if (out.length > 1_500_000) child.kill();
    });
    child.stderr!.on("data", (x: Buffer) => {
      err += x.toString();
      if (err.length > 10000) child.kill();
    });
  }
  const status = await new Promise<number>((ok, fail) => {
    child.once("error", fail);
    child.once("close", (c) => ok(c ?? 1));
  });
  if (status)
    throw new Error(executable + " exited " + status + (err ? ": " + err.slice(0, 500) : ""));
  return out;
}
const cf = (args: string[]) => command(nodeExe, [cfPath, ...args], true);
async function readManifest(): Promise<GeoManifest | null> {
  try {
    const m = JSON.parse(
      await cf([
        "r2",
        "objects",
        "get",
        GEO_MANIFEST_KEY,
        "--bucket-name",
        config.bucket,
        "--text",
      ]),
    ) as GeoManifest;
    if (m.schema !== 1 || !m.cityKeys || !m.tileKeys)
      throw new Error("Invalid existing geo manifest");
    return m;
  } catch (e) {
    if (!/404|10007|not found|does not exist|not exist/i.test(String(e))) throw e;
    return null;
  }
}
async function putFile(key: string, file: string) {
  if (isDryRun) {
    console.log("[geo] dry-run would publish", key);
    return;
  }
  await cf([
    "r2",
    "objects",
    "put",
    key,
    "--bucket-name",
    config.bucket,
    "--content-type",
    "application/json",
    "--file",
    file,
  ]);
}
async function putJson(key: string, value: unknown, dir: string) {
  const file = join(dir, "write-" + sha(key).slice(0, 16) + ".json");
  writeFileSync(file, JSON.stringify(value));
  await putFile(key, file);
}
function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
async function sourceHead() {
  const res = await fetch(config.source, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error("Geofabrik HEAD failed " + res.status);
  const bytes = Number(res.headers.get("content-length"));
  if (!Number.isFinite(bytes) || bytes < 1_000_000 || bytes > config.maxDownloadBytes)
    throw new Error("Unexpected Geofabrik PBF size " + bytes);
  const etag = res.headers.get("etag") || "";
  const lastModified = res.headers.get("last-modified") || "";
  if (!etag && !lastModified) throw new Error("Geofabrik version metadata missing");
  if (new URL(res.url).hostname !== "download.geofabrik.de")
    throw new Error("Unexpected source host");
  return { url: res.url, etag, lastModified, bytes };
}
async function download(url: string, file: string, expected: number) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180000) });
  if (!res.ok || !res.body) throw new Error("Geofabrik GET failed " + res.status);
  await Bun.write(file, res);
  if (statSync(file).size !== expected) throw new Error("Incomplete PBF download");
}
export const PY_EXTRACT = String.raw`
import sys,json,osmium
bounds=json.loads(sys.argv[3])
out=open(sys.argv[2],"w",buffering=1024*1024)
def emit(t,lat,lon):
    if not (bounds["minLat"]<=lat<=bounds["maxLat"] and bounds["minLon"]<=lon<=bounds["maxLon"]): return
    name=t.get("name","") or ""
    postcode=t.get("addr:postcode","") or ""
    street=t.get("addr:street","") or ""
    number=t.get("addr:housenumber","") or ""
    city=t.get("addr:city","") or t.get("is_in:city","") or ""
    if street and number and (city or postcode):
        out.write(json.dumps(["a",street,number,postcode,city,round(lat,7),round(lon,7)],ensure_ascii=False)+"\n")
    if t.get("shop")!="supermarket":return
    brand=(t.get("brand","") or name).casefold()
    if "edeka" in brand or "e center" in brand or "e-center" in brand: retailer="edeka"
    elif "lidl" in brand: retailer="lidl"
    elif "rewe" in brand and "nahkauf" not in brand: retailer="rewe"
    elif "aldi süd" in brand or "aldi sued" in brand or brand=="aldi": retailer="aldi-sued"
    else:return
    out.write(json.dumps(["s",retailer,name,street,number,postcode,round(lat,7),round(lon,7)],ensure_ascii=False)+"\n")
# Filter in libosmium (C++) before invoking Python for millions of objects.
# Keep the node coordinate cache so relevant way centroids are available.
source=(osmium.FileProcessor(sys.argv[1],osmium.osm.NODE|osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("addr:street","shop")))
for obj in source:
    try:
        if obj.is_node():
            if obj.location.valid():emit(obj.tags,obj.location.lat,obj.location.lon)
        elif obj.is_way():
            coords=[(n.location.lat,n.location.lon) for n in obj.nodes if n.location.valid()]
            if coords:emit(obj.tags,sum(a for a,b in coords)/len(coords),sum(b for a,b in coords)/len(coords))
    except (ValueError,RuntimeError):pass
out.close()
`;
type A = ["a", string, string, string, string, number, number];
type S = ["s", StoreTuple[0], string, string, string, string, number, number];
async function buildArtifacts(file: string) {
  const rawAddresses: A[] = [];
  const tiles = new Map<string, StoreTuple[]>();
  const postcodes = new Map<string, Map<string, number>>();
  const seenStores = new Set<string>();
  for await (const line of createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  })) {
    if (!line) continue;
    const row = JSON.parse(line) as A | S;
    if (row[0] === "a") {
      rawAddresses.push(row);
      if (row[3] && row[4]) {
        const cities = postcodes.get(row[3]) ?? new Map<string, number>();
        cities.set(row[4], (cities.get(row[4]) ?? 0) + 1);
        postcodes.set(row[3], cities);
      }
    } else {
      const store: StoreTuple = [row[1], row[2], row[3], row[4], row[5], row[6], row[7]];
      const uniq =
        store[0] +
        "/" +
        canonical(store[2]) +
        "/" +
        canonical(store[3]) +
        "/" +
        store[4] +
        "/" +
        Math.round(store[5] * 10000) +
        "/" +
        Math.round(store[6] * 10000);
      if (seenStores.has(uniq)) continue;
      seenStores.add(uniq);
      const tile = tileFor(store[5], store[6]);
      const records = tiles.get(tile) ?? [];
      records.push(store);
      tiles.set(tile, records);
    }
  }
  const cityForPostcode = new Map<string, string>();
  for (const [plz, cities] of postcodes)
    cityForPostcode.set(plz, [...cities].sort((a, b) => b[1] - a[1])[0]![0]);
  const cityRecords = new Map<string, AddressTuple[]>();
  const seenAddresses = new Set<string>();
  for (const [, street, house, postcode, rawCity, lat, lon] of rawAddresses) {
    const city = rawCity || cityForPostcode.get(postcode) || "";
    if (!city) continue;
    const slug = canonical(city);
    const unique =
      slug +
      "/" +
      canonical(street) +
      "/" +
      canonical(house) +
      "/" +
      postcode +
      "/" +
      Math.round(lat * 100000) +
      "/" +
      Math.round(lon * 100000);
    if (seenAddresses.has(unique)) continue;
    seenAddresses.add(unique);
    const data = cityRecords.get(slug) ?? [];
    data.push([street, house, postcode, lat, lon]);
    cityRecords.set(slug, data);
  }
  for (const arr of cityRecords.values())
    arr.sort(
      (a, b) =>
        canonical(a[0]).localeCompare(canonical(b[0])) ||
        canonical(a[1]).localeCompare(canonical(b[1])),
    );
  for (const arr of tiles.values())
    arr.sort(
      (a, b) => a[0].localeCompare(b[0]) || a[4].localeCompare(b[4]) || a[5] - b[5] || a[6] - b[6],
    );
  return {
    cities: cityRecords,
    tiles,
    addressCount: [...cityRecords.values()].reduce((n, a) => n + a.length, 0),
    storeCount: [...tiles.values()].reduce((n, a) => n + a.length, 0),
  };
}
async function main() {
  config = JSON.parse(readFileSync(join(root, "config/geo.json"), "utf8")) as GeoConfig;
  if (
    !Number.isInteger(config.refreshIntervalDays) ||
    config.refreshIntervalDays < 1 ||
    config.refreshIntervalDays > 365 ||
    !config.source.startsWith("https://download.geofabrik.de/") ||
    !/^[a-z0-9-]+$/.test(config.bucket)
  )
    throw new Error("Invalid geo config");
  const now = new Date();
  // Rebuild only when extraction semantics or geographic configuration changes.
  // Documentation/logging edits must never trigger a 215 MB re-import.
  const pipelineHash = sha(PY_EXTRACT + buildArtifacts.toString() + JSON.stringify(config));
  const current = await readManifest();
  if (
    current &&
    !force &&
    current.pipelineHash === pipelineHash &&
    now.getTime() - new Date(current.checkedAt).getTime() < config.refreshIntervalDays * 86400000
  ) {
    console.log("[geo] up-to-date; no source request or bulk work");
    return;
  }
  const source = await sourceHead();
  if (
    current &&
    !force &&
    current.pipelineHash === pipelineHash &&
    current.sourceETag === source.etag &&
    current.sourceLastModified === source.lastModified
  ) {
    console.log("[geo] unchanged source; freshness manifest only");
    if (!isDryRun) {
      const dir = mkdtempSync(join(tmpdir(), "offers-geo-"));
      try {
        await putJson(GEO_MANIFEST_KEY, { ...current, checkedAt: now.toISOString() }, dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "offers-geo-"));
  try {
    const localPbf = process.env.GEO_LOCAL_PBF;
    const localExtracted = process.env.GEO_LOCAL_JSONL;
    const extracted = join(work, "extracted.jsonl");
    if (localExtracted) {
      console.log("[geo] using locally pre-extracted JSONL for verified initial publication");
    } else {
      const pbf = localPbf || join(work, "source.osm.pbf");
      if (localPbf) {
        if (statSync(localPbf).size !== source.bytes) throw new Error("Local PBF size mismatch");
        console.log("[geo] reusing verified-size local PBF", source.bytes);
      } else {
        console.log("[geo] downloading new PBF", source.url, source.bytes);
        await download(source.url, pbf, source.bytes);
      }
      await command("uv", [
        "run",
        "--no-project",
        "--with",
        "osmium",
        "python",
        "-c",
        PY_EXTRACT,
        pbf,
        extracted,
        JSON.stringify(config.bounds),
      ]);
    }
    const built = await buildArtifacts(localExtracted || extracted);
    console.log(
      "[geo] extracted",
      built.addressCount,
      "addresses",
      built.storeCount,
      "stores",
      built.cities.size,
      "cities",
      built.tiles.size,
      "tiles",
    );
    if (built.addressCount < 1000 || built.storeCount < 20)
      throw new Error("Incomplete source extraction");
    const previous = new Set([
      ...(current ? Object.values(current.cityKeys) : []),
      ...(current ? Object.values(current.tileKeys) : []),
    ]);
    const cityKeys: Record<string, string> = {};
    const tileKeys: Record<string, string> = {};
    let writes = 0;
    const publish = async (key: string, data: unknown, dest: Record<string, string>) => {
      const serialized = JSON.stringify(data);
      const hash = sha(serialized);
      dest[key] = hash;
      if (previous.has(hash)) return;
      const file = join(work, "object-" + hash + ".json");
      writeFileSync(file, serialized);
      await putFile(GEO_OBJECT_PREFIX + hash + ".json", file);
      writes++;
    };
    for (const [key, data] of [...built.cities].sort(([a], [b]) => a.localeCompare(b)))
      await publish(key, data, cityKeys);
    for (const [key, data] of [...built.tiles].sort(([a], [b]) => a.localeCompare(b)))
      await publish(key, data, tileKeys);
    const next: GeoManifest = {
      schema: 1,
      sourceUrl: source.url,
      sourceETag: source.etag,
      sourceLastModified: source.lastModified,
      pipelineHash,
      checkedAt: now.toISOString(),
      publishedAt: now.toISOString(),
      cityKeys,
      tileKeys,
      addressCount: built.addressCount,
      storeCount: built.storeCount,
    };
    console.log(
      "[geo] prepared",
      Object.keys(cityKeys).length,
      "cities",
      Object.keys(tileKeys).length,
      "tiles",
      writes,
      "new R2 objects",
    );
    await putJson(GEO_MANIFEST_KEY, next, work);
    console.log("[geo] published", GEO_MANIFEST_KEY);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  main().catch(async (error) => {
    console.error("[geo] update failed:", error);
    if (!config) throw error;
    const previous = await readManifest().catch(() => null);
    if (previous && process.env.GEO_STRICT_REFRESH !== "1") {
      console.warn("[geo] keeping existing valid snapshot; build proceeds");
    } else process.exitCode = 1;
  });
}
export { buildArtifacts, main, sourceHead };
