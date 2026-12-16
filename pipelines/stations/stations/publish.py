"""Write the `stations` model as tiles plus a manifest into a directory."""

import datetime as dt
import hashlib
import json
from collections import defaultdict
from pathlib import Path

import duckdb

from .tiles import FORMAT, TILE_DEGREES, tile_of, tile_path


def publish(database: Path, out: Path) -> dict:
    with duckdb.connect(str(database), read_only=True) as db:
        rows = db.execute(
            "select dhid, name, lat::double, lon::double, vrs_number from main.stations order by dhid"
        ).fetchall()
        files = db.execute(
            "select dataset, url, last_modified, bytes, sha256, fetched_at"
            " from raw.source_files order by dataset"
        ).fetchall()
    tiles: dict[tuple[int, int], list] = defaultdict(list)
    for dhid, name, lat, lon, vrs in rows:
        tiles[tile_of(lat, lon)].append([dhid, name, round(lat, 6), round(lon, 6), vrs])
    # The build id is the content hash, so an unchanged input republishes nothing new.
    content = hashlib.sha256(
        json.dumps(sorted(tiles.items()), ensure_ascii=False).encode()
    ).hexdigest()
    build = content[:16]
    for (i, j), entries in tiles.items():
        path = out / tile_path(build, i, j)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(entries, ensure_ascii=False, separators=(",", ":")))
    manifest = {
        "format": FORMAT,
        "build": build,
        "tileDegrees": TILE_DEGREES,
        "stations": len(rows),
        "tiles": len(tiles),
        "generatedAt": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"),
        "sources": [
            dict(zip(["dataset", "url", "lastModified", "bytes", "sha256", "fetchedAt"], f))
            for f in files
        ],
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=1, default=str)
    )
    return manifest
