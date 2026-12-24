// #36 OpenBoards live capture: departure and arrival boards for the dev station set,
// one 30-minute window per round, rounds every 30 minutes.
// Credentials come from the environment only:
//   doppler run --project mcp-gateway --config prd \
//     --only-secrets DB_API_CLIENT_ID --only-secrets DB_API_KEY -- node capture-openboards.mjs [rounds]
// Output: results/openboards-capture-<YYYY-MM-DD>-<HHMM>.jsonl.gz (start time, Europe/Berlin), one JSON line per board call.
import { createWriteStream } from "node:fs";
import { createGzip } from "node:zlib";

const BASE = "https://apis.deutschebahn.com/db-api-marketplace/apis/open-boards/v1";
const STATIONS = {
  "Frankfurt (Main) Hbf": "8000105",
  "Stuttgart Hbf": "8000096",
  "Mannheim Hbf": "8000244",
  "München Hbf": "8000261",
  "Hannover Hbf": "8000152",
  "Köln Hbf": "8000207",
  "Berlin Hbf": "8011160",
  "Hamburg Hbf": "8002549",
  "Nürnberg Hbf": "8000284",
  "Leipzig Hbf": "8010205",
  "Dortmund Hbf": "8000080",
  "Düsseldorf Hbf": "8000085",
  "Dresden Hbf": "8010085",
  "Würzburg Hbf": "8000260",
};
const ROUNDS = Number(process.argv[2] || 12);
const WINDOW_MS = 30 * 60e3;
const { DB_API_CLIENT_ID: id, DB_API_KEY: key } = process.env;
if (!id || !key) throw new Error("DB_API_CLIENT_ID and DB_API_KEY must be set (doppler run)");

// Berlin date/time from parts: minimal ICU builds ignore the locale argument
const berlin = Object.fromEntries(
  new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(new Date())
    .map((p) => [p.type, p.value]),
);
const day = `${berlin.year}-${berlin.month}-${berlin.day}`;
const hhmm = `${berlin.hour}${berlin.minute}`;
const gz = createGzip();
gz.pipe(
  createWriteStream(
    new URL(`./results/openboards-capture-${day}-${hhmm}.jsonl.gz`, import.meta.url),
  ),
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function board(kind, eva, start) {
  const body = {
    stopPlaceOrStation: { evaNumbers: [eva], boardConfigurations: ["NONE"] },
    timeWindow: {
      timeStart: start.toISOString(),
      timeEnd: new Date(start.getTime() + WINDOW_MS).toISOString(),
    },
    maxEntriesPerTransportType: 50,
    maxViaStops: 50,
    languages: ["deu"],
  };
  const t0 = Date.now();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`${BASE}/${kind}`, {
        method: "POST",
        headers: {
          "DB-Client-Id": id,
          "DB-Api-Key": key,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      const json = r.ok ? JSON.parse(text) : null;
      return {
        status: r.status,
        ms: Date.now() - t0,
        attempt,
        json,
        error: r.ok ? null : text.slice(0, 300),
      };
    } catch (e) {
      if (attempt === 3)
        return {
          status: 0,
          ms: Date.now() - t0,
          attempt,
          json: null,
          error: String(e).slice(0, 300),
        };
      await sleep(2000 * attempt);
    }
  }
}

for (let round = 0; round < ROUNDS; round++) {
  const start = new Date(Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS);
  let calls = 0;
  let entries = 0;
  let failed = 0;
  let truncated = 0;
  for (const [name, eva] of Object.entries(STATIONS)) {
    for (const kind of ["departures", "arrivals"]) {
      const res = await board(kind, eva, start);
      calls++;
      const list = res.json?.[kind] ?? [];
      entries += list.length;
      if (res.status !== 200) failed++;
      const perType = {};
      for (const e of list) perType[e.transport?.type] = (perType[e.transport?.type] ?? 0) + 1;
      const capped = Object.entries(perType)
        .filter(([, n]) => n >= 50)
        .map(([t]) => t);
      if (capped.length) truncated++;
      gz.write(
        JSON.stringify({
          capturedAt: new Date().toISOString(),
          round,
          kind,
          station: name,
          eva,
          windowStart: start.toISOString(),
          status: res.status,
          ms: res.ms,
          attempt: res.attempt,
          error: res.error,
          capped,
          meta: res.json?.meta ?? null,
          entries: list,
        }) + "\n",
      );
      await sleep(200);
    }
  }
  console.log(
    `${new Date().toISOString()} round ${round + 1}/${ROUNDS} window ${start.toISOString()} calls=${calls} entries=${entries} failed=${failed} capped=${truncated}`,
  );
  await new Promise((r) => gz.flush(r));
  if (round + 1 < ROUNDS) await sleep(Math.max(0, start.getTime() + WINDOW_MS - Date.now() + 5e3));
}
gz.end();
console.log("DONE");
