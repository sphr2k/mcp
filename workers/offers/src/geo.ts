/** Lightweight request-time lookups over precomputed OpenStreetMap/R2 objects.
 * No parsing of OSM/PBF, geocoding HTTP calls or bulk data processing in Workers.
 */
import type { CacheBucket } from "./cache";

export type Coordinates = { lat: number; lon: number };
export type AddressTuple = [
  street: string,
  house: string,
  postcode: string,
  lat: number,
  lon: number,
];
export type StoreTuple = [
  retailer: "edeka" | "lidl" | "aldi-sued" | "rewe",
  name: string,
  street: string,
  house: string,
  postcode: string,
  lat: number,
  lon: number,
];
export type GeoManifest = {
  schema: 1;
  sourceUrl: string;
  sourceETag: string;
  sourceLastModified: string;
  pipelineHash: string;
  checkedAt: string;
  publishedAt: string;
  cityKeys: Record<string, string>;
  tileKeys: Record<string, string>;
  addressCount: number;
  storeCount: number;
};
export type ResolvedGeoAddress = Coordinates & {
  address: string;
  postcode: string;
  precision: "address";
};
export type NearbyGeoStore = Coordinates & {
  retailer: StoreTuple[0];
  name: string;
  street: string;
  house: string;
  postcode: string;
  distanceKm: number;
};

export const GEO_MANIFEST_KEY = "geo/v1/current.json";
export const GEO_OBJECT_PREFIX = "geo/v1/objects/";

export function canonical(value: string): string {
  return value
    .toLocaleLowerCase("de")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss")
    .replace(/(?:straße|strasse|str\.)/g, "str")
    .replace(/[^a-z0-9]/g, "");
}
export function tileFor(lat: number, lon: number): string {
  if (!validCoordinates({ lat, lon })) throw new Error("Invalid geographical position");
  return String(Math.floor(lat * 10)) + "_" + String(Math.floor(lon * 10));
}
export function validCoordinates(c: Coordinates): boolean {
  return (
    Number.isFinite(c.lat) &&
    Number.isFinite(c.lon) &&
    c.lat >= -90 &&
    c.lat <= 90 &&
    c.lon >= -180 &&
    c.lon <= 180
  );
}
export function distanceKm(a: Coordinates, b: Coordinates): number {
  const rad = Math.PI / 180;
  const dlat = (b.lat - a.lat) * rad,
    dlon = (b.lon - a.lon) * rad;
  const x =
    Math.sin(dlat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dlon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(x)));
}
export function tilesNear(origin: Coordinates, radiusKm: number): string[] {
  if (!validCoordinates(origin) || radiusKm < 0.1 || radiusKm > 8)
    throw new Error("Invalid radius");
  // Conservative rectangle around search circle, in 0.1 degree (roughly 7–11 km) tiles.
  const dlat = radiusKm / 110.5 + 0.0001;
  const dlon = radiusKm / (111.2 * Math.max(0.1, Math.cos((origin.lat * Math.PI) / 180))) + 0.0001;
  const tiles: string[] = [];
  for (
    let y = Math.floor((origin.lat - dlat) * 10);
    y <= Math.floor((origin.lat + dlat) * 10);
    y++
  ) {
    for (
      let x = Math.floor((origin.lon - dlon) * 10);
      x <= Math.floor((origin.lon + dlon) * 10);
      x++
    ) {
      tiles.push(y + "_" + x);
    }
  }
  if (tiles.length > 16) throw new Error("Geo lookup exceeds safe tile budget");
  return tiles;
}
export function parseAddress(input: string): {
  city: string;
  postcode?: string;
  street: string;
  house: string;
} {
  // Full street+number and city are intentional: ambiguous neighborhood/city-only
  // inputs must never silently resolve to an arbitrary centroid.
  const parts = input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) throw new Error("Supply street and house number, comma, and city");
  const match = /^(.+?)\s+(\d+[a-z]?(?:[-–]\d+[a-z]?)?)$/i.exec(parts[0]!);
  if (!match) throw new Error("Street and house number required");
  const cityPart = parts.slice(1).join(" ").trim();
  const cityMatch = /^(?:(\d{5})\s+)?(.+)$/.exec(cityPart);
  if (!cityMatch || !canonical(cityMatch[2]!)) throw new Error("City required");
  return { street: match[1]!, house: match[2]!, postcode: cityMatch[1], city: cityMatch[2]! };
}
function houseMatches(query: string, stored: string): boolean {
  if (canonical(query) === canonical(stored)) return true;
  const q = /^(\d+)/.exec(query),
    range = /^(\d+)\s*[-–]\s*(\d+)/.exec(stored);
  return !!q && !!range && Number(q[1]) >= Number(range[1]) && Number(q[1]) <= Number(range[2]);
}
export function resolveAddress(
  input: string,
  addresses: readonly AddressTuple[],
): ResolvedGeoAddress {
  const parsed = parseAddress(input);
  const matching = addresses.filter(
    (a) =>
      canonical(a[0]) === canonical(parsed.street) &&
      houseMatches(parsed.house, a[1]) &&
      (!parsed.postcode || a[2] === parsed.postcode),
  );
  if (!matching.length) throw new Error("Address not in offline geo index");
  const postcodes = new Set(matching.map((a) => a[2]));
  if (matching.length > 1 && postcodes.size > 1)
    throw new Error("Ambiguous address: add postal code");
  const first = matching[0]!;
  return { lat: first[3], lon: first[4], postcode: first[2], address: input, precision: "address" };
}
export function marketsWithinRadius(
  origin: Coordinates,
  radiusKm: number,
  stores: readonly StoreTuple[],
): NearbyGeoStore[] {
  return stores
    .map((s) => ({
      retailer: s[0],
      name: s[1],
      street: s[2],
      house: s[3],
      postcode: s[4],
      lat: s[5],
      lon: s[6],
      distanceKm: distanceKm(origin, { lat: s[5], lon: s[6] }),
    }))
    .filter((s) => s.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}
export async function loadGeoObject<T>(bucket: CacheBucket, key: string): Promise<T> {
  const object = await bucket.get(key);
  if (!object) throw new Error("Missing R2 geo object: " + key);
  return (await object.json()) as T;
}
export async function findNearbyGeoStores(
  bucket: CacheBucket,
  address: string,
  radiusKm: number,
): Promise<{ origin: ResolvedGeoAddress; stores: NearbyGeoStore[]; manifest: GeoManifest }> {
  const manifest = await loadGeoObject<GeoManifest>(bucket, GEO_MANIFEST_KEY);
  if (manifest.schema !== 1 || !manifest.cityKeys || !manifest.tileKeys)
    throw new Error("Unsupported geo manifest");
  const parsed = parseAddress(address);
  const cityHash = manifest.cityKeys[canonical(parsed.city)];
  if (!cityHash) throw new Error("City is outside indexed Geofabrik region");
  const addresses = await loadGeoObject<AddressTuple[]>(
    bucket,
    GEO_OBJECT_PREFIX + cityHash + ".json",
  );
  const origin = resolveAddress(address, addresses);
  const tiles = tilesNear(origin, radiusKm);
  const loaded = await Promise.all(
    tiles
      .filter((t) => manifest.tileKeys[t])
      .map((t) =>
        loadGeoObject<StoreTuple[]>(bucket, GEO_OBJECT_PREFIX + manifest.tileKeys[t] + ".json"),
      ),
  );
  const unique = new Map<string, StoreTuple>();
  for (const item of loaded.flat()) {
    const key =
      item[0] +
      ":" +
      canonical(item[2]) +
      ":" +
      canonical(item[3]) +
      ":" +
      item[4] +
      ":" +
      item[5].toFixed(4) +
      ":" +
      item[6].toFixed(4);
    if (!unique.has(key)) unique.set(key, item);
  }
  return { origin, stores: marketsWithinRadius(origin, radiusKm, [...unique.values()]), manifest };
}
