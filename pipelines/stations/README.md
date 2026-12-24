# Station index

Builds the station index imtakt-plus uses to map an ImTakt station to its
official stop ID (DHID). ImTakt hides DHIDs, so the mapping is by coordinate.

```sh
mise run check
mise run build
```

## Stages

1. **Extract and load (dlt, `stations/sources.py`).** Downloads every input
   first, then loads it unchanged into DuckDB (`build/stations.duckdb`,
   schema `raw`), together with each file's URL, Last-Modified, size and
   SHA-256 (`raw.source_files`).
   - `zhv_stations`: DELFI zentrales Haltestellenverzeichnis, stations (Type S),
     about 290 000. The newest dated file is found by probing back from today;
     set `ZHV_URL` to pin one.
   - `vrs_stops`: `stops.txt` of the go.Rheinland GTFS feed; its stop IDs are DHIDs.
2. **Transform and test (dbt, `transform/`).** `stations` is one row per DHID
   from the zHV, with `in_vrs_feed`. The VRS-internal (ASS) stop number is not
   derivable from the DHID (de:07138:020021 is ASS 96734) and is not published.
   The tests stop the run before publishing on duplicate IDs, coordinates
   outside Germany, fewer than 95 % of VRS feed stations found in the zHV or a
   truncated zHV.
3. **Publish (`stations/publish.py`).** Writes `pack.bin` (all tiles' JSON,
   concatenated) and `index.json` (build, sources and each 0.1° tile's offset
   and length in the pack); the contract is in `stations/tiles.py`. The build
   ID is the pack's hash, so an unchanged input produces the same build.
4. **Release (`.github/workflows/stations.yml`, main only).** Weekly and on
   dispatch, the files are released as `ghcr.io/sphr2k/mcp/stations-index` with
   a signed record. The stack `stations` in sphr2k/cloud uploads them to the R2
   bucket `mcp-stations`: `index/<build>/pack.bin`, `index/<build>/index.json`,
   then `index/current.json`, which imtakt-plus reads to find the build. An
   unchanged build uploads nothing.

Add a source as another dlt resource plus a staging model, and join it in
`stations`.

Data: DELFI e.V. zHV and VRS GTFS, both openly licensed; keep the attribution
listed in the manifest's sources when displaying derived data.
