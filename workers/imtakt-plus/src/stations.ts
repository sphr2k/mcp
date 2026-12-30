import { z } from "zod";
import { distance, type ResolveInput } from "./netnou";

// The station index from pipelines/stations (DELFI zHV). stations-assets.ts
// ships each 0.1° tile as the asset `tiles/<lat>/<lon>.json`. ImTakt station
// names are DELFI's own, so the same name nearby identifies a station's DHID.
export type Assets = { fetch(url: string): Promise<Response> };
export type Station = { dhid: string; name: string; lat: number; lon: number };
export const tileDegrees = 0.1;
const tileSchema = z.array(z.tuple([z.string(), z.string(), z.number(), z.number()]));
// Case, punctuation and spacing differ between DELFI exports ("Im alten Hof",
// "Kunsthaus / Tor 3"); letters and digits do not.
export const stationName = (n: string) =>
  n
    .normalize("NFC")
    .toLocaleLowerCase("de")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const radius = 1000;
export class StationIndex {
  private tiles = new Map<string, Station[]>();
  constructor(private readonly assets: Assets) {}
  private async tile(key: string): Promise<Station[]> {
    const cached = this.tiles.get(key);
    if (cached) return cached;
    // The binding ignores the host.
    const response = await this.assets.fetch(`https://assets/tiles/${key}.json`);
    // A tile without stations has no asset.
    if (!response.ok && response.status !== 404)
      throw new Error(`station tile ${key}: HTTP ${response.status}`);
    const rows = response.ok ? tileSchema.parse(await response.json()) : [];
    const stations = rows.map(([dhid, name, lat, lon]) => ({ dhid, name, lat, lon }));
    if (this.tiles.size > 500) this.tiles.clear();
    this.tiles.set(key, stations);
    return stations;
  }
  // The DHID of the one station with the same name within 1 km, or null.
  async find(p: ResolveInput): Promise<Station | null> {
    const dLat = radius / 111000,
      dLon = radius / (111000 * Math.max(0.000001, Math.cos((p.lat * Math.PI) / 180)));
    const keys = new Set<string>();
    for (const lat of [p.lat - dLat, p.lat, p.lat + dLat])
      for (const lon of [p.lon - dLon, p.lon, p.lon + dLon])
        keys.add(`${Math.floor(lat / tileDegrees)}/${Math.floor(lon / tileDegrees)}`);
    const name = stationName(p.name);
    const matches = (await Promise.all([...keys].map((k) => this.tile(k))))
      .flat()
      .filter(
        (s) =>
          stationName(s.name) === name &&
          distance(p, { name: s.name, town: "", lat: s.lat, lon: s.lon, modes: [] }) <= radius,
      );
    return matches.length === 1 ? matches[0] : null;
  }
}
