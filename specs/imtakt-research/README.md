# ImTakt research gate (issue #36) – spike artifacts

Empirical, reproducible checks for the historical-data / train-matching gate.
No production code. See the full report:
[docs/research/imtakt/research-gate-2026-12-15.md](../../docs/research/imtakt/research-gate-2026-12-15.md)

The measured result files, `d1-spike/` and `egress-probe/` stay on the branch
[`research/imtakt-gate-36`](https://github.com/sphr2k/mcp/tree/research/imtakt-gate-36/specs/imtakt-research).
The raw OpenBoards captures are not published, because their terms of use are unclear.

## Run

```sh
# Matching benchmark (IRIS piebro vs archived Vendo dumps, service day 2024-12-16)
uv run specs/imtakt-research/benchmark.py
# -> specs/imtakt-research/results/benchmark.json

# Storage/statistics spike (DuckDB -> SQLite/D1-shaped aggregates, Dec 2024 sample)
uv run specs/imtakt-research/storage_spike.py
# -> specs/imtakt-research/results/storage_spike.json (+ agg_spike.sqlite, gitignored)

# Live db-vendo-client identity inventory (profiles db/dbnav/dbweb/dbris)
cd specs/imtakt-research && bun install && bun run capture:vendo
# -> specs/imtakt-research/results/vendo-capture.json

# Independent live benchmark: Transitous/MOTIS live capture vs piebro IRIS raw
cd specs/imtakt-research && bun capture-live.mjs 2026-12-11 2026-12-12 2026-12-13 2026-12-14
uv run specs/imtakt-research/live_benchmark.py 2026-12-11 2026-12-12 2026-12-13 2026-12-14
# -> specs/imtakt-research/results/live-benchmark.json
```

Downloads are cached in `cache/` (gitignored): piebro HF parquet files
(Dec 2024) and db-vendo-client traffic dumps @ `c228bffaa279`.

## Counter-check capture, egress probe, D1 measurement

```sh
# disjoint station/corridor set (frozen rules and GT logic)
cd specs/imtakt-research && CAPTURE_SET=holdout bun capture-live.mjs 2026-12-11 2026-12-12 2026-12-13 2026-12-14
CAPTURE_SET=holdout uv run specs/imtakt-research/live_benchmark.py 2026-12-11 2026-12-12 2026-12-13 2026-12-14
# -> results/live-benchmark-holdout.json

# Temporary Cloudflare Worker probes (need `cf auth login`; replace <PROBE_KEY>, delete Worker/DB afterwards)
#   egress-probe/  Vendo reachability from a Worker -> results/worker-egress-probe.json
#   d1-spike/      remote D1 import (load.py) + in-Worker latency (worker.mjs) -> results/d1-remote-measurement.json
```
