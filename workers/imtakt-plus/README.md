# ImTakt MCP enrichment proxy

This managed Worker is a drop-in replacement for the existing external ImTakt MCP upstream. It forwards the official Streamable HTTP MCP protocol, including tool discovery, unchanged tool names and input schemas, session headers, and find/doctor. The proxy automatically enriches the structured and text JSON of status, plan, show, and follow. Clients do not need a second tool call or a particular skill. The upstreams are the official ImTakt API, the public [Netnou JSON API](https://github.com/xiidoz/netnou/blob/main/docs/api.md) and the VRS timetable system (ASS) as served by swb-mobil.de. Configure trusted `IMTAKT_UPSTREAM` and `OEPNV_UPSTREAM` to replace the defaults. No upstream availability guarantee is assumed.

## Operational evidence

- For departure status, use the resolved station, exact scheduled time, line, compatible mode and direction. For arrivals, check the exact calling point of a matched trip.
- For routing, verify each ride using a uniquely matched boarding departure plus the trip's boarding and alighting stations, their scheduled times and order. The compact plan is joined to a full plan by option ID (with show fallback); compact show legs are aligned by run and endpoint IDs. A skipped boarding or alighting stop or an explicit trip cancellation makes that leg and the journey unusable. Other skipped stops do not by themselves invalidate the journey.
- For follow, identify the run using an upcoming departure and verify ordered calling points. All-skipped trips count as cancelled; partial skips are attached to the corresponding stops.
- Evidence requires fresh upstream feed and snapshot timestamps (120-second maximum age). Nullable delay stays unknown; outside the SWB board rule below, no missing departure, failed request or unmatched trip is interpreted as cancellation.

## VRS board (via swb-mobil.de)

GTFS.de/DELFI carries the planned timetable but, for example, no realtime or cancellations for Bonn's Stadtbahn, so ImTakt and ÖPNV.live leave those runs `unknown`. swb-mobil.de, the BONNmobil app backend, serves the VRS timetable system (ASS): `stationboards/ass/<VRS stop number>` carries the dispatch of every operator at the stop (SWB, KVB, RSVG, DB and others) for the VRS area and some neighbours such as Düsseldorf and Koblenz. It flags cancelled runs and omits planned runs that are not operated, which count as cancelled too. Wherever it has the stop, it leads for tram and bus. It is an unofficial app backend; the official VRS interfaces (ASS, TRIAS, GTFS-RT) need a user agreement and are the intended replacement.

- A station maps to a VRS stop by ID with the station index from `pipelines/stations`: the station's DHID is the zHV station with the same name (ignoring case and punctuation; ImTakt uses DELFI's names) within 1 km, and the VRS stop is the one the VRS location search (`journeys/ass/locations`, also tried with shorter tails of the name) returns with that DHID as its global ID. No unique DHID or no such VRS stop: the board is not consulted. Without the index (no `ASSETS` binding, or it cannot be read) the older name rule applies: every word of the VRS name occurs in the station name ("Gottesweg (Köln)" for "Köln Zollstock Gottesweg"), within 300 metres, exactly one stop. Stations outside a box around NRW's south and Koblenz are never looked up.
- A run is identified by line, the same planned minute (the board has seconds) and a matching direction. Its `cancelled` flag marks it cancelled, its realtime sets the delay, and ÖPNV.live is not used for it.
- A tram run is marked cancelled (`reason: not_in_operator_board`) when the board's tram departures span its planned time and no run of its line lies within two minutes (DELFI and the board can differ by a minute). A bus run is marked so only under the same condition and when the board lists its line at all, because some bus lines are missing from the board. Runs stay in the response, struck through like any cancellation; journeys riding them become `usable: false`.
- Never marked as not operated: a run ImTakt itself reports in realtime, and a run planned to leave within the next minute, because the board drops runs once they have left.
- Every board verdict carries `enrichment.basis`: the board stop (id and name), the matched run (planned and expected time, headsign, flag) or, for a run that is not operated, the board period checked, and the rule applied.
- Anything the board cannot decide, or a board failure, falls through to ÖPNV.live. Follow and arrivals are not checked against the board. Trains are not checked against it.

## Station index

The build (`stations-assets.ts`) fetches the release that `stations-pin.json` names by digest and writes each 0.1° tile as a static asset, which the Worker reads through the `ASSETS` binding. The Worker answers every request itself (`runWorkerFirst`), so the assets are not reachable from outside. Cloudflare passes no `ctx.access` to a Worker with static assets, so the Worker verifies the Access token itself (`src/access.ts`) and needs `ACCESS_ISSUER` and `ACCESS_AUD`. Renovate raises the pin after each weekly data release.

## Station resolution

The resolver restricts candidates to 500 metres and compatible modes, prefers a unique case-insensitive exact match, then a unique exact name within 100 metres despite differing modes (with a machine-readable mode_mismatch warning), then a unique normalized name (including town and common abbreviations), and finally Fuzzball WRatio >=90 with a >=5-point lead. Ties and weak matches fail closed. Fuzzball implements the WRatio family, but is not byte-for-byte identical to Python RapidFuzz.

The station index is cached in compact columns for up to ten minutes per isolate and revalidated using its ETag. Mappings are recomputed, not persisted as permanent cross-provider IDs. Departure lookup uses the exact indexed coordinate and verifies the returned name and location. A changed/mismatched board invalidates the index. Trip IDs are scoped to the current feed and service day. The 1,000-stop holdout coverage benchmark and remaining independently labelled precision validation are tracked in issue #14.

Data attribution: [GTFS.de](https://gtfs.de/) and [DELFI](https://www.delfi.de/) via [öpnv.live](https://öpnv.live/). Keep upstream attribution and applicable feed licenses when displaying or redistributing data.

## Validation and rollout

Run `bun install --frozen-lockfile && bun test` from this directory. The build/release component and Worker are named `imtakt-plus`. Production registers it as a separate Portal server `imtakt-plus` next to the unchanged external `imtakt` server, because Cloudflare cannot change an existing server's hostname or auth type in place. Portal membership, access settings and deployment live in the private infra configuration. Rollback switches Portal membership back to `imtakt`.
