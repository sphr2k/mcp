# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""#36 OpenBoards -> piebro/IRIS join: does rule A find exactly the right historical ride?

Input: results/openboards-capture-<day>.jsonl.gz (capture-openboards.mjs) and the piebro
raw partitions of D-1 and D (loaded via live_benchmark.load_iris_rides).

Ground truth is built WITHOUT train type or number: an IRIS ride is the GT ride of an
OpenBoards event when its EVA sequence starts at the journey's origin EVA, ends at its
destination EVA, contains the board EVA and all via EVAs in order, and its planned time
at the board EVA is within 15 minutes of the OpenBoards scheduled time. Events with no
or more than one such ride get no GT. Rule A (service date + normalised type + number +
EVA + planned minute + event, unique candidate) is then scored against that GT.

Run: uv run specs/imtakt-research/openboards_join.py 2026-12-16
Output: results/openboards-join-<day>.json
"""
import gzip, json, math, sys
from collections import Counter, defaultdict
from datetime import date, datetime
from zoneinfo import ZoneInfo

import duckdb
from live_benchmark import RESULTS, load_iris_rides

BERLIN = ZoneInfo("Europe/Berlin")


def local_minute(iso):
    return datetime.fromisoformat(iso).astimezone(BERLIN).strftime("%Y-%m-%dT%H:%M")


def wilson_lb(k, n, z=1.96):
    if n == 0:
        return None
    p = k / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n)


def norm_type(t):
    return (t or "").upper().strip()


def is_subsequence(needles, hay):
    it = iter(hay)
    return all(any(h == n for h in it) for n in needles)


def main(day_s):
    day = date.fromisoformat(day_s)
    events = {}  # (kind, eva, journeyId) -> entry; rounds overlap, keep the latest snapshot
    calls = Counter()
    for path in sorted(RESULTS.glob(f"openboards-capture-{day_s}*.jsonl.gz")):
      with gzip.open(path, "rt") as g:
        lines = []
        try:
            for line in g:
                lines.append(line)
        except EOFError:  # capture still running: last gzip block not flushed yet
            pass
        for line in lines:
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            calls[r["status"]] += 1
            for e in r["entries"]:
                events[(r["kind"], e["evaNumber"], e["journeyId"])] = e
    rides = load_iris_rides(duckdb.connect(), day)

    idx_a = defaultdict(set)  # rule A key -> ride ids
    by_eva = defaultdict(set)  # eva -> ride ids (for GT search)
    # piebro only polls a fixed station list, so its ride sequences contain only those
    # stations; via stops outside that list can never appear and are dropped from the GT check
    for rid, stops in rides.items():
        for s in stops:
            by_eva[s["eva"]].add(rid)
            for ev in ("arr", "dep"):
                if s[ev]:
                    idx_a[(s["service_date"], norm_type(s["type"]), s["number"], s["eva"], s[ev], ev)].add(rid)

    res = Counter()
    per_type = defaultdict(Counter)
    examples = defaultdict(list)
    gt_rides, a_rides, fp_rides = set(), set(), set()
    for (kind, eva_s, jid), e in events.items():
        ev = "dep" if kind == "departures" else "arr"
        t, info = e["transport"], e["journeyInfo"]
        eva = int(eva_s)
        planned = local_minute(e["timeSchedule"])
        ttype = norm_type(t.get("category"))
        res["events"] += 1
        per_type[ttype]["events"] += 1
        # --- independent GT (no type/number)
        seq_need = [int(info["origin"]["evaNumber"])] if info.get("origin") else []
        vias = [int(v["evaNumber"]) for v in t.get("via", []) if v.get("evaNumber") and int(v["evaNumber"]) in by_eva]
        res["via_dropped_not_in_piebro"] += sum(1 for v in t.get("via", []) if v.get("evaNumber") and int(v["evaNumber"]) not in by_eva)
        dest = int(info["destination"]["evaNumber"]) if info.get("destination") else None
        cands = []
        for rid in by_eva.get(eva, ()):
            seq = [s["eva"] for s in rides[rid]]
            if seq_need and seq[0] != seq_need[0]:
                continue
            if dest and seq[-1] != dest:
                continue
            st = next((s for s in rides[rid] if s["eva"] == eva), None)
            if not st or not st[ev] or abs((datetime.fromisoformat(st[ev]) - datetime.fromisoformat(planned)).total_seconds()) > 900:
                continue
            here = seq.index(eva)
            if ev == "dep" and not is_subsequence(vias, seq[here + 1 :]):
                continue
            # arrival boards list the via stops backwards from the board station (nearest first)
            if ev == "arr" and not is_subsequence(vias[::-1], seq[:here]):
                continue
            cands.append(rid)
        gt = cands[0] if len(cands) == 1 else None
        if len(cands) > 1:
            res["gt_ambiguous"] += 1
        if gt:
            res["gt"] += 1
            per_type[ttype]["gt"] += 1
            gt_rides.add(gt)
        # --- rule A
        service_date = info["scheduledStartTime"][:10]
        a = idx_a.get((service_date, ttype, str(t.get("journeyNumber")), eva, planned, ev), set())
        if len(a) > 1:
            res["a_ambiguous"] += 1
        pred = next(iter(a)) if len(a) == 1 else None
        if pred:
            res["a_pred"] += 1
            per_type[ttype]["a_pred"] += 1
            a_rides.add(pred)
        if pred and gt:
            if pred == gt:
                res["a_tp"] += 1
                per_type[ttype]["a_tp"] += 1
            else:
                res["a_fp"] += 1
                per_type[ttype]["a_fp"] += 1
                fp_rides.add(pred)
                if len(examples["fp"]) < 30:
                    examples["fp"].append(dict(kind=kind, eva=eva, desc=t.get("journeyDescription"), planned=planned, pred=pred, gt=gt))
        elif pred and not gt:
            res["a_pred_no_gt"] += 1
        elif gt and not pred:
            res["a_miss"] += 1
            per_type[ttype]["a_miss"] += 1
            if len(examples["miss"]) < 30:
                gs = next(s for s in rides[gt] if s["eva"] == eva)
                examples["miss"].append(
                    dict(kind=kind, eva=eva, desc=t.get("journeyDescription"), planned=planned, service_date=service_date,
                         iris=dict(type=gs["type"], number=gs["number"], service_date=gs["service_date"], planned=gs[ev]))
                )
    scored = res["a_tp"] + res["a_fp"]
    out = dict(
        day=day_s,
        calls=dict(calls),
        iris_rides=len(rides),
        counts=dict(res),
        rule_a_precision=(res["a_tp"] / scored) if scored else None,
        rule_a_precision_ci95_lb_events=wilson_lb(res["a_tp"], scored),
        rule_a_recall_on_gt=(res["a_tp"] / res["gt"]) if res["gt"] else None,
        rides=dict(gt=len(gt_rides), a_pred=len(a_rides), a_fp=len(fp_rides),
                   ci95_lb_rides=wilson_lb(len(a_rides & gt_rides) - len(fp_rides), len(a_rides & gt_rides))),
        per_type={k: dict(v) for k, v in sorted(per_type.items(), key=lambda kv: -kv[1]["events"])},
        examples=examples,
    )
    (RESULTS / f"openboards-join-{day_s}.json").write_text(json.dumps(out, indent=1, ensure_ascii=False))
    print(json.dumps({k: out[k] for k in ("calls", "iris_rides", "counts", "rule_a_precision", "rule_a_precision_ci95_lb_events", "rule_a_recall_on_gt", "rides")}, indent=1))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else date.today().isoformat())
