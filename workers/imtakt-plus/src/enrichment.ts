import { z } from "zod";
import { Netnou, compatible, normalizedName, distance, type ResolveInput } from "./netnou";
import { type Swb, operatorVerdict, type SwbBoard } from "./swb";

// All caches and I/O budgets here are request-scoped. The station index alone
// is cached across requests by Netnou.
type Obj = Record<string, unknown>;
export type ImtaktCall = (
  operation: "status" | "show" | "follow" | "plan",
  args: Obj,
) => Promise<Obj>;
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const epoch = (v: unknown) => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t / 1000 : null;
};
const norm = (v: unknown) => normalizedName(str(v));
const lineName = (v: unknown) => str(v) || str(obj(v).name);
const lineMode = (v: Obj) => str(obj(v.line).mode) || str(v.mode);
const localModes = [
  "bus",
  "tram",
  "metro",
  "subway",
  "rail",
  "suburban",
  "regional",
  "longdistance",
  "ferry",
  "cable",
  "other",
];
type Evidence = {
  status: "unknown" | "cancelled" | "realtime";
  source?: string;
  reason?: string;
  tripId?: string;
  delaySeconds?: number | null;
  arrivalDelaySeconds?: number | null;
  asOf?: string;
  stationMethod?: string;
  stationWarnings?: unknown;
  scope?: "stop" | "leg" | "trip";
  wholeTripCancelled?: boolean;
};
const unknown = (reason: string): Evidence => ({ status: "unknown", reason });
const tripSchema = z.object({
  id: z.string(),
  line: z.string(),
  mode: z.string(),
  now: z.number(),
  cancelled: z.boolean(),
  realtime: z.boolean(),
  stops: z.array(
    z.object({
      station: z.string(),
      name: z.string(),
      lat: z.number(),
      lon: z.number(),
      arr: z.number().nullable(),
      dep: z.number().nullable(),
      arrDelay: z.number().nullable(),
      depDelay: z.number().nullable(),
      skipped: z.boolean(),
    }),
  ),
});
type Trip = z.infer<typeof tripSchema>;
type TripStop = Trip["stops"][number];
type Board = Extract<Awaited<ReturnType<Netnou["departures"]>>, { board: unknown }>;
type Departure = Board["board"]["departures"][number];
function point(v: unknown, mode: string): ResolveInput | null {
  const x = obj(v),
    l = obj(x.location),
    lat = num(l.lat),
    lon = num(l.lng);
  if (!str(x.name) || lat === null || lon === null) return null;
  const modes = Array.isArray(x.modes)
    ? x.modes.filter((m): m is string => typeof m === "string")
    : [mode].filter(Boolean);
  return { name: str(x.name), lat, lon, modes };
}
function stopPoint(v: Obj, mode: string) {
  return point(v.stop, mode);
}
function sameLine(a: string, b: string) {
  return Boolean(norm(a)) && norm(a) === norm(b);
}
function sameDirection(a: unknown, b: unknown) {
  return Boolean(norm(a)) && norm(a) === norm(b);
}
function sameStop(p: ResolveInput, t: TripStop) {
  return (
    sameDirection(p.name, t.name) &&
    distance(p, { name: t.name, town: "", lat: t.lat, lon: t.lon, modes: [] }) <= 500
  );
}
const wholeCancelled = (t: Trip) =>
  t.cancelled || (t.stops.length > 0 && t.stops.every((s) => s.skipped));
function unique<T>(xs: T[]): T | undefined {
  return xs.length === 1 ? xs[0] : undefined;
}
function stopTime(v: Obj, kind: "departure" | "arrival") {
  return epoch(v[kind === "departure" ? "plannedDeparture" : "plannedArrival"]);
}
function modeMatches(mode: string, d: Departure) {
  return !mode || compatible([mode], [d.mode]);
}
function addEvidence(target: Obj, e: Evidence) {
  // Never downgrade an upstream cancellation. Keep original values available.
  const original = {
    cancelled: target.cancelled ?? null,
    tripCancelled: target.tripCancelled ?? null,
    skipped: target.skipped ?? null,
    realTime: target.realTime ?? null,
    delayMinutes: target.delayMinutes ?? null,
  };
  target.enrichment = {
    ...e,
    source: e.source ?? (e.reason === "imtakt_cancelled" ? "imtakt" : "oepnv.live"),
    original,
  };
  target.operationalStatus =
    target.cancelled === true ||
    target.tripCancelled === true ||
    target.skipped === true ||
    e.status === "cancelled"
      ? "cancelled"
      : e.status === "realtime" || target.realTime === true
        ? "realtime"
        : "unknown";
  if (e.status !== "unknown" && e.reason !== "imtakt_cancelled") target.effectiveRealtime = true;
  if (target.operationalStatus === "cancelled") target.cancelled = true;
  // Do not silently overwrite the provider's predictions or transfer model.
  if (e.status === "realtime" && e.delaySeconds !== null && e.delaySeconds !== undefined)
    target.effectiveDelayMinutes = e.delaySeconds / 60;
}
function descendants(root: Obj, key: string): Obj[] {
  const out: Obj[] = [];
  function walk(v: unknown) {
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (!v || typeof v !== "object") return;
    for (const [k, value] of Object.entries(obj(v))) {
      if (k === key && Array.isArray(value)) out.push(...arr(value));
      else walk(value);
    }
  }
  walk(root);
  return out;
}
const notOperated = (e: unknown) => obj(e).reason === "not_in_operator_board";
// Runs the operator does not run at all are removed, not shown as cancelled:
// departures, and journeys or options with such a leg. A parallel optionIds
// list loses the same entries.
function dropNotOperated(root: Obj): number {
  let removed = 0;
  function walk(node: Obj) {
    for (const key of ["departures", "journeys", "options"]) {
      const list = node[key];
      if (!Array.isArray(list)) continue;
      const keep = list.map((x) => {
        const e = obj(obj(x).enrichment);
        return !(notOperated(e) || arr(e.legs).some(notOperated));
      });
      const kept = keep.filter(Boolean).length;
      if (kept === list.length) continue;
      removed += list.length - kept;
      node[key] = list.filter((_, i) => keep[i]);
      if (
        key === "journeys" &&
        Array.isArray(node.optionIds) &&
        node.optionIds.length === list.length
      )
        node.optionIds = node.optionIds.filter((_, i) => keep[i]);
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach((x) => walk(obj(x)));
      else if (v && typeof v === "object") walk(obj(v));
    }
  }
  walk(root);
  return removed;
}
export class Enricher {
  private remaining = 42;
  private readonly started = performance.now();
  private boards = new Map<string, Promise<Board | null>>();
  private trips = new Map<string, Promise<Trip | null>>();
  private details = new Map<string, Promise<Obj | null>>();
  private mappings = new Map<string, Promise<Awaited<ReturnType<Netnou["find"]>> | null>>();
  private swbBoards = new Map<string, Promise<SwbBoard | null>>();
  private fresh?: Promise<number | null>;
  constructor(
    private netnou: Netnou,
    private imtakt: ImtaktCall,
    private now: () => number = Date.now,
    private swb?: Swb,
  ) {}
  private swbBoard(p: ResolveInput) {
    const swb = this.swb;
    if (!swb || !swb.covers(p)) return Promise.resolve(null);
    const key = JSON.stringify(p);
    let task = this.swbBoards.get(key);
    if (!task) {
      task = this.budget(async () => {
        const stop = await swb.stop(p);
        return stop ? swb.board(stop) : null;
      });
      this.swbBoards.set(key, task);
    }
    return task;
  }
  // The operator's own board decides cancellations and delays where it has
  // them; anything it cannot decide falls through to ÖPNV.live.
  private async operator(
    p: ResolveInput,
    line: string,
    mode: string,
    planned: number,
    direction: string,
    upstreamRealtime: boolean,
  ): Promise<Evidence | null> {
    if (!line || !["tram", "bus"].includes(mode)) return null;
    const board = await this.swbBoard(p);
    if (!board) return null;
    const v = operatorVerdict(board, line, mode, planned, direction);
    if (v.status === "unknown") return null;
    // SWB drops a run from the board once it has left, and ImTakt's own
    // realtime proves a run is operated: never remove those.
    if (
      v.status === "cancelled" &&
      v.reason === "not_in_operator_board" &&
      (upstreamRealtime || planned <= this.now() / 1000 + 60)
    )
      return null;
    const asOf = new Date(this.now()).toISOString();
    return v.status === "cancelled"
      ? { status: "cancelled", source: "swb", reason: v.reason, asOf, scope: "stop" }
      : { status: "realtime", source: "swb", delaySeconds: v.delaySeconds, asOf, scope: "stop" };
  }
  private async budget<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.remaining-- <= 0 || performance.now() - this.started > 20000) return null;
    try {
      return await fn();
    } catch {
      return null;
    }
  }
  private board(p: ResolveInput) {
    const key = JSON.stringify(p);
    let task = this.boards.get(key);
    if (!task) {
      task = this.budget(async () => {
        const r = await this.netnou.departures(p, true);
        return "board" in r && r.board && r.mapping ? r : null;
      });
      this.boards.set(key, task);
    }
    return task;
  }
  private mapping(p: ResolveInput) {
    const key = JSON.stringify(p);
    let task = this.mappings.get(key);
    if (!task) {
      task = this.budget(() => this.netnou.find(p));
      this.mappings.set(key, task);
    }
    return task;
  }
  private trip(id: string) {
    let task = this.trips.get(id);
    if (!task) {
      task = this.budget(async () => {
        const t = tripSchema.parse((await this.netnou.trip(id)).trip);
        return t.id === id ? t : null;
      });
      this.trips.set(id, task);
    }
    return task;
  }
  private detail(op: "show" | "follow" | "status" | "plan", args: Obj) {
    const k = JSON.stringify([op, args]);
    let task = this.details.get(k);
    if (!task) {
      task = this.budget(() => this.imtakt(op, { ...args, view: "full" }));
      this.details.set(k, task);
    }
    return task;
  }
  private async freshness(observed: number): Promise<string | null> {
    if (!this.fresh)
      this.fresh = this.budget(async () => {
        const s = obj((await this.netnou.status()).upstream),
          rt = obj(s.realtime),
          t = num(rt.feedTimestamp),
          f = num(rt.fetchedAt),
          now = this.now() / 1000;
        return t !== null &&
          f !== null &&
          !rt.error &&
          rt.polling === true &&
          t <= now + 10 &&
          f <= now + 10 &&
          now - t <= 120 &&
          now - f <= 120
          ? t
          : null;
      });
    const t = await this.fresh,
      now = this.now() / 1000;
    return t !== null && Math.abs(now - observed) <= 120 && Math.abs(observed - t) <= 120
      ? new Date(t * 1000).toISOString()
      : null;
  }
  private candidates(
    b: Board,
    line: string,
    mode: string,
    time: number,
    direction?: string,
  ): Departure[] {
    const later = arr(b.board.later).filter(
      (d) =>
        typeof d.trip === "string" &&
        typeof d.line === "string" &&
        typeof d.mode === "string" &&
        typeof d.to === "string" &&
        typeof d.planned === "number" &&
        (d.delay === null || typeof d.delay === "number") &&
        typeof d.cancelled === "boolean",
    ) as Departure[];
    const rows = [...b.board.departures, ...later].filter(
      (d) =>
        sameLine(d.line, line) &&
        d.planned === time &&
        modeMatches(mode, d) &&
        (!direction || sameDirection(d.to, direction)),
    );
    const byTrip = new Map<string, Departure>();
    for (const d of rows) {
      const old = byTrip.get(d.trip);
      if (old && (old.cancelled !== d.cancelled || old.delay !== d.delay || old.to !== d.to))
        return [];
      byTrip.set(d.trip, d);
    }
    return [...byTrip.values()];
  }
  private async evidence(
    b: Board,
    d: Departure,
    t?: Trip,
    from?: TripStop,
    to?: TripStop,
  ): Promise<Evidence> {
    const asOf = await this.freshness(Math.min(b.board.now, t?.now ?? b.board.now));
    if (!asOf) return unknown("stale_or_unavailable_feed");
    const cancelled =
      d.cancelled === true ||
      (t !== undefined && wholeCancelled(t)) ||
      from?.skipped === true ||
      to?.skipped === true;
    const dep = from?.depDelay ?? d.delay,
      arrival = to?.arrDelay ?? null;
    const status = cancelled
      ? "cancelled"
      : dep !== null || arrival !== null
        ? "realtime"
        : "unknown";
    return {
      status,
      ...(status === "unknown" ? { reason: "no_realtime_observation" } : {}),
      tripId: d.trip,
      delaySeconds: dep,
      arrivalDelaySeconds: arrival,
      asOf,
      stationMethod: b.mapping.method,
      ...("warnings" in b.mapping ? { stationWarnings: b.mapping.warnings } : {}),
      scope: to ? "leg" : "stop",
      wholeTripCancelled: t ? wholeCancelled(t) : false,
    };
  }
  private async matchLeg(l: Obj): Promise<Evidence> {
    if (l.cancelled === true || l.tripCancelled === true)
      return { status: "cancelled", reason: "imtakt_cancelled" };
    const mode = lineMode(l),
      line = lineName(l.line);
    if (!line || !localModes.includes(mode)) return unknown("not_a_supported_transit_leg");
    const origin = point(l.origin, mode),
      dest = point(l.destination, mode),
      dep = epoch(l.plannedDeparture),
      a = epoch(l.plannedArrival);
    if (!origin || !dest || dep === null || a === null)
      return unknown("missing_scheduled_leg_identity");
    const operator = await this.operator(
      origin,
      line,
      mode,
      dep,
      str(l.direction),
      l.realTime === true,
    );
    if (operator) return operator;
    const b = await this.board(origin);
    if (!b) return unknown("station_unmatched_or_upstream_unavailable");
    const d = unique(this.candidates(b, line, mode, dep));
    if (!d) return unknown("no_unique_departure");
    const t = await this.trip(d.trip);
    if (!t || !sameLine(t.line, line) || !compatible([mode], [t.mode]))
      return unknown("trip_unavailable_or_mismatch");
    const from = unique(t.stops.filter((s) => s.station === b.board.id && s.dep === dep));
    const end = await this.mapping(dest);
    if (!end || end.status !== "matched") return unknown("destination_unmatched");
    const to = unique(t.stops.filter((s) => s.arr === a && sameStop(end.stop, s)));
    if (!from || !to || t.stops.indexOf(to) <= t.stops.indexOf(from))
      return unknown("trip_endpoints_mismatch");
    return this.evidence(b, d, t, from, to);
  }
  private async journey(j: Obj, full: Obj) {
    const all = arr(full.legs),
      evidence: Evidence[] = [],
      rides: Obj[] = [];
    for (const l of all) {
      if (l.type === "walk" || ["walk", "foot"].includes(lineMode(l))) continue;
      rides.push(l);
      evidence.push(await this.matchLeg(l));
    }
    const legs = arr(j.legs);
    const aligned: Evidence[] = [];
    // Compact and full legs are mapped by stable run ID and endpoint IDs, not
    // by ordinal after filtering walks. Board options have no legs and are
    // already joined to the full result by optionId.
    for (const l of legs) {
      if (l.type === "walk" || ["walk", "foot"].includes(lineMode(l))) continue;
      const run = str(l.runId),
        from = str(l.fromId) || str(obj(l.origin).id),
        to = str(l.toId) || str(obj(l.destination).id);
      const ix = rides
        .map((r, i) => ({ r, i }))
        .filter(
          ({ r }) =>
            r === l ||
            (run &&
              from &&
              to &&
              r.runId === run &&
              str(obj(r.origin).id) === from &&
              str(obj(r.destination).id) === to),
        );
      const e = ix.length === 1 ? evidence[ix[0].i] : unknown("leg_identity_unavailable");
      aligned.push(e);
      addEvidence(l, e);
    }
    const verified = legs.length ? aligned : evidence;
    const cancelled =
      legs.some((l) => l.cancelled === true) ||
      verified.some((e) => e.status === "cancelled") ||
      (num(j.cancelledLegs) ?? 0) > 0 ||
      j.cancelled === true;
    j.operationalStatus = cancelled
      ? "cancelled"
      : verified.length > 0 && verified.every((e) => e.status === "realtime")
        ? "realtime"
        : "unknown";
    j.usable = cancelled ? false : null;
    j.enrichment = {
      source: "oepnv.live",
      legs: verified,
      checkedLegs: verified.filter((e) => e.status !== "unknown").length,
      totalLegs: verified.length,
    };
    if (cancelled) {
      j.cancelled = true;
      if ("cancelledLegs" in j)
        j.cancelledLegs = Math.max(
          num(j.cancelledLegs) ?? 0,
          verified.filter((e) => e.status === "cancelled").length,
          legs.filter((l) => l.cancelled === true).length,
        );
    }
  }
  private async plan(data: Obj, args: Obj, op: "plan" | "show") {
    const journeys = descendants(data, "journeys"),
      options = descendants(data, "options");
    // A compact plan may contain many options. Resolve all in one full plan
    // request when possible, and join only by the upstream-issued option IDs.
    const fullPlan = op === "plan" && options.length ? await this.detail("plan", args) : null;
    if (journeys.length || options.length) await this.budget(() => this.netnou.index());
    const fullById = new Map<string, Obj[]>();
    function collect(node: Obj) {
      const ids = Array.isArray(node.optionIds) ? node.optionIds : [];
      arr(node.journeys).forEach((j, i) => {
        const id = str(j.optionId) || str(ids[i]);
        if (id && arr(j.legs).length) {
          const list = fullById.get(id) ?? [];
          list.push(j);
          fullById.set(id, list);
        }
      });
      for (const [k, v] of Object.entries(node)) {
        if (k === "journeys") continue;
        if (Array.isArray(v)) v.forEach((x) => collect(obj(x)));
        else if (v && typeof v === "object") collect(obj(v));
      }
    }
    if (fullPlan) collect(fullPlan);
    const getFull = async (id: string) => {
      const pre = unique(fullById.get(id) ?? []);
      if (pre) return pre;
      const detail = id ? await this.detail("show", { optionId: id }) : null;
      if (!detail) return undefined;
      // show is keyed by the original option ID. Reject a contradictory echo.
      if (Array.isArray(detail.optionIds) && !detail.optionIds.includes(id)) return undefined;
      return unique(arr(detail.journeys));
    };
    const missing = (j: Obj) => {
      const cancelled =
        j.cancelled === true ||
        (num(j.cancelledLegs) ?? 0) > 0 ||
        arr(j.legs).some((l) => l.cancelled === true);
      j.operationalStatus = cancelled ? "cancelled" : "unknown";
      j.usable = cancelled ? false : null;
      j.enrichment = {
        source: "oepnv.live",
        status: "unknown",
        reason: "option_details_unavailable",
      };
    };
    // Small batches limit latency without bursting the upstream or the Worker.
    const jobs = [
      ...journeys.map((j) => async () => {
        const full =
          arr(j.legs).length > 0 &&
          arr(j.legs).every(
            (l) => l.type === "walk" || ["walk", "foot"].includes(lineMode(l)) || !!l.origin,
          );
        if (full) {
          await this.journey(j, j);
          return;
        }
        const fj = await getFull(str(j.optionId) || str(args.optionId));
        if (fj) await this.journey(j, fj);
        else missing(j);
      }),
      ...options.map((o) => async () => {
        const j = await getFull(str(o.optionId));
        if (j) await this.journey(o, j);
        else missing(o);
      }),
    ];
    for (let i = 0; i < jobs.length; i += 3)
      await Promise.all(jobs.slice(i, i + 3).map((fn) => fn()));
    if (!jobs.length)
      data.enrichment = {
        source: "oepnv.live",
        status: "unknown",
        reason: "no_journeys_to_verify",
      };
  }
  private async findRun(full: Obj): Promise<{
    board: Board;
    departure: Departure;
    trip: Trip;
    pairs: { source: Obj; target: TripStop }[];
  } | null> {
    const line = lineName(full.line),
      mode = lineMode(full),
      direction = str(full.direction),
      stops = arr(full.stops);
    if (!line || !mode || !direction) return null;
    const now = this.now() / 1000;
    const candidates = stops
      .filter((s) => {
        const t = stopTime(s, "departure");
        return t !== null && t >= now - 30 && t <= now + 7200;
      })
      .slice(0, 3);
    for (const s of candidates) {
      const p = stopPoint(s, mode),
        time = stopTime(s, "departure");
      if (!p || time === null) continue;
      const b = await this.board(p);
      if (!b) continue;
      const d = unique(this.candidates(b, line, mode, time, direction));
      if (!d) continue;
      const t = await this.trip(d.trip);
      if (!t || !sameLine(t.line, line) || !compatible([mode], [t.mode])) continue;
      const pairs: { source: Obj; target: TripStop }[] = [];
      for (const src of stops) {
        const p = stopPoint(src, mode);
        if (!p) continue;
        const dep = stopTime(src, "departure"),
          a = stopTime(src, "arrival");
        const dst = unique(
          t.stops.filter(
            (x) =>
              sameStop(p, x) && ((dep !== null && x.dep === dep) || (a !== null && x.arr === a)),
          ),
        );
        if (dst) pairs.push({ source: src, target: dst });
      }
      if (
        pairs.length >= 2 &&
        pairs.every(
          (x, i) => i === 0 || t.stops.indexOf(x.target) > t.stops.indexOf(pairs[i - 1].target),
        ) &&
        pairs.some((x) => x.source === s && x.target.station === b.board.id)
      )
        return { board: b, departure: d, trip: t, pairs };
    }
    return null;
  }
  private async follow(data: Obj, args: Obj) {
    const full = obj(data.line).mode ? data : await this.detail("follow", { runId: args.runId });
    if (!full || (str(full.runId) && str(full.runId) !== str(args.runId))) {
      addEvidence(data, unknown("run_details_unavailable"));
      return;
    }
    const match = await this.findRun(full);
    if (!match) {
      addEvidence(data, unknown("run_unmatched_or_outside_live_window"));
      return;
    }
    const { board, trip, pairs } = match,
      asOf = await this.freshness(Math.min(board.board.now, trip.now));
    if (!asOf) {
      addEvidence(data, unknown("stale_or_unavailable_feed"));
      return;
    }
    addEvidence(data, {
      status: wholeCancelled(trip) ? "cancelled" : trip.realtime ? "realtime" : "unknown",
      tripId: trip.id,
      asOf,
      scope: "trip",
      wholeTripCancelled: wholeCancelled(trip),
    });
    for (const s of arr(data.stops)) {
      const p = unique(
        pairs.filter(
          (x) =>
            x.source === s ||
            (sameDirection(obj(x.source.stop).name, s.name) &&
              stopTime(x.source, "departure") === stopTime(s, "departure") &&
              stopTime(x.source, "arrival") === stopTime(s, "arrival")),
        ),
      );
      if (!p) {
        addEvidence(s, unknown("stop_unmatched"));
        continue;
      }
      const t = p.target,
        skipped = t.skipped || wholeCancelled(trip);
      addEvidence(s, {
        status: skipped
          ? "cancelled"
          : t.depDelay !== null || t.arrDelay !== null
            ? "realtime"
            : "unknown",
        tripId: trip.id,
        asOf,
        scope: "stop",
        delaySeconds: t.depDelay,
        arrivalDelaySeconds: t.arrDelay,
        wholeTripCancelled: wholeCancelled(trip),
      });
      if (skipped) s.skipped = true;
    }
  }
  private async status(data: Obj, args: Obj) {
    const full = obj(data.station).location
      ? data
      : await this.detail(
          "status",
          str(data.stopId) ? { ...args, query: undefined, stopId: data.stopId } : args,
        );
    const station =
      full && (!str(data.stopId) || str(obj(full.station).id) === str(data.stopId))
        ? point(full.station, "")
        : null;
    const b = station ? await this.board(station) : null;
    const arriving =
      data.direction === "arrive" || args.direction === "arrive" || args.arrive === true;
    for (const key of ["departures", "arrivals"]) {
      const rows = arr(data[key]);
      if (!rows.length) continue;
      for (const row of rows) {
        if (row.cancelled === true || row.tripCancelled === true) {
          addEvidence(row, { status: "cancelled", reason: "imtakt_cancelled" });
          continue;
        }
        const reference = full
          ? unique(arr(full[key]).filter((x) => str(x.runId) && x.runId === row.runId))
          : undefined;
        const f = reference ?? (row.plannedTime ? row : undefined);
        if (!f || !station) {
          addEvidence(row, unknown("station_or_departure_identity_unavailable"));
          continue;
        }
        if (arriving || key === "arrivals") {
          const details = str(f.runId) ? await this.detail("follow", { runId: f.runId }) : null;
          const m = details ? await this.findRun(details) : null;
          const pair = m
            ? unique(
                m.pairs.filter(
                  (x) =>
                    sameDirection(obj(x.source.stop).name, station.name) &&
                    stopTime(x.source, "arrival") === epoch(f.plannedTime),
                ),
              )
            : undefined;
          if (!m || !pair) {
            addEvidence(row, unknown("arrival_unmatched"));
            continue;
          }
          const asOf = await this.freshness(Math.min(m.board.board.now, m.trip.now));
          if (!asOf) {
            addEvidence(row, unknown("stale_or_unavailable_feed"));
            continue;
          }
          addEvidence(row, {
            status:
              wholeCancelled(m.trip) || pair.target.skipped
                ? "cancelled"
                : pair.target.arrDelay !== null
                  ? "realtime"
                  : "unknown",
            tripId: m.trip.id,
            asOf,
            scope: "stop",
            delaySeconds: pair.target.arrDelay,
            wholeTripCancelled: wholeCancelled(m.trip),
          });
          continue;
        }
        const t = epoch(f.plannedTime),
          line = lineName(f.line),
          direction = str(f.direction);
        const operator =
          t !== null
            ? await this.operator(
                station,
                line,
                lineMode(f),
                t,
                direction,
                f.realTime === true || row.realTime === true,
              )
            : null;
        if (operator) {
          addEvidence(row, operator);
          continue;
        }
        const d =
          b && t !== null && direction
            ? unique(this.candidates(b, line, lineMode(f), t, direction))
            : undefined;
        addEvidence(row, b && d ? await this.evidence(b, d) : unknown("no_unique_departure"));
      }
    }
  }
  async enrich(op: string, data: Obj, args: Obj) {
    if (op === "plan" || op === "show") await this.plan(data, args, op);
    else if (op === "follow") await this.follow(data, args);
    else if (op === "status") await this.status(data, args);
    const removed = dropNotOperated(data);
    if (removed)
      data.operatorFiltered = { source: "swb", reason: "not_in_operator_board", removed };
    return data;
  }
}
