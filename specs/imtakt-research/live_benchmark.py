# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""#36 independent live matching benchmark: Transitous/MOTIS (live source that
works from this host) vs IRIS/piebro raw for the service days given on the command line (default 2026-12-14);
per-day results go to live-benchmark-<day>.json, the pooled result to live-benchmark.json.

Ground truth is generated INDEPENDENTLY of candidate rule A: a Transitous trip
and an IRIS ride are paired by ordered EVA-sequence alignment (LCS, >=4 aligned
stops, >=60% sequence coverage) with a median planned-time deviation over the
aligned arrival/departure events of at most 10 minutes (frequent S-Bahn runs
make a loose first-stop gate ambiguous). Trips whose best two candidates tie
are excluded as ambiguous. Remaining trips are assigned one-to-one to IRIS
rides by maximum-weight bipartite matching (weight = LCS length, then
coverage), so no IRIS ride is used twice; every pairing is emitted with its
alignment evidence (gt_pairs) and every rejected/lost candidate is traceable
(gt_assignment_rejected). Event-level GT = aligned stops with planned times
within 15 minutes. Rule A (exact type+number+EVA+planned-minute+event, unique
candidate) is then scored against that GT, only on GT-paired trips. This
avoids the circularity of defining GT by rule A itself (review point on
PR #37).

Run after capture-live.mjs:
  uv run specs/imtakt-research/live_benchmark.py
Output: results/live-benchmark.json
"""
import hashlib, json, math, re, urllib.request, xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from datetime import datetime, date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"; RESULTS = ROOT / "results"
CACHE.mkdir(exist_ok=True); RESULTS.mkdir(exist_ok=True)
# CAPTURE_SET=holdout: evaluate the disjoint station/corridor capture (outputs get a -holdout infix)
import os
SET_SUFFIX = "" if os.environ.get("CAPTURE_SET", "dev") == "dev" else "-" + os.environ["CAPTURE_SET"]
HF_API = "https://huggingface.co/api/datasets/piebro/deutsche-bahn-data"

def fetch(url, dest):
    if not dest.exists() or dest.stat().st_size == 0:
        print("download", dest.name)
        urllib.request.urlretrieve(url, dest)
    return dest

def gtfs_type(pn):
    return {"ECE": "EC", "IC": "IC", "ICE": "ICE", "RE": "RE", "RB": "RB", "S": "S"}.get(pn)

def load_transitous(day):
    # raw captures live in the GitHub release research-imtakt-36-data, see results/MANIFEST.md
    d = json.loads((RESULTS / f"live-capture{SET_SUFFIX}-{day.isoformat()}.json").read_text())
    trips = []
    for tid, wrap in d["trips"].items():
        t = wrap.get("trip") or {}
        line = t.get("line") or {}
        stops = []
        for s in t.get("stopovers") or []:
            st = s.get("stop") or {}
            eva = (st.get("station") or {}).get("id")
            stops.append(dict(eva=int(eva) if str(eva).isdigit() else None,
                              name=(st.get("station") or {}).get("name") or st.get("name", ""),
                              arr=(s.get("plannedArrival") or "")[:16] or None,
                              dep=(s.get("plannedDeparture") or "")[:16] or None))
        if not stops: continue
        name = line.get("name", "")
        m = re.search(r"\((\d+)\)", name) or re.search(r"(\d+)\s*$", name)  # "RB27 (10868)" vs "ICE 712"
        trips.append(dict(trip_id=tid, type=gtfs_type(line.get("productName")),
                          product=line.get("productName"), number=m.group(1).lstrip("0") if m else None,
                          line_name=name, stops=stops))
    return trips

def load_iris_rides(con, day):
    files = []
    for d in (day - timedelta(days=1), day):  # raw partitions of D-1 and D (plan data is fetched ahead)
        with urllib.request.urlopen(f"{HF_API}/tree/main/raw_data/year%3D{d.year}/month%3D{d.month:02d}/day%3D{d.day:02d}") as r:
            for x in json.load(r): files.append(x["path"])
    stops = {}  # stop_id -> dict (planned, first snapshot wins; plan is static)
    for path in files:
        dest = CACHE / ("piebro-" + path.split("/")[-1])
        fetch("https://huggingface.co/datasets/piebro/deutsche-bahn-data/resolve/main/" + path, dest)
        for api, url, resp in con.execute(f"SELECT api_name, url, response_data FROM '{dest}' WHERE api_name LIKE '%/plan'").fetchall():
            if not resp: continue
            try: root = ET.fromstring(resp.encode("utf-8"))
            except ET.ParseError: continue
            m_url = re.search(r"/plan/(\d+)/", url or "")
            url_eva = m_url.group(1) if m_url else None  # 2026 format: eva only in request URL
            for s in root.iter("s"):
                sid = s.get("id")
                eva = s.get("eva") or root.get("eva") or url_eva
                if sid in stops or not eva: continue
                tl = s.find("tl")
                m = re.match(r"(.+)-(\d{6})(\d{4})-(\d+)$", sid or "")
                if not m: continue
                def pt(tag):
                    el = s.find(tag)
                    if el is None or not el.get("pt"): return None
                    return datetime.strptime(el.get("pt"), "%y%m%d%H%M").strftime("%Y-%m-%dT%H:%M")
                # ride instance = dailyTripId + start date (dailyTripId alone repeats daily)
                stops[sid] = dict(stop_id=sid, ride=f"{m.group(1)}-{m.group(2)}", idx=int(m.group(4)),
                                  service_date=f"20{m.group(2)[:2]}-{m.group(2)[2:4]}-{m.group(2)[4:6]}",
                                  eva=int(eva), station=root.get("station", ""),
                                  type=(tl.get("c") if tl is not None else None),
                                  number=(tl.get("n", "").lstrip("0") or None) if tl is not None else None,
                                  arr=pt("ar"), dep=pt("dp"))
    rides = defaultdict(list)
    for st in stops.values(): rides[st["ride"]].append(st)
    for r in rides.values(): r.sort(key=lambda x: x["idx"])
    return {rid: rs for rid, rs in rides.items()
            if any((s["arr"] or s["dep"] or "")[:10] == day.isoformat() for s in rs)}

def lcs_alignment(a, b):
    n, m = len(a), len(b)
    dp = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            dp[i][j] = dp[i + 1][j + 1] + 1 if a[i] == b[j] else max(dp[i + 1][j], dp[i][j + 1])
    pairs, i, j = [], 0, 0
    while i < n and j < m:
        if a[i] == b[j]: pairs.append((i, j)); i += 1; j += 1
        elif dp[i + 1][j] >= dp[i][j + 1]: i += 1
        else: j += 1
    return pairs

def minutes(a, b):
    return abs((datetime.fromisoformat(a) - datetime.fromisoformat(b)).total_seconds()) / 60

def hungarian_max(weight, n, m):
    """Maximum-weight assignment of n rows to m columns (n <= m padded by caller
    if needed). weight[i][j] >= 0; returns dict row->col for assigned pairs with
    weight > 0. Standard O(n^2 m) potentials algorithm on costs maxW - w."""
    if n == 0 or m == 0: return {}
    max_w = max((max(row) for row in weight), default=0)
    if max_w == 0: return {}
    a = [[0] * (m + 1)] + [[0] + [max_w - weight[i][j] for j in range(m)] for i in range(n)]
    u = [0] * (n + 1); v = [0] * (m + 1); p = [0] * (m + 1); way = [0] * (m + 1)
    for i in range(1, n + 1):
        p[0] = i
        j0 = 0
        minv = [float("inf")] * (m + 1); used = [False] * (m + 1)
        while True:
            used[j0] = True
            i0, delta, j1 = p[j0], float("inf"), -1
            for j in range(1, m + 1):
                if not used[j]:
                    cur = a[i0][j] - u[i0] - v[j]
                    if cur < minv[j]: minv[j] = cur; way[j] = j0
                    if minv[j] < delta: delta, j1 = minv[j], j
            for j in range(m + 1):
                if used[j]: u[p[j]] += delta; v[j] -= delta
                else: minv[j] -= delta
            j0 = j1
            if p[j0] == 0: break
        while True:
            j1 = way[j0]; p[j0] = p[j1]; j0 = j1
            if j0 == 0: break
    out = {}
    for j in range(1, m + 1):
        i = p[j]
        if i and weight[i - 1][j - 1] > 0: out[i - 1] = j - 1
    return out

def wilson(k, n):
    if not n: return [None, None]
    z, p = 1.96, k / n; den = 1 + z * z / n
    c = (p + z * z / (2 * n)) / den
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return [round(max(0, c - h), 4), round(min(1, c + h), 4)]

def run_day(day, con):
    tt = load_transitous(day)
    rides = load_iris_rides(con, day)
    ride_evas = {rid: [s["eva"] for s in rs] for rid, rs in rides.items()}
    eva_to_rides = defaultdict(set)
    for rid, evs in ride_evas.items():
        for e in set(evs): eva_to_rides[e].add(rid)

    # --- independent GT via EVA-sequence alignment ---
    # Pass 1: ALL candidate edges per trip (not just the top one), with full
    # alignment evidence. Pass 2: maximum-weight bipartite matching
    # (Hungarian) over those edges, weight = LCS*1000 + coverage*100, so a
    # trip whose top ride is taken can still receive its next-best ride and
    # the total assignment is globally optimal for this weight. Every
    # pairing and every rejected trip/candidate is emitted for audit.
    gt_trips = {}   # transitous trip_id -> iris ride_id
    gt_events = {}  # (trip_id, stop_i, event) -> iris stop_id
    trip_reject = Counter()
    gt_assignment_rejected = []
    candidates_by_trip = {}  # trip_id -> list of candidate dicts (score desc)
    tevas_by_trip = {}
    for tr in tt:
        if not tr["type"]: trip_reject["non_iris_category"] += 1; continue
        tevas = [(i, s["eva"]) for i, s in enumerate(tr["stops"]) if s["eva"]]
        tevas_by_trip[tr["trip_id"]] = tevas
        if len(tevas) < 3: trip_reject["<3_eva_stops"] += 1; continue
        cand = Counter()
        for _, e in tevas: cand.update(eva_to_rides.get(e, ()))
        scored = []
        # Exact candidate prefilter (no arbitrary cap): LCS >= 4 requires at
        # least 4 Transitous EVA stops whose EVA occurs in the ride, so rides
        # below that shared-count cannot pass the gates. Optimality of the
        # matching therefore holds over the full gated candidate graph, not
        # just a most_common(60) subgraph (review point on PR #37).
        for rid, shared in sorted(cand.items(), key=lambda kv: (-kv[1], kv[0])):
            if shared < 4: continue
            pairs = lcs_alignment([e for _, e in tevas], ride_evas[rid])
            if len(pairs) < 4: continue
            if len(pairs) < 0.6 * len(tevas): continue
            diffs = []
            for ti2, ri2 in pairs:
                ts2 = tr["stops"][tevas[ti2][0]]
                is2 = rides[rid][ri2]
                for tk, ik in (("dep", "dep"), ("arr", "arr")):
                    if ts2[tk] and is2[ik]: diffs.append(minutes(ts2[tk], is2[ik]))
            if not diffs or sorted(diffs)[len(diffs) // 2] > 10: continue  # median aligned diff gate (frequent S-Bahn runs)
            scored.append(dict(score=len(pairs), coverage=round(len(pairs) / len(tevas), 4),
                               median_time_diff_min=sorted(diffs)[len(diffs) // 2],
                               iris_ride_id=rid, pairs=pairs,
                               aligned_evas=[tevas[ti][1] for ti, _ in pairs]))
        scored.sort(key=lambda c: (-c["score"], -c["coverage"], c["iris_ride_id"]))
        if not scored: trip_reject["no_sequence_match"] += 1; continue
        if len(scored) > 1 and scored[1]["score"] >= scored[0]["score"]:
            trip_reject["sequence_ambiguous"] += 1
            gt_assignment_rejected.append(dict(transitous_trip_id=tr["trip_id"],
                reason="sequence_ambiguous_top_tie",
                top_candidates=[{k: c[k] for k in ("iris_ride_id", "score", "coverage", "median_time_diff_min")} for c in scored[:3]]))
            continue
        candidates_by_trip[tr["trip_id"]] = scored
    eligible = sorted(candidates_by_trip)
    ride_union = sorted({c["iris_ride_id"] for cs in candidates_by_trip.values() for c in cs})
    ridx = {r: i for i, r in enumerate(ride_union)}
    weight = [[0] * len(ride_union) for _ in eligible]
    for i, tid in enumerate(eligible):
        for c in candidates_by_trip[tid]:
            weight[i][ridx[c["iris_ride_id"]]] = c["score"] * 1000 + int(c["coverage"] * 100)
    if len(eligible) > len(ride_union):  # Hungarian needs n <= m: pad dummy rides
        weight = [row + [0] * (len(eligible) - len(ride_union)) for row in weight]
    matching = hungarian_max(weight, len(eligible), len(weight[0]) if weight else 0)
    # greedy top-1-only weight as sanity baseline (matching must be >= greedy)
    greedy_used, greedy_total = set(), 0
    for tid in eligible:
        c = candidates_by_trip[tid][0]
        if c["iris_ride_id"] not in greedy_used:
            greedy_used.add(c["iris_ride_id"]); greedy_total += c["score"] * 1000 + int(c["coverage"] * 100)
    matching_total = sum(weight[i][j] for i, j in matching.items())
    gt_pairs = []
    aligned_ti = {}  # tid -> positions (in tevas) covered by the main alignment
    for i, j in sorted(matching.items()):
        tid = eligible[i]
        if j >= len(ride_union): continue
        rid = ride_union[j]
        cand = next(c for c in candidates_by_trip[tid] if c["iris_ride_id"] == rid)
        rank = candidates_by_trip[tid].index(cand)
        gt_trips[tid] = rid
        aligned_ti[tid] = {ti for ti, _ in cand["pairs"]}
        tr = next(t for t in tt if t["trip_id"] == tid)
        tevas = tevas_by_trip[tid]
        for ti, ri in cand["pairs"]:
            tstop_i = tevas[ti][0]; is_ = rides[rid][ri]
            for ev, tk, ik in (("arrival", "arr", "arr"), ("departure", "dep", "dep")):
                if tr["stops"][tstop_i][tk] and is_[ik] and minutes(tr["stops"][tstop_i][tk], is_[ik]) <= 15:
                    gt_events[(tid, tstop_i, ev)] = is_["stop_id"]
        second = candidates_by_trip[tid][1] if len(candidates_by_trip[tid]) > 1 else None
        gt_pairs.append(dict(transitous_trip_id=tid, iris_ride_id=rid,
                             transitous_line=tr["line_name"],
                             iris_type=rides[rid][0]["type"], iris_number=rides[rid][0]["number"],
                             lcs_length=cand["score"], transitous_eva_stops=len(tevas),
                             sequence_coverage=cand["coverage"],
                             median_time_diff_min=cand["median_time_diff_min"],
                             aligned_evas=cand["aligned_evas"],
                             assigned_rank=rank,
                             best_score=candidates_by_trip[tid][0]["score"],
                             second_best_score=second["score"] if second else None,
                             score_margin=cand["score"] - second["score"] if second else None))
    # --- multi-segment GT (train-number change / Fluegelung en route) ---
    # A Transitous trip can span several IRIS rides (e.g. RB 18619 -> RE 3154).
    # For every maximal run of EVA stops NOT covered by the main alignment
    # (plus the adjacent aligned stop at the junction), look for one further,
    # not yet used IRIS ride with the same alignment gates (>=4 aligned stops,
    # >=60% of the run, median time diff <=10 min, unique best). Still
    # independent of rule A: only EVA sequence and planned times are used.
    used_rides = set(gt_trips.values())
    gt_segments = []
    seg_rejected = Counter()
    pair_by_tid = {g["transitous_trip_id"]: g for g in gt_pairs}
    for tid in sorted(gt_trips):
        tevas = tevas_by_trip[tid]; tr = next(t for t in tt if t["trip_id"] == tid)
        covered = aligned_ti[tid]
        pos, runs = 0, []
        while pos < len(tevas):
            if pos in covered: pos += 1; continue
            start = pos
            while pos < len(tevas) and pos not in covered: pos += 1
            runs.append((max(0, start - 1), min(len(tevas), pos + 1)))  # junction neighbours
        for a, b in runs:
            run = tevas[a:b]
            if len(run) < 4: seg_rejected["run_shorter_than_4"] += 1; continue
            cnt = Counter()
            for _, e in run: cnt.update(eva_to_rides.get(e, ()))
            scored = []
            for rid, shared in cnt.items():
                if shared < 4 or rid in used_rides: continue
                pairs = lcs_alignment([e for _, e in run], ride_evas[rid])
                if len(pairs) < 4 or len(pairs) < 0.6 * len(run): continue
                diffs = []
                for ti2, ri2 in pairs:
                    ts2 = tr["stops"][run[ti2][0]]; is2 = rides[rid][ri2]
                    for k in ("dep", "arr"):
                        if ts2[k] and is2[k]: diffs.append(minutes(ts2[k], is2[k]))
                if not diffs or sorted(diffs)[len(diffs) // 2] > 10: continue
                scored.append((len(pairs), rid, pairs, sorted(diffs)[len(diffs) // 2]))
            scored.sort(key=lambda x: (-x[0], x[1]))
            if not scored: seg_rejected["no_segment_ride"] += 1; continue
            if len(scored) > 1 and scored[1][0] >= scored[0][0]: seg_rejected["segment_ambiguous"] += 1; continue
            lcs, rid, pairs, med = scored[0]
            used_rides.add(rid)
            n_ev = 0
            for ti2, ri2 in pairs:
                tstop_i = run[ti2][0]; is_ = rides[rid][ri2]
                for ev, k in (("arrival", "arr"), ("departure", "dep")):
                    if tr["stops"][tstop_i][k] and is_[k] and minutes(tr["stops"][tstop_i][k], is_[k]) <= 15:
                        if (tid, tstop_i, ev) not in gt_events: gt_events[(tid, tstop_i, ev)] = is_["stop_id"]; n_ev += 1
            gt_segments.append(dict(transitous_trip_id=tid, transitous_line=tr["line_name"], main_iris_ride_id=gt_trips[tid],
                                    segment_iris_ride_id=rid, iris_type=rides[rid][0]["type"], iris_number=rides[rid][0]["number"],
                                    run_eva_stops=len(run), lcs_length=lcs, median_time_diff_min=med,
                                    aligned_evas=[run[ti2][1] for ti2, _ in pairs], new_gt_events=n_ev,
                                    second_best_score=scored[1][0] if len(scored) > 1 else None))
    gt_trips_multi = len({g["transitous_trip_id"] for g in gt_segments})
    for tid in eligible:
        if tid not in gt_trips:
            trip_reject["lost_in_assignment"] += 1
            gt_assignment_rejected.append(dict(transitous_trip_id=tid,
                reason="lost_in_assignment_ride_taken_by_better_match",
                top_candidates=[{k: c[k] for k in ("iris_ride_id", "score", "coverage", "median_time_diff_min")} for c in candidates_by_trip[tid][:3]]))
    gt_pairs.sort(key=lambda d: d["transitous_trip_id"])
    duplicate_rides = [r for r, c in Counter(gt_trips.values()).items() if c > 1]
    assignment_info = dict(method="maximum_weight_bipartite_hungarian",
                           weight="lcs*1000 + int(coverage*100)",
                           matching_total_weight=matching_total,
                           greedy_top1_total_weight=greedy_total,
                           matching_ge_greedy=matching_total >= greedy_total,
                           eligible_trips=len(eligible), candidate_rides=len(ride_union))

    # --- rule evaluation ---
    def iris_key(s, ev, rule):
        parts = []
        if "type" in rule: parts.append(s["type"])
        if "number" in rule: parts.append(s["number"])
        return (tuple(parts), s["eva"], s["arr"] if ev == "arrival" else s["dep"], ev)
    def tt_key(tr, s, ev, rule):
        parts = []
        if "type" in rule: parts.append(tr["type"])
        if "number" in rule: parts.append(tr["number"])
        return (tuple(parts), s["eva"], s["arr"] if ev == "arrival" else s["dep"], ev)

    def evaluate(rule):
        idx = defaultdict(list)
        for rid, rs in rides.items():
            for s in rs:
                for ev in ("arrival", "departure"):
                    if s["arr" if ev == "arrival" else "dep"]: idx[iris_key(s, ev, rule)].append(s["stop_id"])
        # Score ONLY on GT-paired trips (truth known). Predictions on unpaired
        # trips are unverifiable, not false positives (review point PR #37).
        out = {}
        for split in ("dev", "holdout", "all"):
            tp = fp = fn = amb = unverifiable = 0
            by_cat_split = defaultdict(lambda: dict(tp=0, fp=0, fn=0))
            pred_trips, fp_trips, pred_trains, fp_trains = set(), set(), set(), set()
            fp_examples = []; fp_truth_absent = 0
            for tr in tt:
                in_gt = tr["trip_id"] in gt_trips
                if split != "all" and ("holdout" if hashlib.sha256(tr["trip_id"].encode()).digest()[0] % 2 else "dev") != split: continue
                for i, s in enumerate(tr["stops"]):
                    if not s["eva"]: continue
                    for ev in ("arrival", "departure"):
                        if not s["arr" if ev == "arrival" else "dep"]: continue
                        cands = idx.get(tt_key(tr, s, ev, rule), [])
                        if not in_gt:
                            if len(cands) == 1: unverifiable += 1
                            continue
                        truth = gt_events.get((tr["trip_id"], i, ev))
                        cat = by_cat_split[tr["type"]]
                        if len(cands) > 1: amb += 1
                        train = f"{tr['type']} {tr['number']}"
                        if len(cands) == 1: pred_trips.add(tr["trip_id"]); pred_trains.add(train)
                        if len(cands) == 1 and truth and cands[0] == truth: tp += 1; cat["tp"] += 1
                        elif len(cands) == 1:
                            fp += 1; cat["fp"] += 1; fp_trips.add(tr["trip_id"]); fp_trains.add(train)
                            if not truth: fp_truth_absent += 1  # event outside the GT alignment (GT silent), not a GT conflict
                            fp_examples.append(dict(transitous_trip_id=tr["trip_id"], line=tr["line_name"], stop_index=i, eva=s["eva"],
                                                    event=ev, planned=s["arr" if ev == "arrival" else "dep"], predicted_stop=cands[0], truth_stop=truth,
                                                    gt_ride=gt_trips[tr["trip_id"]]))
                            if truth: fn += 1; cat["fn"] += 1
                        elif truth: fn += 1; cat["fn"] += 1
            def _pr(c):
                return dict(precision=round(c["tp"] / (c["tp"] + c["fp"]), 4) if c["tp"] + c["fp"] else None,
                            coverage=round(c["tp"] / (c["tp"] + c["fn"]), 4) if c["tp"] + c["fn"] else None, **c)
            out[split] = dict(tp=tp, fp=fp, fn=fn, ambiguous=amb, unverifiable_predictions=unverifiable,
                              pred_trips=len(pred_trips), fp_trips=len(fp_trips), fp_examples=fp_examples[:30], fp_truth_absent=fp_truth_absent, fp_truth_conflict=fp - fp_truth_absent,
                              pred_trains=sorted(pred_trains), fp_trains=sorted(fp_trains),
                              precision=round(tp / (tp + fp), 4) if tp + fp else None,
                              precision_ci95=wilson(tp, tp + fp),
                              coverage=round(tp / (tp + fn), 4) if tp + fn else None,
                              coverage_ci95=wilson(tp, tp + fn),
                              by_category={k: _pr(v) for k, v in by_cat_split.items()})
        return out

    by_cat = {}
    for cat in sorted({t["type"] for t in tt if t["type"]}):
        ts = [t for t in tt if t["type"] == cat]
        by_cat[cat] = dict(trips=len(ts), gt_trips=sum(1 for t in ts if t["trip_id"] in gt_trips),
                           eva_stopovers=sum(1 for t in ts for s in t["stops"] if s["eva"]))
    gt_sample = []
    for tr in tt:
        if tr["trip_id"] in gt_trips and len(gt_sample) < 6:
            rs = rides[gt_trips[tr["trip_id"]]]
            gt_sample.append(dict(transitous=dict(line=tr["line_name"], type=tr["type"], number=tr["number"],
                                                  first_stops=[(s["eva"], s["arr"], s["dep"]) for s in tr["stops"][:3]]),
                                  iris=dict(type=rs[0]["type"], number=rs[0]["number"],
                                            first_stops=[(s["eva"], s["arr"], s["dep"]) for s in rs[:3]]),
                                  ride_id=gt_trips[tr["trip_id"]]))
    result = dict(service_day=day.isoformat(), transitous_trips=len(tt), iris_rides=len(rides), gt_sample=gt_sample,
                  gt_trips=len(gt_trips), gt_events=len(gt_events), trip_reject=dict(trip_reject),
                  gt_pairs=gt_pairs, gt_segments=gt_segments, gt_segment_rejected=dict(seg_rejected), gt_multi_segment_trips=gt_trips_multi,
                  gt_unique_iris_rides=len(set(gt_trips.values()) | {g["segment_iris_ride_id"] for g in gt_segments}),
                  gt_duplicate_iris_rides=duplicate_rides + [r for r, c in Counter(list(gt_trips.values()) + [g["segment_iris_ride_id"] for g in gt_segments]).items() if c > 1 and r not in duplicate_rides],
                  gt_assignment=assignment_info, gt_assignment_rejected=gt_assignment_rejected,
                  by_category=by_cat,
                  rules={"A_type+number+eva+planned": evaluate(("type", "number")),
                         "C_type+eva+planned(no number)": evaluate(("type",))})
    (RESULTS / f"live-benchmark{SET_SUFFIX}-{day.isoformat()}.json").write_text(json.dumps(result, indent=1, ensure_ascii=False, default=str))
    return result

def pool(results):
    """Pool per-day results: sum counts, recompute precision/coverage and Wilson CIs."""
    out = dict(days=[r["service_day"] for r in results],
               transitous_trips=sum(r["transitous_trips"] for r in results),
               iris_rides=sum(r["iris_rides"] for r in results),
               gt_trips=sum(r["gt_trips"] for r in results),
               gt_events=sum(r["gt_events"] for r in results),
               gt_unique_iris_rides=sum(r["gt_unique_iris_rides"] for r in results),
               gt_segments=sum(len(r["gt_segments"]) for r in results),
               gt_multi_segment_trips=sum(r["gt_multi_segment_trips"] for r in results),
               gt_duplicate_iris_rides=[x for r in results for x in r["gt_duplicate_iris_rides"]],
               per_day={r["service_day"]: dict(transitous_trips=r["transitous_trips"], iris_rides=r["iris_rides"],
                                               gt_trips=r["gt_trips"], gt_events=r["gt_events"],
                                               rule_A_all=r["rules"]["A_type+number+eva+planned"]["all"]) for r in results},
               rules={})
    for rule in results[0]["rules"]:
        rr = {}
        for split in ("dev", "holdout", "all"):
            tp, fp, fn, amb, unv = (sum(r["rules"][rule][split][k] for r in results)
                                    for k in ("tp", "fp", "fn", "ambiguous", "unverifiable_predictions"))
            fta = sum(r["rules"][rule][split]["fp_truth_absent"] for r in results)
            pt = sum(r["rules"][rule][split]["pred_trips"] for r in results)
            ft = sum(r["rules"][rule][split]["fp_trips"] for r in results)
            trains = {x for r in results for x in r["rules"][rule][split]["pred_trains"]}
            ftrains = {x for r in results for x in r["rules"][rule][split]["fp_trains"]}
            cats = defaultdict(lambda: dict(tp=0, fp=0, fn=0))
            for r in results:
                for c, v in r["rules"][rule][split]["by_category"].items():
                    for k in ("tp", "fp", "fn"): cats[c][k] += v[k]
            rr[split] = dict(tp=tp, fp=fp, fp_truth_absent=fta, fp_truth_conflict=fp - fta, fn=fn, ambiguous=amb, unverifiable_predictions=unv,
                             precision=round(tp / (tp + fp), 4) if tp + fp else None,
                             precision_ci95=wilson(tp, tp + fp),
                             # cluster-level CIs: events within a trip/train are correlated,
                             # so a trip (or distinct train) is the unit of independence
                             trip_level=dict(trips=pt, trips_with_fp=ft, clean_ci95=wilson(pt - ft, pt)),
                             train_level=dict(trains=len(trains), trains_with_fp=len(ftrains), clean_ci95=wilson(len(trains) - len(ftrains), len(trains))),
                             coverage=round(tp / (tp + fn), 4) if tp + fn else None,
                             coverage_ci95=wilson(tp, tp + fn),
                             by_category={c: dict(precision=round(v["tp"] / (v["tp"] + v["fp"]), 4) if v["tp"] + v["fp"] else None,
                                                  coverage=round(v["tp"] / (v["tp"] + v["fn"]), 4) if v["tp"] + v["fn"] else None, **v)
                                          for c, v in cats.items()})
        out["rules"][rule] = rr
    return out

def main():
    import duckdb, sys
    days = [date.fromisoformat(a) for a in sys.argv[1:]] or [date(2026, 12, 14)]
    con = duckdb.connect()
    results = []
    for day in days:
        try: results.append(run_day(day, con))
        except Exception as e: print("SKIP", day, type(e).__name__, e)
    if not results: raise SystemExit("no day evaluated")
    pooled = pool(results)
    (RESULTS / f"live-benchmark{SET_SUFFIX}.json").write_text(json.dumps(pooled, indent=1, ensure_ascii=False, default=str))
    print(json.dumps({k: pooled[k] for k in ("days", "gt_trips", "gt_events")}, ensure_ascii=False))
    for rule, rr in pooled["rules"].items():
        for split, v in rr.items():
            print(rule, split, {k: v[k] for k in ("tp", "fp", "fn", "ambiguous", "precision", "precision_ci95", "coverage", "trip_level", "train_level")})

if __name__ == "__main__":
    main()
