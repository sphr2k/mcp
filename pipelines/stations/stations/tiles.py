"""The published tile contract, shared with the imtakt-plus Worker.

A build is a directory `<build>/` with one JSON file per tile and a top-level
`manifest.json` that names the current build, so a reader switches builds
atomically. A tile is `<build>/tiles/<i>/<j>.json` with
i = floor(lat / TILE_DEGREES) and j = floor(lon / TILE_DEGREES), and holds
rows [dhid, name, lat, lon, vrs_number | null].
"""

import math

FORMAT = "stations-tiles/v1"
TILE_DEGREES = 0.1


def tile_of(lat: float, lon: float) -> tuple[int, int]:
    return math.floor(lat / TILE_DEGREES), math.floor(lon / TILE_DEGREES)


def tile_path(build: str, i: int, j: int) -> str:
    return f"{build}/tiles/{i}/{j}.json"
