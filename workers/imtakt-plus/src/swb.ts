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
// SWB product types per ImTakt mode: Strassenbahn/Stadtbahn and Bus.
const products: Record<string, RegExp> = { tram: /bahn/i, bus: /bus/i };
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
    const terms = [...new Set([p.name, normalizedName(p.name)])];
    const data = [];
    for (const term of terms) {
      const found = searchSchema.parse(
        await this.json("search/tlnp", { term, limit: "10", types: "stop" }),
      ).data;
      data.push(...found);
      if (found.some((s) => s.type === "stop" && swbName(s.title) === swbName(p.name))) break;
    }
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
      await this.json(`stationboards/ass/${stop}`, { limit: "300" }),
    );
    return { stop, departures: data };
  }
}
export type OperatorVerdict =
  | { status: "cancelled"; reason: "operator_cancelled" | "not_in_operator_board" }
  | { status: "realtime"; delaySeconds: number }
  | { status: "unknown"; reason: string };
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
    if (d.cancelled) return { status: "cancelled", reason: "operator_cancelled" };
    return d.realtime === null
      ? { status: "unknown", reason: "operator_no_realtime" }
      : { status: "realtime", delaySeconds: d.realtime - d.time };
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
  if (
    listed &&
    kind.length > 0 &&
    planned >= Math.min(...kind.map((d) => d.time)) &&
    planned <= Math.max(...kind.map((d) => d.time))
  )
    return { status: "cancelled", reason: "not_in_operator_board" };
  return { status: "unknown", reason: "operator_board_silent" };
}
