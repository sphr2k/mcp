// #36 Worker-egress probe (temporary): can a Cloudflare Worker reach DB Vendo?
// Deploy, call once with the x-probe header, record the JSON, delete the Worker.
// db-vendo-client is imported lazily: a static import that throws at module load
// would turn the whole Worker into an opaque 1101 instead of a recorded finding.

const loaders = {
  db: () => import("db-vendo-client/p/db/index.js"),
  dbnav: () => import("db-vendo-client/p/dbnav/index.js"),
  dbweb: () => import("db-vendo-client/p/dbweb/index.js"),
  dbris: () => import("db-vendo-client/p/dbris/index.js"),
};
const UA = "sphr2k-mcp-imtakt-research https://github.com/sphr2k/mcp";
const raw = async (name, url, init) => {
  const t0 = Date.now();
  try {
    const r = await fetch(url, init);
    const body = (await r.text()).slice(0, 160);
    return { name, status: r.status, ms: Date.now() - t0, server: r.headers.get("server"), body };
  } catch (e) {
    return { name, error: String(e?.message || e).slice(0, 200), ms: Date.now() - t0 };
  }
};

export default {
  async fetch(req) {
    try {
      return await handle(req);
    } catch (e) {
      return Response.json({ fatal: String(e?.stack || e).slice(0, 1500) }, { status: 500 });
    }
  },
};

async function handle(req) {
  {
    if (req.headers.get("x-probe") !== "<PROBE_KEY>")
      return new Response("not found", { status: 404 });
    const mode = new URL(req.url).searchParams.get("mode") || "all";
    const when = new Date(Date.now() + 3600e3);
    const out = {
      at: new Date().toISOString(),
      colo: req.cf?.colo ?? null,
      country: req.cf?.country ?? null,
      raw: [],
      profiles: {},
    };
    if (mode !== "lib")
      out.raw.push(
        await raw(
          "services-bahn GET location/search",
          "https://app.services-bahn.de/mob/location/search?q=Frankfurt",
          { headers: { "User-Agent": "okhttp/4.12.0" } },
        ),
        await raw(
          "services-bahn POST bahnhofstafel",
          "https://app.services-bahn.de/mob/bahnhofstafel/abfahrt",
          {
            method: "POST",
            headers: {
              "User-Agent": "okhttp/4.12.0",
              "Content-Type": "application/x.db.vendo.mob.bahnhofstafeln.v2+json",
              Accept: "application/x.db.vendo.mob.bahnhofstafeln.v2+json",
            },
            body: JSON.stringify({
              anfragezeit: "10:00",
              datum: new Date().toISOString().slice(0, 10),
              ursprungsBahnhofId: "A=1@O=Frankfurt(Main)Hbf@L=8000105@",
              verkehrsmittel: ["ALL"],
            }),
          },
        ),
        await raw(
          "int.bahn.de GET",
          "https://int.bahn.de/web/api/reiseloesung/orte?suchbegriff=Frankfurt&typ=ALL&limit=3",
          { headers: { "User-Agent": UA, Accept: "application/json" } },
        ),
        await raw(
          "apis.deutschebahn.com (dbris)",
          "https://apis.deutschebahn.com/db-api-marketplace/apis/ris-boards/v1/public/departures/8000105",
          { headers: { "User-Agent": UA } },
        ),
        await raw(
          "transitous",
          "https://api.transitous.org/api/v1/geocode?text=Frankfurt&lang=de",
          { headers: { "User-Agent": UA } },
        ),
      );
    if (mode !== "raw")
      for (const name of ["db", "dbnav", "dbweb", "dbris"]) {
        const t0 = Date.now();
        try {
          const { createClient } = await import("db-vendo-client");
          const { profile } = await loaders[name]();
          const client = createClient(profile, UA);
          const d = await client.departures("8000105", { when, duration: 60, results: 3 });
          out.profiles[name] = {
            ok: true,
            n: d.departures?.length ?? 0,
            ms: Date.now() - t0,
            sample: d.departures?.[0]?.line?.name ?? null,
          };
        } catch (e) {
          out.profiles[name] = {
            ok: false,
            error: String(e?.message || e).slice(0, 200),
            ms: Date.now() - t0,
          };
        }
      }
    return Response.json(out);
  }
}
