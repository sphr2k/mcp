import { z } from "zod";
import { distance, type ResolveInput } from "./netnou";

// The station index from pipelines/stations (DELFI zHV), uploaded to R2 by
// its workflow under `index/`: `current.json` names the build,
// `<build>/index.json` locates each 0.1° tile in `<build>/pack.bin`. ImTakt station names are DELFI's own, so
// the same name nearby identifies a station's DHID.
export type Bucket = {
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<{ text(): Promise<string> } | null>;
};
export type Station = { dhid: string; name: string; lat: number; lon: number };
const currentSchema = z.object({ build: z.string().regex(/^[0-9a-f]{16}$/) });
const indexSchema = z.object({
  format: z.literal("stations-pack/v1"),
  build: z.string(),
  tileDegrees: z.number().positive(),
  tiles: z.record(z.string(), z.tuple([z.number().int().min(0), z.number().int().positive()])),
});
const tileSchema = z.array(z.tuple([z.string(), z.string(), z.number(), z.number()]));
type Index = z.infer<typeof indexSchema>;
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
  private current?: { build: string; expires: number };
  private index?: Index;
  private tiles = new Map<string, Station[]>();
  constructor(
    private readonly bucket: Bucket,
    private readonly clock: () => number = Date.now,
  ) {}
  private async text(key: string, range?: { offset: number; length: number }) {
    key = "index/" + key;
    const object = await this.bucket.get(key, range ? { range } : undefined);
    if (!object) throw new Error(`station index object missing: ${key}`);
    return object.text();
  }
  private async load(): Promise<Index> {
    if (!this.current || this.clock() >= this.current.expires) {
      const { build } = currentSchema.parse(JSON.parse(await this.text("current.json")));
      this.current = { build, expires: this.clock() + 600000 };
    }
    const build = this.current.build;
    if (this.index?.build !== build) {
      const index = indexSchema.parse(JSON.parse(await this.text(`${build}/index.json`)));
      if (index.build !== build) throw new Error("station index build mismatch");
      this.index = index;
      this.tiles.clear();
    }
    return this.index;
  }
  private async tile(index: Index, key: string): Promise<Station[]> {
    const cached = this.tiles.get(key);
    if (cached) return cached;
    const location = index.tiles[key];
    const rows = location
      ? tileSchema.parse(
          JSON.parse(
            await this.text(`${index.build}/pack.bin`, {
              offset: location[0],
              length: location[1],
            }),
          ),
        )
      : [];
    const stations = rows.map(([dhid, name, lat, lon]) => ({ dhid, name, lat, lon }));
    if (this.tiles.size > 500) this.tiles.clear();
    this.tiles.set(key, stations);
    return stations;
  }
  // The DHID of the one station with the same name within 1 km, or null.
  async find(p: ResolveInput): Promise<Station | null> {
    const index = await this.load();
    const step = index.tileDegrees;
    const dLat = radius / 111000,
      dLon = radius / (111000 * Math.max(0.000001, Math.cos((p.lat * Math.PI) / 180)));
    const keys = new Set<string>();
    for (const lat of [p.lat - dLat, p.lat, p.lat + dLat])
      for (const lon of [p.lon - dLon, p.lon, p.lon + dLon])
        keys.add(`${Math.floor(lat / step)}/${Math.floor(lon / step)}`);
    const name = stationName(p.name);
    const matches = (await Promise.all([...keys].map((k) => this.tile(index, k))))
      .flat()
      .filter(
        (s) =>
          stationName(s.name) === name &&
          distance(p, { name: s.name, town: "", lat: s.lat, lon: s.lon, modes: [] }) <= radius,
      );
    return matches.length === 1 ? matches[0] : null;
  }
}
