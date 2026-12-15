// #36: live capture from the reachable live source (Transitous/MOTIS via
// motis-fptf-client) as an independent matching counterpart to IRIS/piebro.
// Service day 2026-12-14 has a complete piebro raw partition; 2026-12-15 is
// captured as well for a rerun once the piebro raw partition is published.
// Usage: bun install && bun capture-live.mjs [YYYY-MM-DD ...]
// Output: results/live-capture-<day>.json (resolutions, query summaries and the full
// slimmed trip stopovers; raw FPTF responses are not stored).
import { createClient } from "@motis-project/motis-fptf-client";
import { profile as transitousProfile } from "@motis-project/motis-fptf-client/p/transitous/index.js";
import { writeFileSync, mkdirSync } from "node:fs";

const client = createClient(
  transitousProfile,
  "sphr2k-mcp-imtakt-research https://github.com/sphr2k/mcp",
);
const days = process.argv.slice(2).length ? process.argv.slice(2) : ["2026-12-14", "2026-12-15"];
// CAPTURE_SET=holdout selects stations/corridors disjoint from the development set
// (fresh counter-check after the ground truth and rules were frozen).
const sets = {
  dev: {
    stations: [
      "Frankfurt (Main) Hbf",
      "Stuttgart Hbf",
      "Mannheim Hbf",
      "München Hbf",
      "Hannover Hbf",
      "Köln Hbf",
      "Berlin Hbf",
      "Hamburg Hbf",
      "Nürnberg Hbf",
      "Leipzig Hbf",
      "Dortmund Hbf",
      "Düsseldorf Hbf",
      "Dresden Hbf",
      "Würzburg Hbf",
    ],
    corridors: [
      ["Frankfurt (Main) Hbf", "Stuttgart Hbf"],
      ["Frankfurt (Main) Hbf", "Mannheim Hbf"],
      ["München Hbf", "Stuttgart Hbf"],
      ["Hannover Hbf", "Frankfurt (Main) Hbf"],
      ["Köln Hbf", "Frankfurt (Main) Hbf"],
      ["Berlin Hbf", "Hamburg Hbf"],
      ["Berlin Hbf", "Leipzig Hbf"],
      ["Berlin Hbf", "Hannover Hbf"],
      ["Hamburg Hbf", "Hannover Hbf"],
      ["Nürnberg Hbf", "München Hbf"],
      ["Nürnberg Hbf", "Würzburg Hbf"],
      ["Würzburg Hbf", "Frankfurt (Main) Hbf"],
      ["Köln Hbf", "Dortmund Hbf"],
      ["Düsseldorf Hbf", "Köln Hbf"],
      ["Leipzig Hbf", "Dresden Hbf"],
      ["Leipzig Hbf", "Nürnberg Hbf"],
    ],
  },
  holdout: {
    stations: [
      "Bremen Hbf",
      "Karlsruhe Hbf",
      "Freiburg (Breisgau) Hbf",
      "Essen Hbf",
      "Münster (Westf) Hbf",
      "Bielefeld Hbf",
      "Erfurt Hbf",
      "Augsburg Hbf",
      "Ulm Hbf",
      "Regensburg Hbf",
      "Kiel Hbf",
      "Koblenz Hbf",
      "Mainz Hbf",
      "Hamburg Hbf",
      "Hannover Hbf",
      "Köln Hbf",
      "Dortmund Hbf",
      "Stuttgart Hbf",
      "München Hbf",
      "Nürnberg Hbf",
      "Mannheim Hbf",
      "Leipzig Hbf",
    ],
    corridors: [
      ["Bremen Hbf", "Hamburg Hbf"],
      ["Bremen Hbf", "Hannover Hbf"],
      ["Bremen Hbf", "Münster (Westf) Hbf"],
      ["Essen Hbf", "Dortmund Hbf"],
      ["Essen Hbf", "Köln Hbf"],
      ["Münster (Westf) Hbf", "Dortmund Hbf"],
      ["Bielefeld Hbf", "Hannover Hbf"],
      ["Bielefeld Hbf", "Dortmund Hbf"],
      ["Karlsruhe Hbf", "Mannheim Hbf"],
      ["Karlsruhe Hbf", "Stuttgart Hbf"],
      ["Freiburg (Breisgau) Hbf", "Karlsruhe Hbf"],
      ["Mainz Hbf", "Koblenz Hbf"],
      ["Koblenz Hbf", "Köln Hbf"],
      ["Augsburg Hbf", "München Hbf"],
      ["Ulm Hbf", "Stuttgart Hbf"],
      ["Ulm Hbf", "Augsburg Hbf"],
      ["Regensburg Hbf", "Nürnberg Hbf"],
      ["Erfurt Hbf", "Leipzig Hbf"],
      ["Erfurt Hbf", "Nürnberg Hbf"],
      ["Kiel Hbf", "Hamburg Hbf"],
    ],
  },
};
const setName = process.env.CAPTURE_SET || "dev";
const stationQueries = sets[setName].stations;
const corridors = sets[setName].corridors;
const journeyTimes = ["06:00", "09:30", "13:00", "16:30"];
const journeySpecs = corridors.flatMap(([from, to]) => [
  ...journeyTimes.map((hm) => [from, to, hm]),
  ...journeyTimes.slice(0, 2).map((hm) => [to, from, hm]),
]);
const boardStations = stationQueries;
const boardTimes = ["07:00", "11:00", "15:00", "19:00"];

// Station resolution by verified exact name (review point PR #37: the first
// station hit is unreliable — "Köln Hbf" previously resolved to Aachen Hbf).
// Score: exact normalized name (Hbf -> Hauptbahnhof expanded) > prefix > contains;
// tie-break by feed preference (de-/at-Railway over foreign feeds). Fail loudly
// instead of silently using a wrong station. Resolution diagnostics are stored.
const normalizeName = (s) =>
  s
    .toLowerCase()
    .replace(/\bhbf\b/g, "hauptbahnhof")
    .replace(/[^a-z0-9äöüß]/g, "");
const resolveStation = async (q) => {
  // Direct MOTIS geocode: motis-fptf locations() returns only one station hit
  // per query and picks wrong ones (Köln -> Aachen). Geocode lists all matches.
  const text = q.replace(/\bHbf\b/g, "Hauptbahnhof");
  const res = await fetch(
    `https://api.transitous.org/api/v1/geocode?text=${encodeURIComponent(text)}&lang=de`,
    { headers: { "User-Agent": "sphr2k-mcp-imtakt-research" } },
  );
  const all = await res.json();
  const want = normalizeName(q);
  const scored = all
    .filter((l) => l.type === "STOP")
    .map((l) => {
      const n = normalizeName(l.name || "");
      const score = n === want ? 3 : n.startsWith(want) ? 2 : n.includes(want) ? 1 : 0;
      const feedPenalty = /^(de-|at-Railway)/.test(l.id || "") ? 0 : 1;
      return { loc: { type: "station", id: l.id, name: l.name }, score, feedPenalty };
    })
    .sort((a, b) => b.score - a.score || a.feedPenalty - b.feedPenalty);
  const best = scored[0];
  const diag = {
    chosenName: best?.loc.name ?? null,
    chosenId: best?.loc.id ?? null,
    score: best?.score ?? 0,
    candidates: scored.map((s) => ({ name: s.loc.name, id: s.loc.id, score: s.score })),
  };
  if (!best || best.score < 3) throw new Error(`no verified exact station for "${q}"`);
  return { station: best.loc, diag };
};

// The benchmark needs only line identity and planned stop times per stopover; the full
// FPTF trip (polylines, remarks, realtime) is ~10x larger and not committed.
const slimTrip = (r) => {
  const t = r.trip || {};
  return {
    trip: {
      id: t.id,
      line: { name: t.line?.name, productName: t.line?.productName },
      stopovers: (t.stopovers || []).map((s) => ({
        stop: {
          name: s.stop?.name,
          station: { id: s.stop?.station?.id, name: s.stop?.station?.name },
        },
        plannedArrival: s.plannedArrival,
        plannedDeparture: s.plannedDeparture,
      })),
    },
  };
};

for (const day of days) {
  const at = (hm) => new Date(`${day}T${hm}:00+01:00`);
  const stations = {};
  const resolutions = {};
  for (const q of stationQueries) {
    try {
      const { station, diag } = await resolveStation(q);
      stations[q] = station;
      resolutions[q] = diag;
    } catch (e) {
      stations[q] = { error: String(e.message || e).slice(0, 200) };
      resolutions[q] = { error: String(e.message || e).slice(0, 200) };
    }
  }
  const queries = [];
  const tripIds = new Map();
  for (const [from, to, hm] of journeySpecs) {
    try {
      const r = await client.journeys(stations[from], stations[to], {
        departure: at(hm),
        results: 3,
        stopovers: true,
      });
      queries.push({ kind: "journeys", from, to, at: hm, response: r });
      for (const j of r.journeys || [])
        for (const leg of j.legs || [])
          if (leg.tripId)
            tripIds.set(leg.tripId, {
              when: leg.plannedDeparture || leg.departure,
              line: leg.line,
            });
    } catch (e) {
      queries.push({ kind: "journeys", from, to, at: hm, error: JSON.stringify(e).slice(0, 300) });
    }
  }
  for (const st of boardStations)
    for (const hm of boardTimes) {
      try {
        const r = await client.departures(stations[st], {
          when: at(hm),
          duration: 60,
          results: 25,
        });
        queries.push({ kind: "departures", station: st, at: hm, response: r });
        for (const d of r.departures || [])
          if (d.tripId) tripIds.set(d.tripId, { when: d.plannedWhen || d.when, line: d.line });
      } catch (e) {
        queries.push({
          kind: "departures",
          station: st,
          at: hm,
          error: JSON.stringify(e).slice(0, 300),
        });
      }
    }
  const trips = {};
  for (const [id, meta] of tripIds) {
    try {
      trips[id] = slimTrip(
        await client.trip(id, {
          when: meta.when ? new Date(meta.when) : at("08:00"),
          stopovers: true,
        }),
      );
    } catch (e) {
      trips[id] = { error: JSON.stringify(e).slice(0, 300), requestedLine: meta.line };
    }
  }
  const out = {
    capturedAt: new Date().toISOString(),
    serviceDay: day,
    stations,
    resolutions,
    queries: queries.map((q) =>
      q.response
        ? {
            kind: q.kind,
            from: q.from,
            to: q.to,
            station: q.station,
            at: q.at,
            results: (q.response.journeys || q.response.departures || []).length,
          }
        : q,
    ),
    trips,
  };
  mkdirSync(new URL("./results", import.meta.url), { recursive: true });
  writeFileSync(
    new URL(
      `./results/live-capture${setName === "dev" ? "" : "-" + setName}-${day}.json`,
      import.meta.url,
    ),
    JSON.stringify(out, null, 1),
  );
  console.log(
    day,
    "queries:",
    queries.length,
    "unique trips:",
    tripIds.size,
    "trip errors:",
    Object.values(trips).filter((t) => t.error).length,
  );
}
