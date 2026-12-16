import { z } from "zod";
import { distance, normalizedName, type Fetcher, type ResolveInput } from "./netnou";

// SWB Bus und Bahn's own departure board (swb-mobil.de, the BONNmobil app).
// Unlike GTFS.de/DELFI it carries the operator's dispatch: cancelled runs are
// flagged, and runs SWB does not operate at all are missing from the board.
export const defaultSwb = "https://swb-mobil.de/api/v1/";
export const swbAttribution = "SWB Bus und Bahn (swb-mobil.de)";
// Only stations in and around Bonn can be on SWB's board.
const area = { south: 50.55, north: 50.9, west: 6.9, east: 7.4 };
const searchSchema = z.object({
  data: z.array(
    z
      .object({
        type: z.string(),
        title: z.string(),
        jp_id: z.string().nullable().optional(),
        centerx: z.coerce.number(),
        centery: z.coerce.number(),
      })
      .passthrough(),
  ),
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
export type SwbBoard = { stop: string; departures: SwbDeparture[] };
const swbName = (n: string) => normalizedName(n.replace(/,/g, " "));
const tram = (d: SwbDeparture) => /bahn/i.test(d.line.type);
export class Swb {
  // Stop identities are static; keep resolved ones across requests.
  private stops = new Map<string, string | null>();
  constructor(
    private readonly upstream = defaultSwb,
    private readonly fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}
  private async json(path: string, params: Record<string, string>) {
    const url = new URL(path, this.upstream);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const response = await this.fetcher(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      redirect: "manual",
    });
    if (!response.ok) throw new Error(`SWB HTTP ${response.status}`);
    return response.json();
  }
  covers(p: ResolveInput) {
    return p.lat >= area.south && p.lat <= area.north && p.lon >= area.west && p.lon <= area.east;
  }
  // The SWB stop number for a station, only on an exact name within 300 m.
  async stop(p: ResolveInput): Promise<string | null> {
    if (!this.covers(p)) return null;
    const key = JSON.stringify([normalizedName(p.name), p.lat.toFixed(3), p.lon.toFixed(3)]);
    if (this.stops.has(key)) return this.stops.get(key) ?? null;
    const { data } = searchSchema.parse(
      await this.json("search/tlnp", { term: p.name, limit: "10", types: "stop" }),
    );
    const ids = new Set(
      data
        .filter(
          (s) =>
            s.type === "stop" &&
            s.jp_id &&
            swbName(s.title) === swbName(p.name) &&
            distance(p, { name: s.title, town: "", lat: s.centery, lon: s.centerx, modes: [] }) <=
              300,
        )
        .map((s) => s.jp_id as string),
    );
    const id = ids.size === 1 ? [...ids][0] : null;
    if (this.stops.size > 2000) this.stops.clear();
    this.stops.set(key, id);
    return id;
  }
  async board(stop: string): Promise<SwbBoard> {
    const { data } = boardSchema.parse(
      await this.json(`stationboards/ass/${stop}`, { limit: "100" }),
    );
    return { stop, departures: data };
  }
}
export type OperatorVerdict =
  | { status: "cancelled"; reason: "operator_cancelled" | "not_in_operator_board" }
  | { status: "realtime"; delaySeconds: number }
  | { status: "unknown"; reason: string };
// What SWB says about one scheduled departure at this stop.
export function operatorVerdict(
  board: SwbBoard,
  line: string,
  mode: string,
  planned: number,
): OperatorVerdict {
  const same = board.departures.filter(
    (d) => normalizedName(d.line.name) === normalizedName(line) && d.time === planned,
  );
  if (same.length) {
    if (same.every((d) => d.cancelled))
      return { status: "cancelled", reason: "operator_cancelled" };
    const running = same.filter((d) => !d.cancelled);
    const delays = new Set(running.map((d) => (d.realtime === null ? null : d.realtime - d.time)));
    const delay = delays.size === 1 ? [...delays][0] : null;
    return delay === null || same.some((d) => d.cancelled)
      ? { status: "unknown", reason: "operator_no_realtime" }
      : { status: "realtime", delaySeconds: delay };
  }
  // A tram run inside the board's time range that SWB does not list is not
  // operated. Buses are left alone: their stops are split and boards differ.
  const trams = board.departures.filter(tram);
  if (
    mode === "tram" &&
    trams.length > 0 &&
    planned >= Math.min(...trams.map((d) => d.time)) &&
    planned <= Math.max(...trams.map((d) => d.time))
  )
    return { status: "cancelled", reason: "not_in_operator_board" };
  return { status: "unknown", reason: "operator_board_silent" };
}
