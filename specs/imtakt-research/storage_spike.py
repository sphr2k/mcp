# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""#36 storage/statistics spike: piebro monthly_processed_data (2024-12, ~100 stations)
-> DuckDB aggregates -> SQLite file in D1 shape. Measures aggregate size, import
write time and read-query latency on a small, bounded sample. No remote D1 here:
Cloudflare deployment requires explicit authorization (repo AGENTS.md), so the
remote-import number stays an open item; the SQLite file is the D1-shaped proxy.
Run: uv run specs/imtakt-research/storage_spike.py
"""
import json, sqlite3, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"; RESULTS = ROOT / "results"
CACHE.mkdir(exist_ok=True); RESULTS.mkdir(exist_ok=True)
SRC = CACHE / "processed-2024-12.parquet"
if not SRC.exists():
    urllib.request.urlretrieve(
        "https://huggingface.co/datasets/piebro/deutsche-bahn-data/resolve/main/monthly_processed_data/data-2024-12.parquet", SRC)

def hf_sizes():
    with urllib.request.urlopen("https://huggingface.co/api/datasets/piebro/deutsche-bahn-data/tree/main/monthly_processed_data") as r:
        rows = json.load(r)
    return {x["path"].split("data-")[1][:-8]: x["size"] for x in rows if "data-" in x["path"]}

def main():
    import duckdb
    con = duckdb.connect()
    t0 = time.perf_counter()
    con.execute(f"CREATE VIEW src AS SELECT * FROM '{SRC}'")
    # one row per stop-event; delay uses piebro convention change=planned when no change announced
    con.execute("""
      CREATE TEMP TABLE events AS
      SELECT train_type, CAST(eva AS INTEGER) eva, 'arrival' ev, arrival_planned_time planned,
             coalesce(date_diff('minute', arrival_planned_time, arrival_change_time), 0) delay_min,
             arrival_is_canceled cancelled FROM src WHERE arrival_planned_time IS NOT NULL
      UNION ALL
      SELECT train_type, CAST(eva AS INTEGER) eva, 'departure' ev, departure_planned_time planned,
             coalesce(date_diff('minute', departure_planned_time, departure_change_time), 0) delay_min,
             departure_is_canceled cancelled FROM src WHERE departure_planned_time IS NOT NULL
    """)
    n_events = con.execute("SELECT count(*) FROM events").fetchone()[0]
    # Delay quantiles/buckets ONLY over ran (non-cancelled) events; cancellations
    # are reported separately with the planned-events denominator (n).
    stats = con.execute("""
      SELECT train_type, ev, count(*) n,
             sum(cancelled::int) cancelled,
             quantile_cont(delay_min, 0.5) FILTER (WHERE NOT cancelled) p50,
             quantile_cont(delay_min, 0.8) FILTER (WHERE NOT cancelled) p80,
             quantile_cont(delay_min, 0.9) FILTER (WHERE NOT cancelled) p90,
             avg(CASE WHEN NOT cancelled AND delay_min<=5 THEN 1.0 ELSE 0 END) punctual_le5_all,
             avg(CASE WHEN delay_min<=5 THEN 1.0 ELSE 0 END) FILTER (WHERE NOT cancelled) punctual_le5_ran
      FROM events GROUP BY all ORDER BY train_type, ev
    """).fetchall()
    con.execute("""
      CREATE TEMP TABLE agg AS
      SELECT train_type, eva, cast(extract(dow from planned) AS int) dow, ev,
             count(*) n, sum(cancelled::int) n_cancelled,
             count(*) FILTER (WHERE NOT cancelled) n_ran,
             sum(CASE WHEN NOT cancelled AND delay_min<=0 THEN 1 ELSE 0 END) b_le0,
             sum(CASE WHEN NOT cancelled AND delay_min BETWEEN 1 AND 5 THEN 1 ELSE 0 END) b_1_5,
             sum(CASE WHEN NOT cancelled AND delay_min BETWEEN 6 AND 15 THEN 1 ELSE 0 END) b_6_15,
             sum(CASE WHEN NOT cancelled AND delay_min BETWEEN 16 AND 30 THEN 1 ELSE 0 END) b_16_30,
             sum(CASE WHEN NOT cancelled AND delay_min BETWEEN 31 AND 60 THEN 1 ELSE 0 END) b_31_60,
             sum(CASE WHEN NOT cancelled AND delay_min>60 THEN 1 ELSE 0 END) b_gt60,
             quantile_cont(delay_min, 0.5) FILTER (WHERE NOT cancelled) p50,
             quantile_cont(delay_min, 0.8) FILTER (WHERE NOT cancelled) p80,
             quantile_cont(delay_min, 0.9) FILTER (WHERE NOT cancelled) p90
      FROM events GROUP BY all
    """)
    n_agg = con.execute("SELECT count(*) FROM agg").fetchone()[0]
    dbpath = RESULTS / "agg_spike.sqlite"
    dbpath.unlink(missing_ok=True)
    t_import = time.perf_counter()
    con.execute("INSTALL sqlite; LOAD sqlite;")
    con.execute(f"ATTACH '{dbpath}' AS s (TYPE sqlite)")
    con.execute("CREATE TABLE s.stop_stats (train_type TEXT, eva INTEGER, dow INTEGER, ev TEXT, n INTEGER, n_cancelled INTEGER, n_ran INTEGER, b_le0 INTEGER, b_1_5 INTEGER, b_6_15 INTEGER, b_16_30 INTEGER, b_31_60 INTEGER, b_gt60 INTEGER, p50 DOUBLE, p80 DOUBLE, p90 DOUBLE)")
    con.execute("INSERT INTO s.stop_stats SELECT * FROM agg")
    con.execute("DETACH s")
    _db = sqlite3.connect(dbpath)
    _db.execute("CREATE INDEX idx_lookup ON stop_stats(eva, train_type, ev, dow)")
    _db.commit(); _db.close()
    import_s = time.perf_counter() - t_import
    size = dbpath.stat().st_size
    # read queries through sqlite3 (D1's engine family), 200 iterations point lookup
    db = sqlite3.connect(f"file:{dbpath}?mode=ro", uri=True)
    q = "SELECT n, n_cancelled, p50, p80, p90 FROM stop_stats WHERE eva=? AND train_type=? AND ev='arrival' AND dow=?"
    t0 = time.perf_counter()
    for dow in range(7):
        for _ in range(30): db.execute(q, (8011160, "ICE", dow)).fetchall()
    q_s = (time.perf_counter() - t0) / 210 * 1000
    top = db.execute("SELECT train_type, eva, sum(n) n FROM stop_stats GROUP BY 1,2 ORDER BY n DESC LIMIT 3").fetchall()
    explain = db.execute("EXPLAIN QUERY PLAN " + q, (8011160, "ICE", 1)).fetchall()
    db.close()
    sizes = hf_sizes()
    ratio = sizes["2026-11"] / sizes["2024-12"]
    out = dict(source_rows_month_sample=2020288, stop_events=n_events,
               agg_rows=n_agg, agg_sqlite_bytes=size, agg_bytes_per_row=round(size / n_agg, 1),
               duckdb_to_sqlite_import_s=round(import_s, 2), point_query_ms_avg=round(q_s, 3),
               top_groups=top, query_plan=[str(r) for r in explain],
               by_category=[dict(type=t, ev=e, n=n, cancelled=c, p50=p50, p80=p80, p90=p90,
                                 punctual_le5_all=round(pa, 4) if pa is not None else None,
                                 punctual_le5_ran=round(pr, 4) if pr is not None else None)
                            for t, e, n, c, p50, p80, p90, pa, pr in stats],
               extrapolation=dict(
                   hf_file_bytes_2024_12=sizes["2024-12"], hf_file_bytes_2026_11=sizes["2026-11"],
                   size_ratio_allstations_dec24=round(ratio, 2),
                   note="2024-12 covers ~100 stations, 2026-11 all stations; agg rows scale with distinct (type,eva,dow,ev) combos, bounded by 5400 eva * ~8 types * 7 dow * 2 ev ≈ 605k rows/month",
                   agg_bytes_upper_bound_1mo_at_spike_density=round(605000 * size / n_agg)))
    (RESULTS / "storage_spike.json").write_text(json.dumps(out, indent=1, default=str))
    print(json.dumps(out, indent=1, default=str)[:4000])

if __name__ == "__main__":
    main()
