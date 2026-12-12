#!/bin/sh
# Materializes the Git-pinned upstream integrations and the locked Pyodide packages.
# scripts/build-workers.ts runs this before scripts/build-python-worker.ts.
set -eu
cd "$(dirname "$0")"
bun ../../scripts/sync-python-upstreams.ts
uv run --locked pywrangler sync
