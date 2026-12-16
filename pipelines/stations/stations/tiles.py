"""The published station pack, shared with the imtakt-plus Worker.

A build is two files:
- `pack.bin`: the tiles' JSON texts concatenated (UTF-8);
- `index.json`: {"format", "build", "tileDegrees", "pack": {"bytes", "sha256"},
  "tiles": {"<i>/<j>": [offset, length]}, ...}.
A reader loads the index once and range-reads one tile. Tile (i, j) holds the
stations with i = floor(lat / TILE_DEGREES) and j = floor(lon / TILE_DEGREES)
as rows [dhid, name, lat, lon].
"""

import math

FORMAT = "stations-pack/v1"
TILE_DEGREES = 0.1


def tile_of(lat: float, lon: float) -> tuple[int, int]:
    return math.floor(lat / TILE_DEGREES), math.floor(lon / TILE_DEGREES)


def tile_key(i: int, j: int) -> str:
    return f"{i}/{j}"
