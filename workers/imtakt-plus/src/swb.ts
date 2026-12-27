import { z } from "zod";
import { distance, normalizedName, type Fetcher, type ResolveInput } from "./netnou";
import type { StationIndex } from "./stations";

// The VRS timetable system (ASS) as served by swb-mobil.de, the BONNmobil
// app backend. Unlike GTFS.de/DELFI it carries the operators' dispatch for
// the VRS area and some neighbours (Düsseldorf, Koblenz): cancelled runs are
// flagged, and runs that are not operated are missing from the board.
export const defaultSwb = "https://swb-mobil.de/api/v1/";
// The API answers 401 to requests without a User-Agent, and Workers send none.
const userAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
export const swbAttribution = "VRS timetable system via SWB Bus und Bahn (swb-mobil.de)";
// Stations outside this box are never looked up.
const area = { south: 49.8, north: 51.8, west: 5.8, east: 8.5 };
const locationSchema = z.object({
  data: z
    .array(
      z.object({
        properties: z
          .object({
            title: z.string(),
            vrsnr: z.string().nullable().optional(),
            gloablId: z.string().nullable().optional(),
            class: z.string().optional(),
            centerx: z.coerce.number(),
            centery: z.coerce.number(),
          })
          .passthrough(),
      }),
    )
    .nullable(),
});
const boardSchema = z.object({
  data: z.array(
    z
      .object({
        time: z.number(),
        realtime: z.number().nullable(),
        cancelled: z.boolean(),
        headsign: z.string(),
        line: z.object({ name: z.string(), type: z.string() }).passthrough(),
      })
      .passthrough(),
  ),
});
export type SwbDeparture = z.infer<typeof boardSchema>["data"][number];
export type SwbStop = { id: string; name: string; dhid?: string };
export type SwbBoard = { stop: SwbStop; departures: SwbDeparture[] };
// "Gottesweg (Köln)" and "Bonn, Colmantstr./ Hbf" as word sets.
const nameWords = (n: string) =>
  new Set(
    normalizedName(n.replace(/[(),/]/g, " ").replace(/\bstr\./g, "straße"))
      .split(" ")
      .filter(Boolean),
  );
// SWB product types per ImTakt mode: Strassenbahn/Stadtbahn and Bus.
const products: Record<string, RegExp> = { tram: /bahn/i, bus: /bus/i };
export class Swb {
  // Stop identities are static; keep resolved ones across requests.
  private stops = new Map<string, SwbStop | null>();
  constructor(
    private readonly upstream = defaultSwb,
    private readonly fetcher: Fetcher = (input, init) => fetch(input, init),
    private readonly stations?: StationIndex,
  ) {}
  private async json(path: string, params: Record<string, string>) {
    const url = new URL(path, this.upstream);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "user-agent": userAgent },
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      });
      if (!response.ok) throw new Error(`SWB HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      // Callers fall back to ÖPNV.live, so an outage shows up only here.
      console.warn("SWB request failed", path, String(error));
      throw error;
    }
  }
  covers(p: ResolveInput) {
    return p.lat >= area.south && p.lat <= area.north && p.lon >= area.west && p.lon <= area.east;
  }
  // The board stop for a station. With the station index: the station's DHID
  // (same DELFI name within 1 km), then the VRS stop whose global ID is that
  // DHID. Without it: every word of the VRS name occurs in the station's name,
  // within 300 m, unique.
  async stop(p: ResolveInput): Promise<SwbStop | null> {
    if (!this.covers(p)) return null;
    const key = JSON.stringify([normalizedName(p.name), p.lat.toFixed(3), p.lon.toFixed(3)]);
    if (this.stops.has(key)) return this.stops.get(key) ?? null;
    const station = this.stations ? await this.stations.find(p).catch(() => undefined) : undefined;
    const id = station !== undefined ? await this.byDhid(p, station) : await this.byName(p);
    if (this.stops.size > 5000) this.stops.clear();
    this.stops.set(key, id);
    return id;
  }
  private async locations(title: string) {
    const { data } = locationSchema.parse(await this.json("journeys/ass/locations", { title }));
    return (data ?? []).map((f) => f.properties).filter((s) => (s.class ?? "Stop") === "Stop");
  }
  private async byDhid(
    p: ResolveInput,
    station: { dhid: string; name: string } | null,
  ): Promise<SwbStop | null> {
    if (!station) return null;
    // The VRS search does not find every DELFI name ("Bonn Buschdorf Egerstr."
    // is "Egerstr. (Bonn)"), so shorter tails of the name are tried as well.
    // Only a stop whose global ID is the DHID counts, so a wider search cannot
    // pick a wrong one.
    const words = station.name.split(" ").filter(Boolean);
    const tails = words.slice(1).map((_, i) => words.slice(i + 1).join(" "));
    for (const title of new Set([p.name, station.name, ...tails].slice(0, 5))) {
      const hits = (await this.locations(title)).filter(
        (s) => s.gloablId === station.dhid && s.vrsnr,
      );
      const ids = new Set(hits.map((s) => s.vrsnr as string));
      if (ids.size === 1) return { id: [...ids][0], name: hits[0].title, dhid: station.dhid };
      if (ids.size > 1) return null;
    }
    return null;
  }
  private async byName(p: ResolveInput): Promise<SwbStop | null> {
    const words = nameWords(p.name);
    const matches = (await this.locations(p.name)).filter(
      (s) =>
        s.vrsnr &&
        [...nameWords(s.title)].every((w) => words.has(w)) &&
        distance(p, { name: s.title, town: "", lat: s.centery, lon: s.centerx, modes: [] }) <= 300,
    );
    const ids = new Set(matches.map((s) => s.vrsnr as string));
    return ids.size === 1 ? { id: [...ids][0], name: matches[0].title } : null;
  }
  async board(stop: SwbStop): Promise<SwbBoard> {
    const { data } = boardSchema.parse(
      await this.json(`stationboards/ass/${stop.id}`, { limit: "300" }),
    );
    return { stop, departures: data };
  }
}
// What the verdict rests on, exposed to clients as enrichment.basis.
export type Basis = {
  stop: SwbStop;
  boardFrom?: string;
  boardTo?: string;
  run?: { planned: string; expected: string | null; headsign: string; cancelled: boolean };
  rule: string;
};
export type OperatorVerdict =
  | {
      status: "cancelled";
      reason: "operator_cancelled" | "not_in_operator_board";
      basis: Basis;
    }
  | { status: "realtime"; delaySeconds: number; basis: Basis }
  | { status: "unknown"; reason: string };
const iso = (t: number) => new Date(t * 1000).toISOString();
// Place words that SWB headsigns drop ("Ramersdorf" for "Bonn Ramersdorf").
const filler = new Set(["bonn", "köln", "bahnhof", "hauptbahnhof", "bf", "hbf"]);
const words = (n: string) =>
  new Set(
    normalizedName(n.replace(/-/g, " "))
      .split(" ")
      .filter((w) => w && !filler.has(w)),
  );
function sameDirection(headsign: string, direction: string) {
  const a = words(headsign),
    b = words(direction);
  return (
    a.size > 0 && b.size > 0 && ([...a].every((w) => b.has(w)) || [...b].every((w) => a.has(w)))
  );
}
// SWB and DELFI planned times can differ by a minute, and SWB has seconds.
const slack = 120;
// What SWB says about one scheduled departure at this stop.
export function operatorVerdict(
  board: SwbBoard,
  line: string,
  mode: string,
  planned: number,
  direction = "",
): OperatorVerdict {
  const runs = board.departures.filter(
    (d) =>
      normalizedName(d.line.name) === normalizedName(line) && Math.abs(d.time - planned) <= slack,
  );
  // Only the same minute and a matching direction identify the run itself.
  const same = runs.filter(
    (d) =>
      Math.floor(d.time / 60) === Math.floor(planned / 60) &&
      (!direction || sameDirection(d.headsign, direction)),
  );
  if (same.length === 1) {
    const d = same[0];
    const basis = {
      stop: board.stop,
      run: {
        planned: iso(d.time),
        expected: d.realtime === null ? null : iso(d.realtime),
        headsign: d.headsign,
        cancelled: d.cancelled,
      },
      rule: "same line, planned minute and direction on the board",
    };
    if (d.cancelled) return { status: "cancelled", reason: "operator_cancelled", basis };
    return d.realtime === null
      ? { status: "unknown", reason: "operator_no_realtime" }
      : { status: "realtime", delaySeconds: d.realtime - d.time, basis };
  }
  if (runs.length) return { status: "unknown", reason: "operator_run_ambiguous" };
  // The board carries every Stadtbahn run at the stop (SWB, KVB). A tram run
  // inside the board's tram time range with no run of its line within two
  // minutes is not operated. Some bus lines are missing from the board
  // entirely, so a bus counts only when the board lists its line at all.
  const product = products[mode];
  const kind = product ? board.departures.filter((d) => product.test(d.line.type)) : [];
  const listed =
    mode === "tram" ||
    board.departures.some((d) => normalizedName(d.line.name) === normalizedName(line));
  const from = Math.min(...kind.map((d) => d.time)),
    to = Math.max(...kind.map((d) => d.time));
  if (listed && kind.length > 0 && planned >= from && planned <= to)
    return {
      status: "cancelled",
      reason: "not_in_operator_board",
      basis: {
        stop: board.stop,
        boardFrom: iso(from),
        boardTo: iso(to),
        rule: `no run of line ${line} within 2 minutes, while the board lists ${mode} runs over this period`,
      },
    };
  return { status: "unknown", reason: "operator_board_silent" };
}
