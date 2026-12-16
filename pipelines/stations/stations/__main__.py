"""Run the station pipeline: extract and load (dlt), transform and test (dbt), publish the pack.

    uv run python -m stations --out build
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import dlt

from .publish import publish
from .sources import fetch_all, stations_raw

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=ROOT / "build")
    parser.add_argument("--database", type=Path, default=ROOT / "build" / "stations.duckdb")
    args = parser.parse_args()
    args.database.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="stations-") as work:
        inputs = fetch_all(Path(work))
        pipeline = dlt.pipeline(
            pipeline_name="stations",
            destination=dlt.destinations.duckdb(str(args.database)),
            dataset_name="raw",
            pipelines_dir=str(Path(work) / "dlt"),
        )
        print(pipeline.run(stations_raw(inputs)), flush=True)

    # dbt builds the models and runs every test; a failed test stops before publishing.
    env_vars = {
        "STATIONS_DUCKDB": str(args.database.resolve()),
        "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
    }
    subprocess.run(
        ["dbt", "build", "--project-dir", str(ROOT / "transform"),
         "--profiles-dir", str(ROOT / "transform")],
        check=True,
        env={**os.environ, **env_vars},
    )
    manifest = publish(args.database, args.out)
    json.dump({"build": manifest["build"], "stations": manifest["stations"], "tiles": len(manifest["tiles"])}, sys.stdout)
    print()


if __name__ == "__main__":
    main()
