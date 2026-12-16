import { expect, test } from "bun:test";
import { ImtaktProxy } from "./proxy";
import worker from "./index";
import type { Fetcher } from "./netnou";

const now = 1797244000;
const dep = now + 120;
const arr = dep + 600;
const iso = (t: number) => new Date(t * 1000).toISOString();
const a = {
  id: "de_a",
  name: "Bonn Bundesrechnungshof/Auswärtiges Amt",
  location: { lat: 50.72556, lng: 7.11158 },
  modes: ["tram"],
};
const b = {
  id: "de_b",
  name: "Bonn Tannenbusch Mitte",
  location: { lat: 50.7505, lng: 7.04626 },
  modes: ["tram"],
};
const service = { name: "63", mode: "tram" };
const runId = "imtakt_run_test",
  optionId = "opt_test",
  tripId = "l4sp_20261214";
const ride = {
  origin: a,
  destination: b,
  line: service,
  runId,
  plannedDeparture: iso(dep),
  plannedArrival: iso(arr),
  departure: iso(dep),
  arrival: iso(arr),
  cancelled: false,
  realTime: false,
  delayMinutes: 0,
};
const walk = { type: "walk", line: { mode: "walk" }, origin: a, destination: a };
const originalJourney = {
  legs: [walk, ride],
  durationMinutes: 10,
  riskLevel: "low",
  cancelledLegs: 0,
};
const fullPlan = {
  journeys: [originalJourney],
  optionIds: [optionId],
  attribution: "ImTakt source",
};
const option = { optionId, depart: iso(dep), arrive: iso(arr), riskLevel: "low", lines: ["63"] };
const compactPlan = {
  schema: "imtakt.agent.board/v1",
  options: [option],
  page: { later: "unchanged" },
};
const compactShow = {
  journeys: [
    {
      optionId,
      cancelledLegs: 0,
      riskLevel: "low",
      legs: [
        { type: "walk" },
        {
          type: "ride",
          mode: "tram",
          line: "63",
          runId,
          fromId: a.id,
          toId: b.id,
          dep: iso(dep),
          arr: iso(arr),
        },
      ],
    },
  ],
};
const fullStatus = {
  station: a,
  departures: [
    {
      line: service,
      direction: b.name,
      plannedTime: iso(dep),
      cancelled: false,
      realTime: false,
      delayMinutes: 0,
      runId,
    },
  ],
};
const compactStatus = {
  station: a.name,
  stopId: a.id,
  departures: [{ line: "63", direction: b.name, time: iso(dep), runId }],
};
const fullFollow = {
  runId,
  line: service,
  direction: b.name,
  cancelled: false,
  stops: [
    { stop: a, plannedDeparture: iso(dep) },
    { stop: b, plannedArrival: iso(arr) },
  ],
};
const compactFollow = {
  runId,
  line: "63",
  direction: b.name,
  cancelled: false,
  stops: [
    { name: a.name, plannedDeparture: iso(dep) },
    { name: b.name, plannedArrival: iso(arr) },
  ],
};
const index = {
  modes: ["tram"],
  stations: {
    names: a.name + "\n" + b.name,
    lat: [5072556, 2494],
    lon: [711158, -6532],
    modes: [1, 1],
    town: [0, 0],
    towns: ["Bonn"],
  },
};
const departure = {
  trip: tripId,
  line: "63",
  mode: "tram",
  to: b.name,
  planned: dep,
  delay: null,
  cancelled: true,
};
const startStop = {
  station: "a",
  name: a.name,
  lat: a.location.lat,
  lon: a.location.lng,
  arr: dep,
  dep,
  arrDelay: null,
  depDelay: null,
  skipped: true,
};
const endStop = {
  station: "b",
  name: b.name,
  lat: b.location.lat,
  lon: b.location.lng,
  arr,
  dep: arr,
  arrDelay: null,
  depDelay: null,
  skipped: true,
};
const trip = {
  id: tripId,
  line: "63",
  mode: "tram",
  now,
  cancelled: false,
  realtime: true,
  stops: [startStop, endStop],
};
type Scenario = {
  original?: unknown;
  full?: unknown;
  fullDetail?: unknown;
  departures?: unknown[];
  trip?: unknown;
  stale?: boolean;
  fail?: boolean;
  useSse?: boolean;
  responseStatus?: number;
  wrongStation?: boolean;
  swb?: { search?: unknown[]; board?: unknown[]; down?: boolean };
};
function mock(s: Scenario = {}) {
  const calls: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    if (u.hostname === "imtakt.test") {
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      expect(new Headers(init?.headers).get("cf-access-client-secret")).toBeNull();
      if (u.pathname === "/mcp") {
        const message = JSON.parse(String(init?.body));
        const original = s.original ?? compactPlan;
        const result =
          message.method === "tools/list"
            ? {
                tools: [
                  { name: "imtakt_plan", description: "Plan", inputSchema: { type: "object" } },
                  { name: "imtakt_find", description: "Find", inputSchema: { type: "object" } },
                ],
              }
            : {
                structuredContent: original,
                content: [{ type: "text", text: JSON.stringify(original) }],
                isError: false,
              };
        const rpc = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
        return new Response(s.useSse ? "event: message\ndata: " + rpc + "\n\n" : rpc, {
          status: s.responseStatus ?? 200,
          headers: { "content-type": s.useSse ? "text/event-stream" : "application/json" },
        });
      }
      if (u.pathname === "/v1/plan") return Response.json(s.full ?? fullPlan);
      if (u.pathname === "/v1/show") return Response.json(s.fullDetail ?? s.full ?? fullPlan);
      if (u.pathname === "/v1/status") {
        const params = JSON.parse(String(init?.body));
        expect(params.view).toBe("full");
        return Response.json(s.full ?? fullStatus);
      }
      if (u.pathname === "/v1/follow") return Response.json(s.full ?? fullFollow);
      throw new Error("unexpected ImTakt request");
    }
    if (u.hostname === "swb-mobil.de") {
      if (!s.swb || s.swb.down) throw new Error("SWB unavailable");
      if (u.pathname === "/api/v1/journeys/ass/locations")
        return Response.json({ data: (s.swb.search ?? []).map((properties) => ({ properties })) });
      if (u.pathname === "/api/v1/stationboards/ass/61208")
        return Response.json({ data: s.swb.board ?? [] });
      throw new Error("unexpected SWB request");
    }
    if (s.fail) throw new Error("upstream unavailable");
    if (u.pathname === "/api/search") return Response.json(index, { headers: { ETag: '"1"' } });
    if (u.pathname === "/api/departures") {
      expect(u.searchParams.get("later")).toBe("1");
      return Response.json({
        id: "a",
        name: s.wrongStation ? "Different stop" : a.name,
        lat: a.location.lat,
        lon: a.location.lng,
        now,
        departures: s.departures ?? [departure],
      });
    }
    if (u.pathname === "/api/trip") return Response.json(s.trip ?? trip);
    if (u.pathname === "/api/status")
      return Response.json({
        realtime: {
          polling: true,
          feedTimestamp: s.stale ? now - 121 : now - 5,
          fetchedAt: now - 1,
          error: null,
        },
      });
    throw new Error("unexpected Netnou request");
  };
  return {
    proxy: new ImtaktProxy("https://imtakt.test", "https://netnou.test", fetcher, () => now * 1000),
    calls,
  };
}
async function call(
  p: ImtaktProxy,
  op: string,
  args: Record<string, unknown> = {},
  accept = "application/json, text/event-stream",
) {
  const res = await p.handle(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        accept,
        "content-type": "application/json",
        authorization: "Bearer do-not-forward",
        "cf-access-client-secret": "do-not-forward",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 123,
        method: "tools/call",
        params: { name: "imtakt_" + op, arguments: args },
      }),
    }),
  );
  const raw = await res.text();
  const rpc = JSON.parse(
    res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("data: ")[1] : raw,
  );
  expect(rpc.id).toBe(123);
  const data = rpc.result.structuredContent;
  expect(JSON.parse(rpc.result.content[0].text)).toEqual(data);
  return data;
}
test("compact plan automatically checks all legs using full plan and leaves original risk/option IDs intact", async () => {
  const { proxy, calls } = mock({ useSse: true });
  const data = await call(proxy, "plan", { from: a.name, to: b.name });
  expect(data.options[0]).toMatchObject({
    optionId,
    usable: false,
    cancelled: true,
    operationalStatus: "cancelled",
    riskLevel: "low",
    enrichment: { legs: [{ status: "cancelled", tripId, wholeTripCancelled: true }] },
  });
  expect(data.page).toEqual(compactPlan.page);
  expect(calls.filter((x) => x === "/v1/plan")).toHaveLength(1);
  expect(calls).not.toContain("/v1/show");
  expect(calls.filter((x) => x === "/api/departures")).toHaveLength(1);
});
test("full plan marks leg without changing walk or upstream prediction", async () => {
  const { proxy, calls } = mock({ original: fullPlan });
  const data = await call(proxy, "plan", { view: "full" });
  expect(data.journeys[0]).toMatchObject({
    cancelled: true,
    usable: false,
    cancelledLegs: 1,
    riskLevel: "low",
  });
  expect(data.journeys[0].legs[0]).toEqual(walk);
  expect(data.journeys[0].legs[1]).toMatchObject({
    cancelled: true,
    realTime: false,
    delayMinutes: 0,
    operationalStatus: "cancelled",
    enrichment: { original: { cancelled: false, realTime: false } },
  });
  expect(calls).not.toContain("/v1/plan");
});
test("show enriches compact ride by exact run and endpoint IDs, not walk ordinal", async () => {
  const { proxy } = mock({ original: compactShow });
  const data = await call(proxy, "show", { optionId });
  expect(data.journeys[0].legs[0]).toEqual({ type: "walk" });
  expect(data.journeys[0].legs[1]).toMatchObject({
    cancelled: true,
    operationalStatus: "cancelled",
  });
});
test("compact plan falls back to show if full plan changed option IDs", async () => {
  const { proxy, calls } = mock({
    full: { ...fullPlan, optionIds: ["changed"] },
    fullDetail: fullPlan,
  });
  expect((await call(proxy, "plan")).options[0].usable).toBe(false);
  expect(calls).toContain("/v1/show");
});
test("multi-leg plan excludes whole journey if boarding or alighting stop is skipped", async () => {
  const { proxy } = mock({
    original: fullPlan,
    departures: [{ ...departure, cancelled: false }],
    trip: {
      ...trip,
      stops: [
        { ...startStop, skipped: false },
        { ...endStop, skipped: true },
      ],
    },
  });
  const data = await call(proxy, "plan", { view: "full" });
  expect(data.journeys[0].legs[1]).toMatchObject({
    cancelled: true,
    enrichment: { status: "cancelled", wholeTripCancelled: false },
  });
  expect(data.journeys[0].usable).toBe(false);
});
test("no unique trip, inconsistent endpoints, stale feed and unavailable source do not fabricate cancellation", async () => {
  for (const s of [
    { departures: [departure, { ...departure, trip: "other" }] },
    { trip: { ...trip, stops: [startStop, { ...endStop, arr: arr + 60 }] } },
    { stale: true },
    { fail: true },
    { wrongStation: true },
    {
      departures: [{ ...departure, cancelled: false }],
      trip: {
        ...trip,
        realtime: false,
        stops: [
          { ...startStop, skipped: false },
          { ...endStop, skipped: false },
        ],
      },
    },
  ]) {
    const { proxy } = mock({ original: fullPlan, ...s });
    const data = await call(proxy, "plan", { view: "full" });
    expect(data.journeys[0].usable).toBeNull();
    expect(data.journeys[0].operationalStatus).toBe("unknown");
    expect(data.journeys[0].legs[1].cancelled).toBe(false);
  }
});
test("known ImTakt cancellation is never undone when second source is down", async () => {
  const { proxy } = mock({
    original: { journeys: [{ ...originalJourney, legs: [{ ...ride, cancelled: true }] }] },
    fail: true,
  });
  const data = await call(proxy, "plan", { view: "full" });
  expect(data.journeys[0]).toMatchObject({ usable: false, operationalStatus: "cancelled" });
});
test("status uses planned time from full view and preserves original compact envelope", async () => {
  const { proxy } = mock({ original: compactStatus, full: fullStatus });
  const data = await call(proxy, "status", { query: a.name });
  expect(data.departures[0]).toMatchObject({
    runId,
    cancelled: true,
    operationalStatus: "cancelled",
    enrichment: { status: "cancelled", tripId },
  });
});
test("status preserves zero realtime delay but unknown null is not confirmation", async () => {
  for (const delay of [0, null]) {
    const { proxy } = mock({
      original: fullStatus,
      departures: [{ ...departure, cancelled: false, delay }],
    });
    const data = await call(proxy, "status", { view: "full" });
    expect(data.departures[0].operationalStatus).toBe(delay === null ? "unknown" : "realtime");
    if (delay !== null) expect(data.departures[0].effectiveDelayMinutes).toBe(0);
  }
});
test("follow exposes skipped stops and all-skipped trip cancellation in compact view", async () => {
  const { proxy } = mock({ original: compactFollow, full: fullFollow });
  const data = await call(proxy, "follow", { runId });
  expect(data).toMatchObject({
    cancelled: true,
    operationalStatus: "cancelled",
    enrichment: { tripId, wholeTripCancelled: true },
  });
  expect(data.stops).toHaveLength(2);
  expect(data.stops.every((s: { skipped: boolean }) => s.skipped)).toBe(true);
});
test("arrival status verifies the exact stop in the trip instead of treating departure time as arrival", async () => {
  const { proxy } = mock({
    original: {
      ...fullStatus,
      station: b,
      direction: "arrive",
      departures: [],
      arrivals: [{ ...fullStatus.departures[0], plannedTime: iso(arr) }],
    },
    full: fullFollow,
  });
  // Board at b is intentionally unavailable in this fixture; findRun uses a.
  const data = await call(proxy, "status", { direction: "arrive", view: "full" });
  expect(data.arrivals[0]).toMatchObject({ cancelled: true, operationalStatus: "cancelled" });
});
test("find and doctor remain pass-through; tools/list keeps schemas and names", async () => {
  const { proxy, calls } = mock({ original: { unchanged: true }, useSse: true });
  const res = await proxy.handle(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const list = (await res.json()) as {
    result: { tools: { name: string; description: string; inputSchema: unknown }[] };
  };
  expect(list.result.tools[0]).toMatchObject({
    name: "imtakt_plan",
    inputSchema: { type: "object" },
  });
  expect(list.result.tools[0].description).toContain("automatic");
  expect(list.result.tools[1].description).toBe("Find");
  for (const op of ["find", "doctor"]) expect(await call(proxy, op)).toEqual({ unchanged: true });
  expect(calls).toEqual(["/mcp", "/mcp", "/mcp"]);
});
test("worker rejects requests without trusted Access context", async () => {
  const response = await worker.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: { "cf-access-client-secret": "forged" },
    }),
    {},
    {},
  );
  expect(response.status).toBe(401);
});

test("do not apply cancellation from a different compact show leg even with same option ID", async () => {
  const changed = structuredClone(compactShow);
  changed.journeys[0].legs[1].runId = "different_run";
  const { proxy } = mock({ original: changed, full: fullPlan });
  const data = await call(proxy, "show", { optionId });
  expect(data.journeys[0].operationalStatus).toBe("unknown");
  expect(data.journeys[0].usable).toBeNull();
  expect(data.journeys[0].legs[1].operationalStatus).toBe("unknown");
});
test("one cancelled ride makes a journey with multiple rides unusable", async () => {
  const second = {
    ...ride,
    runId: "second_run",
    line: { name: "16", mode: "tram" },
    plannedDeparture: iso(dep + 1200),
    plannedArrival: iso(arr + 1200),
  };
  const original = { journeys: [{ ...originalJourney, legs: [second, walk, ride] }] };
  const { proxy } = mock({ original });
  const data = await call(proxy, "plan", { view: "full" });
  expect(data.journeys[0]).toMatchObject({
    usable: false,
    cancelledLegs: 1,
    enrichment: { checkedLegs: 1, totalLegs: 2 },
  });
  expect(data.journeys[0].legs[0].operationalStatus).toBe("unknown");
  expect(data.journeys[0].legs[2].operationalStatus).toBe("cancelled");
});
test("upstream calls use redirect modes the Workers runtime accepts and refuse redirects", async () => {
  const seen: (RequestRedirect | undefined)[] = [];
  const fetcher: Fetcher = async (_url, init) => {
    seen.push(init?.redirect);
    // The Workers runtime throws on anything but "follow" or "manual".
    if (init?.redirect !== "follow" && init?.redirect !== "manual")
      throw new TypeError("Invalid redirect value");
    return new Response(null, { status: 302, headers: { location: "https://login.example/" } });
  };
  const proxy = new ImtaktProxy(
    "https://imtakt.test",
    "https://netnou.test",
    fetcher,
    () => now * 1000,
  );
  const res = await proxy.handle(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
    }),
  );
  expect(seen).toEqual(["manual"]);
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({
    id: 7,
    error: { message: "ImTakt upstream unavailable" },
  });
});

const swbStop = {
  title: "Bundesrechnungshof/Auswärtiges Amt (Bonn)",
  vrsnr: "61208",
  class: "Stop",
  centerx: "7.111573",
  centery: "50.725561",
};
const swbRow = (line: string, time: number, extra: Record<string, unknown> = {}) => ({
  time,
  realtime: time,
  cancelled: false,
  headsign: "Tannenbusch Mitte",
  line: { name: line, type: "Strassenbahn" },
  ...extra,
});
const running = { ...departure, cancelled: false };
test("a tram or bus run missing from the SWB board inside its time range is cancelled", async () => {
  for (const mode of ["tram", "bus"]) {
    const kind = mode === "tram" ? "Strassenbahn" : "Bus";
    const row = (name: string, t: number) => swbRow(name, t, { line: { name, type: kind } });
    const kept = {
      ...fullStatus.departures[0],
      line: { name: "16", mode },
      plannedTime: iso(dep - 300),
    };
    const { proxy } = mock({
      original: {
        ...fullStatus,
        departures: [kept, { ...fullStatus.departures[0], line: { name: "63", mode } }],
      },
      departures: [running],
      // The 63 runs again only after the board's range ends; a bus line
      // counts only when the board lists it at all.
      swb: {
        search: [swbStop],
        board: [row("16", dep - 300), row("16", dep + 300), row("63", dep + 3600)],
      },
    });
    const data = await call(proxy, "status", { view: "full" });
    expect(data.departures).toHaveLength(2);
    expect(data.departures[0]).toMatchObject({
      line: { name: "16" },
      operationalStatus: "realtime",
      enrichment: { source: "swb" },
    });
    expect(data.departures[1]).toMatchObject({
      line: { name: "63" },
      cancelled: true,
      operationalStatus: "cancelled",
      enrichment: {
        source: "swb",
        reason: "not_in_operator_board",
        basis: {
          stop: { id: "61208", name: "Bundesrechnungshof/Auswärtiges Amt (Bonn)" },
          boardFrom: iso(dep - 300),
          boardTo: iso(dep + 3600),
        },
      },
    });
  }
});
test("a run stays undecided when the board lacks its product, or its bus line entirely", async () => {
  const bus = {
    ...fullStatus,
    departures: [{ ...fullStatus.departures[0], line: { name: "554", mode: "bus" } }],
  };
  const { proxy: busProxy } = mock({
    original: bus,
    departures: [running],
    swb: {
      search: [swbStop],
      board: [
        swbRow("600", dep - 300, { line: { name: "600", type: "Bus" } }),
        swbRow("600", dep + 300, { line: { name: "600", type: "Bus" } }),
      ],
    },
  });
  expect((await call(busProxy, "status", { view: "full" })).departures[0].enrichment.source).toBe(
    "oepnv.live",
  );
  const { proxy } = mock({
    original: fullStatus,
    departures: [running],
    swb: {
      search: [swbStop],
      board: [
        swbRow("600", dep - 300, { line: { name: "600", type: "Bus" } }),
        swbRow("600", dep + 300, { line: { name: "600", type: "Bus" } }),
      ],
    },
  });
  const data = await call(proxy, "status", { view: "full" });
  expect(data.departures).toHaveLength(1);
  expect(data.departures[0].enrichment.source).toBe("oepnv.live");
});
test("SWB cancellation flag and SWB delay decide over ÖPNV.live", async () => {
  for (const [row, status] of [
    [swbRow("63", dep, { cancelled: true }), "cancelled"],
    [swbRow("63", dep, { realtime: dep + 120 }), "realtime"],
  ] as const) {
    const { proxy } = mock({
      original: fullStatus,
      departures: [running],
      swb: { search: [swbStop], board: [row] },
    });
    const data = await call(proxy, "status", { view: "full" });
    expect(data.departures[0]).toMatchObject({
      operationalStatus: status,
      enrichment: { source: "swb" },
    });
    if (status === "realtime") expect(data.departures[0].effectiveDelayMinutes).toBe(2);
  }
});
test("SWB outside the board range, unmatched stop or down falls back to ÖPNV.live", async () => {
  for (const swb of [
    { search: [swbStop], board: [swbRow("16", dep + 60), swbRow("16", dep + 600)] },
    { search: [{ ...swbStop, title: "Colmantstr./Hbf (Bonn)" }], board: [] },
    { down: true },
  ]) {
    const { proxy } = mock({ original: fullStatus, departures: [running], swb });
    const data = await call(proxy, "status", { view: "full" });
    expect(data.departures[0]).toMatchObject({
      operationalStatus: "unknown",
      enrichment: { source: "oepnv.live" },
    });
  }
});
test("journeys and compact options riding a run SWB does not operate are unusable", async () => {
  const board = { search: [swbStop], board: [swbRow("16", dep - 60), swbRow("16", dep + 60)] };
  const full = await call(
    mock({ original: fullPlan, departures: [running], swb: board }).proxy,
    "plan",
    { view: "full" },
  );
  expect(full.journeys[0]).toMatchObject({
    usable: false,
    cancelled: true,
    operationalStatus: "cancelled",
    enrichment: { legs: [{ source: "swb", reason: "not_in_operator_board" }] },
  });
  const compact = await call(mock({ departures: [running], swb: board }).proxy, "plan", {
    from: a.name,
    to: b.name,
  });
  expect(compact.options[0]).toMatchObject({ usable: false, operationalStatus: "cancelled" });
});
test("a run SWB flags as cancelled stays, marked cancelled", async () => {
  const { proxy } = mock({
    original: fullPlan,
    departures: [running],
    swb: { search: [swbStop], board: [swbRow("63", dep, { cancelled: true })] },
  });
  const data = await call(proxy, "plan", { view: "full" });
  expect(data.journeys[0]).toMatchObject({
    usable: false,
    operationalStatus: "cancelled",
    enrichment: { legs: [{ source: "swb", reason: "operator_cancelled" }] },
  });
});
test("a run ImTakt reports in realtime, or one leaving now, is not marked not operated", async () => {
  for (const departure of [
    { ...fullStatus.departures[0], realTime: true },
    { ...fullStatus.departures[0], plannedTime: iso(now + 30) },
  ]) {
    const { proxy } = mock({
      original: { ...fullStatus, departures: [departure] },
      departures: [running],
      swb: { search: [swbStop], board: [swbRow("16", now - 300), swbRow("16", dep + 600)] },
    });
    const data = await call(proxy, "status", { view: "full" });
    expect(data.departures[0].operationalStatus).not.toBe("cancelled");
  }
});
