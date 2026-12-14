import { expect, test } from "bun:test";
import { Netnou, StationIndex, resolve, type Stop, type Fetcher } from "./netnou";
const modes = [
  "subway",
  "tram",
  "bus",
  "suburban",
  "regional",
  "longdistance",
  "ferry",
  "cable",
  "other",
];
function fixture(stops: Stop[]) {
  let prevLat = 0,
    prevLon = 0;
  const lat: number[] = [],
    lon: number[] = [];
  for (const s of stops) {
    const y = Math.round(s.lat * 1e5),
      x = Math.round(s.lon * 1e5);
    lat.push(y - prevLat);
    lon.push(x - prevLon);
    prevLat = y;
    prevLon = x;
  }
  return {
    modes,
    stations: {
      names: stops.map((s) => s.name).join("\n"),
      lat,
      lon,
      modes: stops.map((s) => s.modes.reduce((v, m) => v | (1 << modes.indexOf(m)), 0)),
      town: stops.map((_, i) => i),
      towns: stops.map((s) => s.town),
    },
  };
}
const bonn = {
  name: "Bonn Bundesrechnungshof/Auswärtiges Amt",
  town: "Bonn",
  lat: 50.72556,
  lon: 7.11158,
  modes: ["tram"],
};
const hamburg = {
  name: "Hamburg, Jungfernstieg",
  town: "Hamburg",
  lat: 53.552,
  lon: 9.994,
  modes: ["suburban"],
};
test("exact match is preferred over equivalent normalized aliases", () => {
  const stops = [
    bonn,
    { ...bonn, name: "Bundesrechnungshof/Auswärtiges Amt, Bonn", lat: 50.72557 },
  ];
  expect(
    resolve(new StationIndex(fixture(stops)), { ...bonn, name: bonn.name.toUpperCase() }),
  ).toMatchObject({ status: "matched", method: "exact", stop: bonn });
});
test("local normalized name handles city, punctuation and transport mode aliases", () => {
  expect(
    resolve(new StationIndex(fixture([hamburg])), {
      ...hamburg,
      name: "Jungfernstieg",
      modes: ["rail"],
    }),
  ).toMatchObject({ status: "matched", method: "normalized", stop: hamburg });
});
test("fuzzy fallback handles suffix, requires threshold and margin", () => {
  const target = { ...bonn, name: "Leipzig, Waldplatz, Arena", town: "Leipzig" };
  const input = { ...bonn, name: "Leipzig, Waldplatz" };
  expect(resolve(new StationIndex(fixture([target])), input)).toMatchObject({
    status: "matched",
    method: "wratio",
  });
  expect(
    resolve(
      new StationIndex(fixture([target, { ...target, name: "Leipzig, Waldplatz, Stadion" }])),
      input,
    ),
  ).toMatchObject({ status: "ambiguous" });
  expect(
    resolve(new StationIndex(fixture([target])), { ...input, name: "Kreuzweg" }),
  ).toMatchObject({ status: "not_found" });
});
test("duplicates fail closed and mode and radius filters precede matching", () => {
  expect(resolve(new StationIndex(fixture([bonn, { ...bonn, lat: 50.7256 }])), bonn)).toMatchObject(
    { status: "ambiguous" },
  );
  expect(
    resolve(
      new StationIndex(
        fixture([
          { ...bonn, lat: 51 },
          { ...bonn, modes: ["bus"], lat: 50.727 },
        ]),
      ),
      bonn,
    ),
  ).toMatchObject({ status: "not_found" });
});
test("preserves skipped-stop cancellation and null delay; invalidates wrong board", async () => {
  let requests = 0,
    wrong = false;
  const mock: Fetcher = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/search") {
      requests++;
      return Response.json(fixture([bonn]), { headers: { ETag: '"test"' } });
    }
    expect(u.pathname).toBe("/api/departures");
    expect(u.searchParams.get("at")).toBe("50.72556,7.11158");
    return Response.json({
      id: "50sc",
      name: wrong ? "other" : bonn.name,
      lat: bonn.lat,
      lon: bonn.lon,
      now: 1797244302,
      departures: [
        {
          trip: "l4sp_20261214",
          line: "63",
          mode: "tram",
          to: "Bonn Tannenbusch Mitte",
          planned: 1797245220,
          delay: null,
          cancelled: true,
        },
      ],
    });
  };
  const api = new Netnou("https://example.test", mock);
  const a = await api.departures(bonn);
  expect(a).toMatchObject({
    status: "matched",
    board: { departures: [{ cancelled: true, delay: null }] },
  });
  expect((await api.find(bonn)).status).toBe("matched");
  expect(requests).toBe(1);
  wrong = true;
  expect(await api.departures(bonn)).toMatchObject({ status: "index_changed" });
  expect((await api.find(bonn)).status).toBe("matched");
  expect(requests).toBe(2);
});
test("malformed feed is rejected", () => {
  const data = fixture([bonn]);
  data.stations.lat = [];
  expect(() => new StationIndex(data)).toThrow();
});

test("revalidates cached index using ETag, replaces it on feed changes", async () => {
  let now = 0;
  let requests = 0;
  const mock: Fetcher = async (_url, init) => {
    requests++;
    if (requests === 1) return Response.json(fixture([bonn]), { headers: { ETag: '"a"' } });
    expect(new Headers(init?.headers).get("If-None-Match")).toBe('"a"');
    if (requests === 2) return new Response(null, { status: 304 });
    return Response.json(fixture([{ ...bonn, name: "Andere Haltestelle" }]), {
      headers: { ETag: '"b"' },
    });
  };
  const api = new Netnou("https://example.test", mock, () => now);
  expect(await api.find(bonn)).toMatchObject({ status: "matched", indexVersion: '"a"' });
  now += 600001;
  expect(await api.find(bonn)).toMatchObject({ status: "matched", indexVersion: '"a"' });
  now += 600001;
  expect(await api.find(bonn)).toMatchObject({ status: "not_found", indexVersion: '"b"' });
  expect(requests).toBe(3);
});

test("close unique exact names may override inconsistent modes with a warning", () => {
  const target = { ...bonn, modes: ["subway"] };
  expect(resolve(new StationIndex(fixture([target])), bonn)).toMatchObject({
    status: "matched",
    method: "exact_mode_mismatch",
    warnings: [{ code: "mode_mismatch", sourceModes: ["tram"], targetModes: ["subway"] }],
  });
  expect(
    resolve(new StationIndex(fixture([target, { ...target, lat: 50.7256 }])), bonn),
  ).toMatchObject({ status: "ambiguous" });
  expect(resolve(new StationIndex(fixture([{ ...target, lat: 50.727 }])), bonn)).toMatchObject({
    status: "not_found",
  });
  expect(
    resolve(new StationIndex(fixture([{ ...target, name: "Bonn Bundesrechnungshof" }])), bonn),
  ).toMatchObject({ status: "not_found" });
  expect(resolve(new StationIndex(fixture([target, bonn])), bonn)).toMatchObject({
    status: "matched",
    method: "exact",
    stop: bonn,
  });
});
