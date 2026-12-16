"""Write the `stations` model as a pack plus its index (see tiles.py)."""

import datetime as dt
import hashlib
import json
from collections import defaultdict
from pathlib import Path

import duckdb

from .tiles import FORMAT, TILE_DEGREES, tile_key, tile_of


def publish(database: Path, out: Path) -> dict:
    with duckdb.connect(str(database), read_only=True) as db:
        rows = db.execute(
            "select dhid, name, lat::double, lon::double from main.stations order by dhid"
        ).fetchall()
        files = db.execute(
            "select dataset, url, last_modified, bytes, sha256, fetched_at"
            " from raw.source_files order by dataset"
        ).fetchall()
    tiles: dict[tuple[int, int], list] = defaultdict(list)
    for dhid, name, lat, lon in rows:
        tiles[tile_of(lat, lon)].append([dhid, name, round(lat, 6), round(lon, 6)])
    pack = bytearray()
    offsets = {}
    for (i, j) in sorted(tiles):
        text = json.dumps(tiles[(i, j)], ensure_ascii=False, separators=(",", ":")).encode()
        offsets[tile_key(i, j)] = [len(pack), len(text)]
        pack += text
    digest = hashlib.sha256(pack).hexdigest()
    # The build id is the pack's hash, so an unchanged input produces the same build.
    index = {
        "format": FORMAT,
        "build": digest[:16],
        "tileDegrees": TILE_DEGREES,
        "stations": len(rows),
        "pack": {"bytes": len(pack), "sha256": digest},
        "generatedAt": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"),
        "sources": [
            dict(zip(["dataset", "url", "lastModified", "bytes", "sha256", "fetchedAt"], f))
            for f in files
        ],
        "tiles": offsets,
    }
    out.mkdir(parents=True, exist_ok=True)
    (out / "pack.bin").write_bytes(pack)
    (out / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, separators=(",", ":"), default=str)
    )
    return index
