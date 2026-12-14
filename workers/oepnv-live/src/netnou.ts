import { WRatio } from "fuzzball";
import { z } from "zod";

export const defaultUpstream = "https://öpnv.live";
export const attribution = "GTFS.de / DELFI; öpnv.live (Netnou)";
const searchSchema = z.object({
  modes: z.array(z.string()).max(30),
  stations: z.object({
    names: z.string(),
    lat: z.array(z.number().int()),
    lon: z.array(z.number().int()),
    modes: z.array(z.number().int().nonnegative()),
    town: z.array(z.number().int()),
    towns: z.array(z.string()),
  }),
});
const stationSchema = z.object({
  id: z.string(),
  name: z.string(),
  lat: z.number(),
  lon: z.number(),
});
const boardSchema = stationSchema
  .extend({
    now: z.number(),
    departures: z.array(
      z
        .object({
          trip: z.string(),
          line: z.string(),
          mode: z.string(),
          to: z.string(),
          planned: z.number(),
          delay: z.number().nullable(),
          cancelled: z.boolean(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export interface Stop {
  name: string;
  town: string;
  lat: number;
  lon: number;
  modes: string[];
}
export interface ResolveInput {
  name: string;
  lat: number;
  lon: number;
  modes?: string[];
}
// Keep compact columns, rather than a quarter million objects and mode arrays.
export class StationIndex {
  private readonly names: string[];
  private readonly latitudes: Int32Array;
  private readonly longitudes: Int32Array;
  private readonly masks: Int32Array;
  private readonly townIds: Int32Array;
  private readonly towns: string[];
  private readonly modes: string[];
  constructor(raw: unknown) {
    const { stations: s, modes } = searchSchema.parse(raw);
    this.names = s.names.split("\n");
    if ([s.lat, s.lon, s.modes, s.town].some((a) => a.length !== this.names.length))
      throw new Error("invalid station columns");
    this.latitudes = new Int32Array(this.names.length);
    this.longitudes = new Int32Array(this.names.length);
    this.masks = Int32Array.from(s.modes);
    this.townIds = Int32Array.from(s.town);
    this.towns = s.towns;
    this.modes = modes;
    let lat = 0,
      lon = 0;
    for (let i = 0; i < this.names.length; i++) {
      lat += s.lat[i];
      lon += s.lon[i];
      if (
        Math.abs(lat) > 9000000 ||
        Math.abs(lon) > 18000000 ||
        s.town[i] < -1 ||
        s.town[i] >= s.towns.length ||
        s.modes[i] >= 2 ** modes.length
      )
        throw new Error("invalid station coordinates or codes");
      this.latitudes[i] = lat;
      this.longitudes[i] = lon;
    }
  }
  nearby(input: ResolveInput, radius = 500) {
    const dLat = radius / 110000;
    const dLon = radius / (110000 * Math.max(0.000001, Math.cos((input.lat * Math.PI) / 180)));
    const result: { stop: Stop; distanceMeters: number }[] = [];
    // A linear bounding-box scan over typed arrays is cheap for this index size.
    for (let i = 0; i < this.names.length; i++) {
      const lat = this.latitudes[i] / 1e5;
      const lon = this.longitudes[i] / 1e5;
      if (Math.abs(lat - input.lat) > dLat || Math.abs(lon - input.lon) > dLon) continue;
      const stop = {
        name: this.names[i],
        town: this.towns[this.townIds[i]] ?? "",
        lat,
        lon,
        modes: this.modes.filter((_, j) => Boolean(this.masks[i] & (1 << j))),
      };
      const distanceMeters = distance(input, stop);
      if (distanceMeters <= radius && compatible(input.modes, stop.modes))
        result.push({ stop, distanceMeters });
    }
    return result;
  }
}
export function distance(a: ResolveInput, b: Stop) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((a.lon - b.lon) * rad) / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
export function compatible(input: string[] | undefined, target: string[]) {
  if (!input?.length) return true;
  return input.some(
    (m) =>
      target.includes(m) ||
      (m === "rail" && target.some((t) => ["suburban", "regional", "longdistance"].includes(t))) ||
      (m === "metro" && target.includes("subway")),
  );
}
export const exactName = (n: string) => n.normalize("NFC").trim().toLocaleLowerCase("de");
export const normalizedName = (n: string) =>
  exactName(n)
    .replace(/\b(?:hbf|hauptbf)\b/g, "hauptbahnhof")
    .replace(/\b(?:bf|bhf)\b/g, "bahnhof")
    .replace(/\bstr\b/g, "straße")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
function variants(n: string, town: string) {
  const full = normalizedName(n);
  const local = normalizedName(town);
  const reduced = local
    ? ` ${full} `.replaceAll(` ${local} `, " ").trim().replace(/ +/g, " ")
    : full;
  return [...new Set([full, reduced])].filter(Boolean);
}
type Candidate = ReturnType<StationIndex["nearby"]>[number];
export function resolve(index: StationIndex, input: ResolveInput) {
  const candidates = index.nearby(input);
  const match = (c: Candidate, method: string, score: number) => ({
    status: "matched" as const,
    method,
    score,
    ...c,
  });
  const uncertain = (status: "ambiguous" | "not_found", c: Candidate[]) => ({
    status,
    candidates: c.slice(0, 5),
  });
  const exact = candidates.filter((c) => exactName(c.stop.name) === exactName(input.name));
  if (exact.length === 1) return match(exact[0], "exact", 100);
  if (exact.length > 1) return uncertain("ambiguous", exact);
  // A unique close exact name is stronger station-identity evidence than
  // inconsistent upstream transport taxonomies. Never relax modes for fuzzy matches.
  if (input.modes?.length) {
    const closeExact = index
      .nearby({ ...input, modes: [] }, 100)
      .filter((c) => exactName(c.stop.name) === exactName(input.name));
    if (closeExact.length > 1) return uncertain("ambiguous", closeExact);
    if (closeExact.length === 1 && !compatible(input.modes, closeExact[0].stop.modes)) {
      return {
        ...match(closeExact[0], "exact_mode_mismatch", 100),
        warnings: [
          {
            code: "mode_mismatch",
            sourceModes: input.modes,
            targetModes: closeExact[0].stop.modes,
          },
        ],
      };
    }
  }
  const normal = candidates.filter((c) =>
    variants(input.name, c.stop.town).some((v) => variants(c.stop.name, c.stop.town).includes(v)),
  );
  if (normal.length === 1) return match(normal[0], "normalized", 100);
  if (normal.length > 1) return uncertain("ambiguous", normal);
  const ranked = candidates
    .map((c) => ({
      ...c,
      score: Math.max(
        ...variants(input.name, c.stop.town).flatMap((a) =>
          variants(c.stop.name, c.stop.town).map((b) => WRatio(a, b, { full_process: false })),
        ),
      ),
    }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.score < 90) return uncertain("not_found", ranked);
  if (ranked[1] && best.score - ranked[1].score < 5) return uncertain("ambiguous", ranked);
  return match(best, "wratio", best.score);
}
export type Fetcher = (input: URL, init?: RequestInit) => Promise<Response>;
type IndexCache = { index: StationIndex; etag: string | null; expires: number };
export class Netnou {
  private cache?: IndexCache;
  constructor(
    private readonly upstream = defaultUpstream,
    private readonly fetcher: Fetcher = (input, init) => fetch(input, init),
    private readonly clock: () => number = Date.now,
  ) {}
  private async request(path: string, params: Record<string, string> = {}, headers?: HeadersInit) {
    const url = new URL(path, this.upstream);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return this.fetcher(url, { headers, signal: AbortSignal.timeout(15000) });
  }
  private async json(path: string, params?: Record<string, string>) {
    const response = await this.request(path, params);
    if (!response.ok) throw new Error(`Netnou HTTP ${response.status}`);
    return response.json();
  }
  async index() {
    if (this.cache && this.clock() < this.cache.expires) return this.cache;
    const previous = this.cache;
    // Cache only completed data: Workers must not await another request's I/O.
    const response = await this.request(
      "/api/search",
      {},
      previous?.etag ? { "If-None-Match": previous.etag } : undefined,
    );
    if (response.status === 304 && previous) {
      previous.expires = this.clock() + 600000;
      if (this.cache === previous) return previous;
      // A concurrent refresh replaced or invalidated this generation.
      if (this.cache && this.cache.expires > this.clock()) return this.cache;
      throw new Error("station index changed during refresh");
    }
    if (!response.ok) throw new Error(`Netnou HTTP ${response.status}`);
    const cache = {
      index: new StationIndex(await response.json()),
      etag: response.headers.get("ETag"),
      expires: this.clock() + 600000,
    };
    this.cache = cache;
    return cache;
  }
  async find(input: ResolveInput) {
    const { index, etag } = await this.index();
    return { ...resolve(index, input), indexVersion: etag, attribution };
  }
  async departures(input: ResolveInput, later = false) {
    const mapping = await this.find(input);
    if (mapping.status !== "matched") return mapping;
    const { stop } = mapping;
    const response = await this.request("/api/departures", {
      at: `${stop.lat},${stop.lon}`,
      ...(later ? { later: "1" } : {}),
    });
    if (response.status === 404) {
      this.cache = undefined;
      return { status: "index_changed", attribution };
    }
    if (!response.ok) throw new Error(`Netnou HTTP ${response.status}`);
    const board = boardSchema.parse(await response.json());
    if (
      exactName(board.name) !== exactName(stop.name) ||
      distance({ name: stop.name, lat: board.lat, lon: board.lon }, stop) > 15
    ) {
      this.cache = undefined;
      return { status: "index_changed", attribution };
    }
    return { status: "matched", mapping, board, attribution };
  }
  async trip(id: string) {
    return { trip: await this.json("/api/trip", { id }), attribution };
  }
  async status() {
    return { upstream: await this.json("/api/status"), attribution };
  }
}
