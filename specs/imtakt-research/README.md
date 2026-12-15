# ImTakt research gate (issue #36) – spike artifacts

Empirical, reproducible checks for the historical-data / train-matching gate.
No production code. See the full report:
[docs/research/imtakt/research-gate-2026-12-15.md](../../docs/research/imtakt/research-gate-2026-12-15.md)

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
```

Downloads are cached in `cache/` (gitignored): piebro HF parquet files
(Dec 2024) and db-vendo-client traffic dumps @ `c228bffaa279`.
