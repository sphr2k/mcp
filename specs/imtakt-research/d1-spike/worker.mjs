// #36 temporary D1 latency probe: random point lookups against the remote D1 from inside a Worker.
const KEY = "<PROBE_KEY>";
const pct = (a, p) =>
  a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const summarize = (a) => ({
  n: a.length,
  p50_ms: +pct(a, 0.5).toFixed(2),
  p95_ms: +pct(a, 0.95).toFixed(2),
  max_ms: +Math.max(...a).toFixed(2),
});
const TYPES = ["ICE", "IC", "EC", "RE", "RB", "S", "IRE", "FLX"];

async function timed(fn, n) {
  const t = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn(i);
    t.push(performance.now() - t0);
  }
  return t;
}
async function handle(req, env) {
  if (req.headers.get("x-probe") !== KEY) return new Response("not found", { status: 404 });
  const rnd = () => Math.random();
  const key = () => [
    8000000 + Math.floor(rnd() * 5400),
    TYPES[Math.floor(rnd() * 8)],
    Math.floor(rnd() * 7),
  ];
  const out = { at: new Date().toISOString(), colo: req.cf?.colo ?? null };
  const cold = performance.now();
  await env.DB.prepare("SELECT 1").first();
  out.first_query_ms = +(performance.now() - cold).toFixed(2);
  out.point = summarize(
    await timed(async () => {
      const [eva, t, dow] = key();
      await env.DB.prepare(
        "SELECT n, n_cancelled, n_ran, p50, p80, p90 FROM stop_stats WHERE eva=?1 AND train_type=?2 AND ev='arrival' AND dow=?3",
      )
        .bind(eva, t, dow)
        .first();
    }, 200),
  );
  out.station_all = summarize(
    await timed(async () => {
      await env.DB.prepare(
        "SELECT train_type, dow, ev, n, p50, p80, p90 FROM stop_stats WHERE eva=?1",
      )
        .bind(8000000 + Math.floor(rnd() * 5400))
        .all();
    }, 100),
  );
  out.batch_of_6 = summarize(
    await timed(async () => {
      await env.DB.batch(
        Array.from({ length: 6 }, () => {
          const [eva, t, dow] = key();
          return env.DB.prepare(
            "SELECT n, p50, p80, p90 FROM stop_stats WHERE eva=?1 AND train_type=?2 AND ev='departure' AND dow=?3",
          ).bind(eva, t, dow);
        }),
      );
    }, 50),
  );
  const c = await env.DB.prepare("SELECT count(*) AS c FROM stop_stats").first();
  out.rows = c.c;
  return Response.json(out);
}
export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return Response.json({ fatal: String(e?.stack || e).slice(0, 1200) }, { status: 500 });
    }
  },
};
