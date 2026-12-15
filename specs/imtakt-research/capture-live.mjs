// #36: live capture from the reachable live source (Transitous/MOTIS via
// motis-fptf-client) as an independent matching counterpart to IRIS/piebro.
// Service day 2026-12-14 has a complete piebro raw partition; 2026-12-15 is
// captured as well for a rerun once the piebro raw partition is published.
// Usage: bun install && bun capture-live.mjs [YYYY-MM-DD ...]
// Output: results/live-capture-<day>.json (full FPTF responses).
import { createClient } from "@motis-project/motis-fptf-client";
import { profile as transitousProfile } from "@motis-project/motis-fptf-client/p/transitous/index.js";
import { writeFileSync, mkdirSync } from "node:fs";

const client = createClient(
  transitousProfile,
  "sphr2k-mcp-imtakt-research https://github.com/sphr2k/mcp",
);
const days = process.argv.slice(2).length ? process.argv.slice(2) : ["2026-12-14", "2026-12-15"];
const stationQueries = [
  "Frankfurt (Main) Hbf",
  "Stuttgart Hbf",
  "Mannheim Hbf",
  "München Hbf",
  "Hannover Hbf",
  "Köln Hbf",
];
const journeySpecs = [
  ["Frankfurt (Main) Hbf", "Stuttgart Hbf", "06:00"],
  ["Frankfurt (Main) Hbf", "Stuttgart Hbf", "10:00"],
  ["Frankfurt (Main) Hbf", "Mannheim Hbf", "16:00"],
  ["München Hbf", "Stuttgart Hbf", "08:00"],
  ["Hannover Hbf", "Frankfurt (Main) Hbf", "07:00"],
  ["Köln Hbf", "Frankfurt (Main) Hbf", "09:00"],
  ["Frankfurt (Main) Hbf", "Köln Hbf", "13:00"],
  ["Stuttgart Hbf", "München Hbf", "15:00"],
];
const boardStations = ["Frankfurt (Main) Hbf", "Stuttgart Hbf", "München Hbf"];
const boardTimes = ["07:00", "12:00", "17:00"];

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
          results: 15,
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
      trips[id] = await client.trip(id, {
        when: meta.when ? new Date(meta.when) : at("08:00"),
        stopovers: true,
      });
    } catch (e) {
      trips[id] = { error: JSON.stringify(e).slice(0, 300), requestedLine: meta.line };
    }
  }
  const out = {
    capturedAt: new Date().toISOString(),
    serviceDay: day,
    stations,
    resolutions,
    queries,
    trips,
  };
  mkdirSync(new URL("./results", import.meta.url), { recursive: true });
  writeFileSync(
    new URL(`./results/live-capture-${day}.json`, import.meta.url),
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
