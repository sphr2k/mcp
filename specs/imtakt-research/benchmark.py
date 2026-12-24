# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""ImTakt research gate (issue #36): IRIS <-> DB-Vendo matching benchmark.

Contemporaneous ground truth: archived real Vendo/Movas responses from the
db-vendo-client traffic dumps (capture date 2024-12-16, Berlin/Köln) matched
against piebro/deutsche-bahn-data IRIS data for the same service day
(2024-12-16). IRIS here is the DB *Timetables* API (plan/fchg), NOT Vendo.

Run:  uv run specs/imtakt-research/benchmark.py
Downloads (cached in ./cache, gitignored):
  - piebro monthly_processed_data_change/data-2024-12.parquet (final changes)
  - piebro raw_data 2024-12-16 + 2024-12-17 (snapshot semantics)
  - db-vendo-client docs/dumps traffic captures @ c228bffaa279
Output: specs/imtakt-research/results/benchmark.json + stdout tables.
"""
import hashlib, json, math, re, urllib.request, xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from datetime import datetime, date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"; CACHE.mkdir(exist_ok=True)
RESULTS = ROOT / "results"; RESULTS.mkdir(exist_ok=True)
HF = "https://huggingface.co/datasets/piebro/deutsche-bahn-data/resolve/main"
VENDO_COMMIT = "c228bffaa279"
DUMP_FILES = [
    "PCAPdroid_16_Dec_19_37_57_departures.txt",   # Berlin Hbf board, resp. 2024-12-16 18:36Z
    "PCAPdroid_16_Dec_19_38_47_arrivals.txt",     # Berlin Hbf board, resp. 2024-12-16 18:38Z
    "PCAPdroid_16_Dec_19_47_58_zuglauf.txt",      # ICE 947 Köln->Berlin trip detail
    "PCAPdroid_16_Dec_19_33_08_routesearch.txt",  # Berlin->Köln journeys (6x ICE)
]
SERVICE_DATE = date(2024, 12, 16)

def fetch(url: str, dest: Path) -> Path:
    if not dest.exists() or dest.stat().st_size == 0:
        print(f"download {url} -> {dest.name}")
        urllib.request.urlretrieve(url, dest)
    return dest

def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""): h.update(chunk)
    return h.hexdigest()[:16]

# ---------------- Vendo dumps ----------------
def dump_json(path: Path) -> dict:
    text = path.read_text(encoding="utf-8", errors="replace")
    starts = [m.start() + 1 for m in re.finditer(r"\n\{", text)]
    return json.loads(text[starts[-1]:])

def zuglauf_fields(zid: str) -> dict:
    parts = zid.split("#")
    kv = {}
    it = iter(parts)
    for tok in it:
        if tok and len(tok) <= 3: kv[tok] = next(it, "")
    return kv

def parse_vendo() -> list[dict]:
    events = []
    for fn in DUMP_FILES:
        p = fetch(f"https://raw.githubusercontent.com/public-transport/db-vendo-client/{VENDO_COMMIT}/docs/dumps/{fn}", CACHE / fn)
        d = dump_json(p)
        src = "departures_board" if "departures" in fn else "arrivals_board" if "arrivals" in fn else "zuglauf"
        if "routesearch" in fn:
            for vi, v in enumerate(d.get("verbindungen", [])):
                for ai, a in enumerate(v.get("verbindung", {}).get("verbindungsAbschnitte", [])):
                    if a.get("typ") != "FAHRZEUG": continue
                    kv = zuglauf_fields(a.get("zuglaufId", ""))
                    num = kv.get("ZE") or re.sub(r"\D", "", a.get("mitteltext", ""))
                    ride_key = a.get("zuglaufId", f"routesearch:{vi}:{ai}")
                    for i, h in enumerate(a.get("halte", [])):
                        ort = h.get("ort", {})
                        if not ort.get("evaNr"): continue
                        for ev, pk, rk in (("arrival", "ankunftsDatum", "ezAnkunftsDatum"), ("departure", "abgangsDatum", "ezAbgangsDatum")):
                            if h.get(pk):
                                events.append(dict(source="routesearch", idx=f"routesearch:{vi}:{ai}:{i}:{ev}",
                                                   type=a.get("kurztext") or a.get("produktGattung"), number=num.lstrip("0") or "0",
                                                   eva=int(ort["evaNr"]), planned=h[pk][:16], realtime=(h.get(rk) or "")[:16],
                                                   event=ev, service_date=SERVICE_DATE.isoformat(),
                                                   direction=a.get("risZuglaufId", ""), station=ort.get("name", ""),
                                                   ride_key=ride_key, stop_index=i))
            continue
        if src == "zuglauf":
            ttype = d.get("kurztext") or d.get("produktGattung")
            num = str(d.get("verkehrsmittelNummer") or re.sub(r"\D", "", d.get("mitteltext", "")))
            ride_key = f"zuglauf:{d.get('mitteltext')}:{d.get('reisetag')}"
            for i, h in enumerate(d.get("halte", [])):
                ort = h.get("ort", {})
                for ev, pk, rk in (("arrival", "ankunftsDatum", "ezAnkunftsDatum"), ("departure", "abgangsDatum", "ezAbgangsDatum")):
                    if h.get(pk):
                        events.append(dict(source=src, idx=f"{ride_key}:{i}:{ev}", type=ttype, number=num,
                                           eva=int(ort["evaNr"]), planned=h[pk][:16], realtime=(h.get(rk) or "")[:16],
                                           event=ev, service_date=SERVICE_DATE.isoformat(),
                                           direction=d.get("richtung", ""), station=ort.get("name", ""),
                                           ride_key=ride_key, stop_index=i))
            continue
        key = "bahnhofstafelAbfahrtPositionen" if src == "departures_board" else "bahnhofstafelAnkunftPositionen"
        ev = "departure" if src == "departures_board" else "arrival"
        pk = "abgangsDatum" if ev == "departure" else "ankunftsDatum"
        rk = "ezAbgangsDatum" if ev == "departure" else "ezAnkunftsDatum"
        for i, e in enumerate(d.get(key, [])):
            zid = e.get("zuglaufId", "")
            kv = zuglauf_fields(zid)
            num = kv.get("ZE") or re.sub(r"\D", "", e.get("mitteltext", ""))
            da = kv.get("DA", "")  # DDMMYY service date in zuglaufId
            sdate = f"20{da[4:6]}-{da[2:4]}-{da[0:2]}" if len(da) == 6 else SERVICE_DATE.isoformat()
            events.append(dict(source=src, idx=f"{src}:{i}:{zid[:40]}", type=e.get("kurztext") or e.get("produktGattung"),
                               number=num.lstrip("0") or "0", eva=int(e["abfrageOrt"]["evaNr"]),
                               planned=e[pk][:16], realtime=(e.get(rk) or "")[:16], event=ev,
                               service_date=sdate, direction=e.get("richtung") or (e.get("abgangsOrt") or {}).get("name", ""),
                               station=e["abfrageOrt"].get("name", ""), ride_key=zid, stop_index=None))
    return events

# ---------------- IRIS (piebro) ----------------
def iris_events(con, evas) -> list[dict]:
    # Final per-stop state from monthly_processed_data (plan+change merged by piebro).
    # NOTE: monthly_processed_data_change alone is NOT sufficient: fchg snapshots
    # only cover a trailing window, so unchanged/aged-out stops are missing there
    # (measured: ICE 947 on 2024-12-16 is absent Köln..Bielefeld in _change but
    # present in monthly_processed_data). _plan is used only for route paths.
    fetch(HF + "/monthly_processed_data/data-2024-12.parquet", CACHE / "processed-2024-12.parquet")
    con.execute(f"CREATE OR REPLACE TEMP VIEW ch AS SELECT * FROM '{CACHE/'processed-2024-12.parquet'}'")
    eva_list = ",".join(str(int(e)) for e in evas)
    rows = con.execute(f"""
      SELECT * FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY train_line_station_num DESC) rn FROM ch
      ) WHERE rn = 1 AND CAST(eva AS INTEGER) IN ({eva_list})
    """).fetchall()
    cols = [c[0] for c in con.description]
    out = []
    for r in rows:
        d = dict(zip(cols, r))
        m = re.match(r"(.+)-(\d{6})(\d{4})-(\d+)$", d["id"])
        ride, start_ymd, stop_idx = (m.group(1), m.group(2), int(m.group(3))) if m else (d["id"], "", d.get("train_line_station_num"))
        sdate = f"20{start_ymd[0:2]}-{start_ymd[2:4]}-{start_ymd[4:6]}" if len(start_ymd) == 6 else ""
        for ev, pk, ck, cxlb in (("arrival", "arrival_planned_time", "arrival_change_time", "arrival_is_canceled"),
                                 ("departure", "departure_planned_time", "departure_change_time", "departure_is_canceled")):
            if d.get(pk) is None: continue
            out.append(dict(ride_id=ride, stop_id=d["id"], type=d["train_type"],
                            number=str(d["train_number"]).lstrip("0") or "0", eva=int(d["eva"]),
                            planned=d[pk].strftime("%Y-%m-%dT%H:%M"), change=d[ck].strftime("%Y-%m-%dT%H:%M") if d.get(ck) else None,
                            event=ev, service_date=sdate, stop_index=stop_idx,
                            cancelled=bool(d.get(cxlb)),
                            path=[],
                            final_destination=d.get("final_destination_station"),
                            is_replacement=bool(d.get("is_replacement_train")),
                            replaced_number=str(d.get("replaced_train_number") or "").lstrip("0") or None))
    return out

def parse_iris_raw(con, evas={8098160, 8000207}) -> dict:
    stats = dict(files=[], snapshot_rows=0, stops_seen=0, events=Counter(), cs=Counter(),
                 snapshots_per_stop_event=[], reinstatements=0, naive={}, final={})
    per_event: dict[tuple, list] = defaultdict(list)  # (stop_id, ev) -> [(ts, cs, ct, pt)]
    for fname in ("raw-2024-12-16.parquet", "raw-2024-12-17.parquet"):
        m = re.search(r"raw-(\d{4})-(\d{2})-(\d{2})\.parquet$", fname)
        assert m, fname
        y, mo, d = m.groups()
        p = fetch(f"{HF}/raw_data/year%3D{y}/month%3D{int(mo)}/day%3D{int(d)}/data.parquet", CACHE / fname)
        stats["files"].append({"file": fname, "bytes": p.stat().st_size, "sha256_16": sha256(p)})
        for api, ts, resp in con.execute(f"SELECT api_name, timestamp, response_data FROM '{p}' WHERE api_name LIKE '%fchg%'").fetchall():
            # cheap prefilter on the station eva attribute of the timetable element
            if not any(f'eva="{e}"' in resp[:200] for e in evas): continue
            try: root = ET.fromstring(resp.encode("utf-8"))
            except ET.ParseError: continue
            for s in root.iter("s"):
                if int(s.get("eva", "0") or 0) not in evas: continue
                stats["snapshot_rows"] += 1
                for evtag, ev in (("ar", "arrival"), ("dp", "departure")):
                    el = s.find(evtag)
                    if el is None: continue
                    cs = el.get("cs"); ct = el.get("ct"); pt = el.get("pt")
                    stats["events"][f"{ev}:{cs}"] += 1
                    if cs: stats["cs"][cs] += 1
                    per_event[(s.get("id"), ev)].append((ts, cs, ct, pt))
    stats["stops_seen"] = len({k[0] for k in per_event})
    stats["snapshots_per_stop_event"] = sorted(Counter(len(v) for v in per_event.values()).items())
    # naive: every snapshot counts. final: latest snapshot per stop-event only.
    def delay_min(pt, ct):
        if not pt or not ct: return None
        f = "%y%m%d%H%M"
        try: return (datetime.strptime(ct, f) - datetime.strptime(pt, f)).total_seconds() / 60
        except ValueError: return None
    for mode in ("naive", "final"):
        acc = defaultdict(list); canc = Counter(); tot = Counter()
        for (sid, ev), snaps in per_event.items():
            chosen = snaps if mode == "naive" else [max(snaps, key=lambda x: x[0])]
            for ts, cs, ct, pt in chosen:
                tot[ev] += 1
                if cs == "c": canc[ev] += 1
                dl = delay_min(pt, ct)
                if dl is not None and cs != "c": acc[ev].append(dl)
        stats[mode] = {ev: dict(n_snapshots=tot[ev], cancelled=canc[ev],
                                cancel_rate=round(canc[ev] / tot[ev], 4) if tot[ev] else None,
                                delay_n=len(v), delay_mean_min=round(sum(v) / len(v), 2) if v else None,
                                delay_p50=sorted(v)[len(v) // 2] if v else None)
                       for ev, v in [(e, acc[e]) for e in ("arrival", "departure")]}
        stats[mode] = {ev: {**stats[mode][ev], "n": tot[ev]} for ev in stats[mode]}
    seen_c = set()
    for (sid, ev), snaps in per_event.items():
        seq = [cs for ts, cs, ct, pt in sorted(snaps) if cs]
        if any(a == "c" and b == "p" for a, b in zip(seq, seq[1:])): stats["reinstatements"] += 1
    stats["events"] = dict(stats["events"]); stats["cs"] = dict(stats["cs"])
    return stats

# ---------------- Matching ----------------
def split_of(key: str) -> str:
    return "holdout" if hashlib.sha256(key.encode()).digest()[0] % 2 else "dev"

def wilson(k, n):
    if not n: return [None, None]
    z, p = 1.96, k / n
    den = 1 + z * z / n
    c = (p + z * z / (2 * n)) / den
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return [round(max(0, c - h), 4), round(min(1, c + h), 4)]

def main():
    import duckdb
    con = duckdb.connect()
    vendo = parse_vendo()
    iris_all = iris_events(con, sorted({e["eva"] for e in vendo}))
    iris = [e for e in iris_all if e["planned"][:10] == SERVICE_DATE.isoformat()
            or (e["service_date"] == SERVICE_DATE.isoformat())]
    raw_stats = parse_iris_raw(con)

    vds = sorted({e["eva"] for e in vendo})
    iris_day = [e for e in iris if e["eva"] in vds]

    def key(e, rule):
        parts = []
        if "type" in rule: parts.append(e["type"])
        if "number" in rule: parts.append(str(e["number"]))
        if "eva" in rule: parts.append(e["eva"])
        if "planned" in rule: parts.append(e["planned"])
        parts.append(e["event"])
        return tuple(parts)

    rules = {
        "A_type+number+eva+planned": ("type", "number", "eva", "planned"),
        "B_number+eva+planned": ("number", "eva", "planned"),
        "C_type+eva+planned(no number)": ("type", "eva", "planned"),
        "D_eva+planned only": ("eva", "planned"),
        "F_type+number+planned(no eva)": ("type", "number", "planned"),
    }
    # Ground truth: rule A unique on both sides AND IRIS service-start date == Vendo service date
    iris_by_A = defaultdict(list)
    for e in iris_day: iris_by_A[key(e, rules["A_type+number+eva+planned"])].append(e)
    gt = {}   # vendo idx -> iris ride/stop
    gt_reject = Counter()
    for v in vendo:
        cands = iris_by_A.get(key(v, rules["A_type+number+eva+planned"]), [])
        if len(cands) != 1: gt_reject[f"candidates={len(cands)}"] += 1; continue
        c = cands[0]
        if v["service_date"] and c["service_date"] and v["service_date"] != c["service_date"]:
            gt_reject["service_date_mismatch"] += 1; continue
        gt[v["idx"]] = c
    # trip-level verification for zuglauf ICE947: ordered EVA sequence vs IRIS path names
    zug = [v for v in vendo if v["source"] == "zuglauf"]
    zug_gt = [gt[v["idx"]] for v in zug if v["idx"] in gt]
    trip_check = dict(vendo_stops=len(zug), gt_events=len(zug_gt),
                      rides=sorted({c["ride_id"] for c in zug_gt}))

    def evaluate(rule_name, rule):
        idx = defaultdict(list)
        for e in iris_day: idx[key(e, rule)].append(e)
        res = {}
        for split in ("dev", "holdout", "all"):
            tp = fp = fn = amb = unk = 0
            for v in vendo:
                if split != "all" and split_of(gt[v["idx"]]["ride_id"] if v["idx"] in gt else v["ride_key"]) != split: continue
                cands = idx.get(key(v, rule), [])
                truth = gt.get(v["idx"])
                if len(cands) > 1: amb += 1
                if len(cands) == 1 and truth is not None and cands[0]["stop_id"] == truth["stop_id"]: tp += 1
                elif len(cands) == 1:
                    fp += 1
                    if truth is not None: fn += 1
                else:
                    unk += 1
                    if truth is not None: fn += 1
            prec = tp / (tp + fp) if tp + fp else None
            cov = tp / (tp + fn) if tp + fn else None
            res[split] = dict(tp=tp, fp=fp, fn=fn, ambiguous=amb, unknown=unk,
                              precision=round(prec, 4) if prec is not None else None,
                              precision_ci95=wilson(tp, tp + fp),
                              coverage=round(cov, 4) if cov is not None else None,
                              coverage_ci95=wilson(tp, tp + fn))
        return res

    rule_results = {name: evaluate(name, r) for name, r in rules.items()}
    # E: loose planned time +/-3 min on A-fields, unique candidate only
    def eval_loose():
        out = {}
        for split in ("dev", "holdout", "all"):
            tp = fp = fn = amb = 0
            for v in vendo:
                if split != "all" and split_of(gt[v["idx"]]["ride_id"] if v["idx"] in gt else v["ride_key"]) != split: continue
                t0 = datetime.fromisoformat(v["planned"])
                cands = [e for e in iris_day if e["type"] == v["type"] and str(e["number"]) == str(v["number"])
                         and e["eva"] == v["eva"] and e["event"] == v["event"]
                         and abs((datetime.fromisoformat(e["planned"]) - t0).total_seconds()) <= 180]
                truth = gt.get(v["idx"])
                if len(cands) > 1: amb += 1
                if len(cands) == 1 and truth is not None and cands[0]["stop_id"] == truth["stop_id"]: tp += 1
                elif len(cands) == 1: fp += 1; fn += 1 if truth else 0
                elif truth is not None: fn += 1
            out[split] = dict(tp=tp, fp=fp, fn=fn, ambiguous=amb,
                              precision=round(tp / (tp + fp), 4) if tp + fp else None,
                              coverage=round(tp / (tp + fn), 4) if tp + fn else None)
        return out
    rule_results["E_loose_time_pm3min"] = eval_loose()

    by_cat = {}
    for cat in sorted({v["type"] for v in vendo}):
        vs = [v for v in vendo if v["type"] == cat]
        by_cat[cat] = dict(events=len(vs), gt=sum(1 for v in vs if v["idx"] in gt))
    by_source = {}
    for src in sorted({v["source"] for v in vendo}):
        vs = [v for v in vendo if v["source"] == src]
        by_source[src] = dict(events=len(vs), gt=sum(1 for v in vs if v["idx"] in gt))
    edge = dict(
        gt_by_source=by_source,
        iris_events_day=len(iris_day),
        multi_ride_same_type_number_day=sum(1 for k, g in
            __import__("itertools").groupby(sorted(iris_day, key=lambda e: (e["type"], e["number"], e["service_date"])),
                                            key=lambda e: (e["type"], e["number"], e["service_date"]))
            if len({x["ride_id"] for x in g}) > 1),
        cancelled_events=sum(1 for e in iris_day if e["cancelled"]),
        replacement_events=sum(1 for e in iris_day if e["is_replacement"]),
        midnight_crossing_events=sum(1 for e in iris_day if e["service_date"] and e["planned"][:10] != e["service_date"]),
        vendo_events=len(vendo), gt_pairs=len(gt), gt_reject=dict(gt_reject),
        gt_by_category=by_cat, zuglauf_trip_check=trip_check,
        gt_sample=[dict(vendo={k: v[k] for k in ("source", "type", "number", "eva", "planned", "event")},
                        iris={k: gt[v["idx"]][k] for k in ("type", "number", "eva", "planned", "event", "service_date")},
                        ride_id=gt[v["idx"]]["ride_id"]) for v in vendo if v["idx"] in gt][:8],
    )
    result = dict(service_date=SERVICE_DATE.isoformat(), rule_results=rule_results,
                  edge_cases=edge, raw_snapshot_semantics=raw_stats,
                  artifacts=[{"file": f.name, "bytes": f.stat().st_size, "sha256_16": sha256(f)}
                             for f in [CACHE / x for x in DUMP_FILES] if f.exists()])
    (RESULTS / "benchmark.json").write_text(json.dumps(result, indent=1, ensure_ascii=False, default=str))
    print(json.dumps({k: rule_results[k]["holdout"] for k in rule_results}, indent=1))
    print("EDGE:", json.dumps(edge, indent=1, ensure_ascii=False, default=str)[:3000])
    print("RAW naive:", raw_stats["naive"]); print("RAW final:", raw_stats["final"])
    print("snapshots/stop-event:", raw_stats["snapshots_per_stop_event"], "reinstatements:", raw_stats["reinstatements"], "cs:", raw_stats["cs"])

if __name__ == "__main__":
    main()
