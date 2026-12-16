"""dlt sources: raw station data, loaded unchanged apart from column selection.

Each source records the file it read (URL, Last-Modified, size, SHA-256) in
`source_files`, so every published build names its exact inputs.
"""

import csv
import datetime as dt
import hashlib
import io
import os
import urllib.error
import urllib.request
import zipfile
from collections.abc import Iterator
from pathlib import Path

import dlt

USER_AGENT = "mcp-stations-pipeline/1"
# DELFI publishes the zHV under a dated file name; the newest one is found by probing back.
ZHV_URL = "https://www.opendata-oepnv.de/fileadmin/datasets/delfi/{date}_zHV_gesamt.zip"
ZHV_LOOKBACK_DAYS = 60
VRS_GTFS_URL = "https://download.vrs.de/gtfs/google_transit_goR.zip"


def _request(url: str, method: str = "GET") -> urllib.request.Request:
    return urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT})


def latest_zhv_url(today: dt.date | None = None) -> str:
    """The newest dated zHV download, or ZHV_URL from the environment."""
    if os.environ.get("ZHV_URL"):
        return os.environ["ZHV_URL"]
    day = today or dt.date.today()
    for back in range(ZHV_LOOKBACK_DAYS):
        url = ZHV_URL.format(date=(day - dt.timedelta(days=back)).strftime("%Y%m%d"))
        try:
            with urllib.request.urlopen(_request(url, "HEAD"), timeout=30) as response:
                if response.status == 200:
                    return url
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
    raise RuntimeError(f"no zHV download in the last {ZHV_LOOKBACK_DAYS} days")


def download(url: str, directory: Path) -> tuple[Path, dict]:
    """Fetch a file to disk and describe it."""
    target = directory / url.rsplit("/", 1)[-1]
    digest = hashlib.sha256()
    with urllib.request.urlopen(_request(url), timeout=600) as response, target.open("wb") as out:
        modified = response.headers.get("Last-Modified")
        while chunk := response.read(1 << 20):
            digest.update(chunk)
            out.write(chunk)
    return target, {
        "url": url,
        "last_modified": modified,
        "bytes": target.stat().st_size,
        "sha256": digest.hexdigest(),
        "fetched_at": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"),
    }


def _member(archive: zipfile.ZipFile, suffix: str) -> str:
    names = [n for n in archive.namelist() if n.endswith(suffix)]
    if len(names) != 1:
        raise RuntimeError(f"expected one {suffix} in archive, found {names}")
    return names[0]


def _decimal(value: str) -> float | None:
    value = value.strip().replace(",", ".")
    return float(value) if value else None


def zhv_rows(path: Path) -> Iterator[dict]:
    """Stations (Type S) of the zHV CSV: semicolon separated, decimal commas, BOM."""
    with zipfile.ZipFile(path) as archive, archive.open(_member(archive, ".csv")) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for row in csv.DictReader(text, delimiter=";"):
            if row["Type"] != "S":
                continue
            yield {
                "dhid": row["DHID"],
                "name": row["Name"],
                "lat": _decimal(row["Latitude"]),
                "lon": _decimal(row["Longitude"]),
                "municipality_code": row["MunicipalityCode"],
                "municipality": row["Municipality"],
                "authority": row["Authority"],
            }


def gtfs_stop_rows(path: Path) -> Iterator[dict]:
    """stops.txt of a GTFS feed."""
    with zipfile.ZipFile(path) as archive, archive.open(_member(archive, "stops.txt")) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for row in csv.DictReader(text):
            yield {
                "stop_id": row["stop_id"],
                "name": row["stop_name"],
                "lat": _decimal(row["stop_lat"]),
                "lon": _decimal(row["stop_lon"]),
                "location_type": row.get("location_type") or "0",
                "parent_station": row.get("parent_station") or None,
            }


def fetch_all(work: Path, zhv_url: str | None = None, vrs_url: str = VRS_GTFS_URL) -> dict:
    """Download every input before loading, so a failed download loads nothing."""
    zhv, zhv_meta = download(zhv_url or latest_zhv_url(), work)
    vrs, vrs_meta = download(vrs_url, work)
    return {
        "zhv": zhv,
        "vrs_gtfs": vrs,
        "files": [{"dataset": "zhv", **zhv_meta}, {"dataset": "vrs_gtfs", **vrs_meta}],
    }


@dlt.source(name="stations_raw")
def stations_raw(inputs: dict):
    @dlt.resource(name="zhv_stations", write_disposition="replace", primary_key="dhid")
    def zhv_stations():
        yield from zhv_rows(inputs["zhv"])

    @dlt.resource(name="vrs_stops", write_disposition="replace", primary_key="stop_id")
    def vrs_stops():
        yield from gtfs_stop_rows(inputs["vrs_gtfs"])

    @dlt.resource(name="source_files", write_disposition="replace")
    def source_files():
        yield from inputs["files"]

    return zhv_stations, vrs_stops, source_files
