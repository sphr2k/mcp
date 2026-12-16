import io
import json
import zipfile
from pathlib import Path

import duckdb

from stations.publish import publish
from stations.sources import gtfs_stop_rows, zhv_rows
from stations.tiles import TILE_DEGREES, tile_of, tile_path


def zip_with(path: Path, name: str, text: str, encoding: str = "utf-8") -> Path:
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(name, text.encode(encoding))
    return path


def test_tile_contract_matches_the_worker_formula():
    # The Worker computes Math.floor(lat / 0.1); Python's float division is the same IEEE
    # operation. Values checked against Bun: 50.9 / 0.1 is 508.99999999999994, 7.0 / 0.1 is 70.
    assert TILE_DEGREES == 0.1
    assert tile_of(50.93577, 6.947678) == (509, 69)
    assert tile_of(50.9, 7.0) == (508, 70)
    assert tile_of(-0.05, -0.05) == (-1, -1)
    assert tile_path("b", 509, 69) == "b/tiles/509/69.json"


def test_zhv_keeps_stations_and_parses_decimal_commas(tmp_path):
    csv = (
        '﻿"SeqNo";"Type";"DHID";"Parent";"Name";"Latitude";"Longitude";"MunicipalityCode";'
        '"Municipality";"DistrictCode";"District";"Description";"Authority";"DelfiName";"THID";'
        '"TariffProvider";"LastOperationDate";"SEV"\r\n'
        '"1";"S";"de:05315:11111";"de:05315:11111";"Köln Neumarkt";"50,93577";"6,947678";'
        '"05315000";"Köln";"";"";"";"VRR";"-";"X";"-";"";"nein"\r\n'
        '"2";"Q";"de:05315:11111:1";"de:05315:11111";"Gleis 1";"50,935147";"6,949313";'
        '"00000000";"-";"-";"-";"";"VRR";"-";"-";"-";"";"nein"\r\n'
    )
    rows = list(zhv_rows(zip_with(tmp_path / "z.zip", "zHV.csv", csv)))
    assert rows == [
        {
            "dhid": "de:05315:11111",
            "name": "Köln Neumarkt",
            "lat": 50.93577,
            "lon": 6.947678,
            "municipality_code": "05315000",
            "municipality": "Köln",
            "authority": "VRR",
        }
    ]


def test_gtfs_stops(tmp_path):
    txt = (
        "stop_id,stop_code,stop_name,stop_desc,stop_lat,stop_lon,zone_id,stop_url,"
        "location_type,parent_station,stop_timezone\n"
        "de:05315:11111,,Köln Neumarkt,,50.935770,6.947677,,,1,,\n"
        "de:05315:11111:3:22,A,Köln Neumarkt (Bussteig A),,50.936315,6.948044,,,0,de:05315:11111,\n"
    )
    rows = list(gtfs_stop_rows(zip_with(tmp_path / "g.zip", "stops.txt", txt)))
    assert [(r["stop_id"], r["location_type"], r["parent_station"]) for r in rows] == [
        ("de:05315:11111", "1", None),
        ("de:05315:11111:3:22", "0", "de:05315:11111"),
    ]


def test_publish_writes_tiles_and_a_manifest_naming_its_sources(tmp_path):
    db = tmp_path / "s.duckdb"
    with duckdb.connect(str(db)) as con:
        con.execute("create schema raw")
        con.execute(
            "create table main.stations as select * from (values"
            " ('de:05315:11111', 'Köln Neumarkt', 50.93577, 6.947678, '11111'),"
            " ('de:05111:18235', 'Düsseldorf Hbf', 51.220254, 6.792997, null))"
            " t(dhid, name, lat, lon, vrs_number)"
        )
        con.execute(
            "create table raw.source_files as select 'zhv' as dataset, 'u' as url,"
            " 'm' as last_modified, 1 as bytes, 'h' as sha256, now() as fetched_at"
        )
    out = tmp_path / "out"
    manifest = publish(db, out)
    assert manifest["stations"] == 2 and manifest["tiles"] == 2
    assert json.loads((out / "manifest.json").read_text())["sources"][0]["sha256"] == "h"
    tile = json.loads((out / tile_path(manifest["build"], 509, 69)).read_text())
    assert tile == [["de:05315:11111", "Köln Neumarkt", 50.93577, 6.947678, "11111"]]
    # Same content, same build id: an unchanged input publishes nothing new.
    assert publish(db, tmp_path / "again")["build"] == manifest["build"]
