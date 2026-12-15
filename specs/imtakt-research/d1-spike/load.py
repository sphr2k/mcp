#!/usr/bin/env python3
"""#36 remote D1 import measurement (temporary database, deleted afterwards).

Generates the documented upper bound of one month of aggregates
(5400 EVA x 8 train types x 7 weekdays x 2 events = 604,800 rows, same schema and
~same value density as results/agg_spike.sqlite) and loads it into a REMOTE D1 via
`cf d1 query --batch`, in parallel batches. Prints wall time and rows/s.
Usage: python3 load.py <database-id> [rows_limit]
"""
import json, os, random, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor

CF = os.path.join(os.path.dirname(__file__), "..", "egress-probe", "node_modules", ".bin", "cf")
DB = sys.argv[1]
LIMIT = int(sys.argv[2]) if len(sys.argv) > 2 else 604_800
ROWS_PER_STMT, STMTS_PER_CALL, WORKERS = 100, 5, 6
TYPES = ["ICE", "IC", "EC", "RE", "RB", "S", "IRE", "FLX"]

def cf(*args):
    r = subprocess.run([CF, *args], capture_output=True, text=True)
    if r.returncode: raise RuntimeError((r.stderr or r.stdout)[-400:])
    return r.stdout

def rows():
    rnd = random.Random(36)
    n = 0
    for eva in range(8_000_000, 8_005_400):
        for t in TYPES:
            for dow in range(7):
                for ev in ("arrival", "departure"):
                    ran = rnd.randint(5, 400); canc = rnd.randint(0, 20); tot = ran + canc
                    b = sorted(rnd.sample(range(0, ran + 1), 5)); bs = [b[0], b[1] - b[0], b[2] - b[1], b[3] - b[2], b[4] - b[3], ran - b[4]]
                    yield (t, eva, dow, ev, tot, canc, ran, *bs, float(rnd.randint(0, 5)), float(rnd.randint(2, 20)), float(rnd.randint(5, 40)))
                    n += 1
                    if n >= LIMIT: return

def stmt(chunk):
    vals = ",".join("('%s',%d,%d,'%s',%d,%d,%d,%d,%d,%d,%d,%d,%d,%.1f,%.1f,%.1f)" % r for r in chunk)
    return {"sql": "INSERT INTO stop_stats VALUES " + vals}

def call(batch):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(batch, f); path = f.name
    t0 = time.time()
    try:
        for attempt in range(4):
            try: cf("d1", "query", DB, "--batch", "@" + path); return time.time() - t0
            except RuntimeError as e:
                if attempt == 3: raise
                time.sleep(2 * (attempt + 1))
    finally: os.unlink(path)

if __name__ == "__main__":
    cf("d1", "query", DB, "--sql", "DROP TABLE IF EXISTS stop_stats; CREATE TABLE stop_stats(train_type TEXT, eva INTEGER, dow INTEGER, ev TEXT, n INTEGER, n_cancelled INTEGER, n_ran INTEGER, b_le0 INTEGER, b_1_5 INTEGER, b_6_15 INTEGER, b_16_30 INTEGER, b_31_60 INTEGER, b_gt60 INTEGER, p50 REAL, p80 REAL, p90 REAL);")
    it = rows(); chunks = []
    while True:
        c = [r for _, r in zip(range(ROWS_PER_STMT), it)]
        if not c: break
        chunks.append(stmt(c))
    batches = [chunks[i:i + STMTS_PER_CALL] for i in range(0, len(chunks), STMTS_PER_CALL)]
    t0 = time.time(); lat = []
    with ThreadPoolExecutor(WORKERS) as ex:
        for i, d in enumerate(ex.map(call, batches)):
            lat.append(d)
            if (i + 1) % 100 == 0: print(f"{time.strftime('%H:%M:%S')} {i+1}/{len(batches)} calls", flush=True)
    wall = time.time() - t0
    t1 = time.time(); cf("d1", "query", DB, "--sql", "CREATE INDEX idx_lookup ON stop_stats(eva, train_type, ev, dow)"); idx_s = time.time() - t1
    cnt = json.loads(cf("d1", "query", DB, "--sql", "SELECT count(*) AS c FROM stop_stats"))
    lat.sort()
    print(json.dumps(dict(rows_requested=LIMIT, rows_per_stmt=ROWS_PER_STMT, stmts_per_call=STMTS_PER_CALL, parallel=WORKERS, calls=len(batches),
                          import_wall_s=round(wall, 1), rows_per_s=round(LIMIT / wall), call_p50_s=round(lat[len(lat) // 2], 2),
                          call_p95_s=round(lat[int(len(lat) * .95)], 2), index_build_s=round(idx_s, 1), count=cnt)))
