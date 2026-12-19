// #36: live DB-Vendo identity inventory.
// Usage: bun install && bun capture-vendo.mjs [departureIso]
// For each profile (db, dbnav, dbweb, dbris) calls departures/arrivals/journeys/trip
// via db-vendo-client@6.11.3 and records which identity fields are actually present
// (tripId, line.fahrtNr, line.id, product/operator, planned vs realtime times, stopovers).
// Output: results/vendo-capture.json (summary inventory, no full payloads).
import { createClient } from "db-vendo-client";
import { profile as dbProfile } from "db-vendo-client/p/db/index.js";
import { profile as dbnavProfile } from "db-vendo-client/p/dbnav/index.js";
import { profile as dbwebProfile } from "db-vendo-client/p/dbweb/index.js";
import { profile as dbrisProfile } from "db-vendo-client/p/dbris/index.js";
import { writeFileSync, mkdirSync } from "node:fs";

const profiles = { db: dbProfile, dbnav: dbnavProfile, dbweb: dbwebProfile, dbris: dbrisProfile };
const when = new Date(process.argv[2] || Date.now());
const station = "8000105"; // Frankfurt (Main) Hbf

const keys = (o, names) => Object.fromEntries(names.map((n) => [n, o?.[n] ?? null]));
const lineKeys = (l) => keys(l, ["id", "fahrtNr", "name", "productName", "product", "adminCode"]);

async function attempt(name, fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 300) };
  }
}

const out = { capturedAt: new Date().toISOString(), when: when.toISOString(), profiles: {} };
for (const [name, profile] of Object.entries(profiles)) {
  const client = createClient(profile, "sphr2k-mcp-imtakt-research https://github.com/sphr2k/mcp");
  const r = { departures: null, arrivals: null, journeys: null, trip: null };
  const deps = await attempt(name, () =>
    client.departures(station, { when, duration: 60, results: 5 }),
  );
  r.departures = deps.ok
    ? {
        n: deps.data.departures?.length ?? 0,
        sample: deps.data.departures?.[0]
          ? {
              tripId: deps.data.departures[0].tripId,
              line: lineKeys(deps.data.departures[0].line),
              plannedWhen: deps.data.departures[0].plannedWhen,
              when: deps.data.departures[0].when,
            }
          : null,
      }
    : deps;
  const arrs = await attempt(name, () =>
    client.arrivals(station, { when, duration: 60, results: 5 }),
  );
  r.arrivals = arrs.ok ? { n: arrs.data.arrivals?.length ?? 0 } : arrs;
  const jour = await attempt(name, () =>
    client.journeys("8000105", "8000096", { departure: when, results: 2, stopovers: true }),
  );
  r.journeys = jour.ok
    ? {
        n: jour.data.journeys?.length ?? 0,
        leg0: jour.data.journeys?.[0]?.legs?.[0]
          ? {
              tripId: jour.data.journeys[0].legs[0].tripId,
              line: lineKeys(jour.data.journeys[0].legs[0].line),
              plannedDeparture: jour.data.journeys[0].legs[0].plannedDeparture,
              stopovers: jour.data.journeys[0].legs[0].stopovers?.length ?? null,
            }
          : null,
      }
    : jour;
  const leg = jour.ok ? jour.data.journeys?.[0]?.legs?.[0] : null;
  if (leg?.tripId) {
    const tr = await attempt(name, () => client.trip(leg.tripId, { when }));
    r.trip = tr.ok
      ? {
          tripId: tr.data.trip?.id ?? null,
          stopovers: tr.data.trip?.stopovers?.length ?? null,
          line: lineKeys(tr.data.trip?.line),
        }
      : tr;
  }
  out.profiles[name] = r;
  console.log(name, JSON.stringify(r).slice(0, 400));
}
mkdirSync(new URL("./results", import.meta.url), { recursive: true });
writeFileSync(
  new URL("./results/vendo-capture.json", import.meta.url),
  JSON.stringify(out, null, 1),
);
