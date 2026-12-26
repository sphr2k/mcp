# Known MCP interfaces

These interfaces were observed in the user's gateway on 2026-12-02. Discover current schemas before calling; names and parameters may change. The following are semantic examples, not mandatory literal calls.

## ImTakt

- `imtakt_find({query})`: station resolution.
- `imtakt_plan({from, to, direction: "arrive", at: "2026-12-02T15:40:00+01:00", fare: "d-ticket", limit: 8})`: arrival-window search; use the actual journey date/time, not this example. Prefer resolved station IDs when ambiguity remains. `direction: "depart"` for departure search. Use appropriate fare constraints, not `d-ticket` by default for all users.
- `imtakt_show({optionId})`: detail, platforms, legs and transfers for an existing option.
- `imtakt_status`: live station board; inspect its schema.
- `imtakt_follow({runId})`: train movement and live calls.

Observed board fields: `departLocal`, `arriveLocal`, `lines`, `changes`, `optionId`, `arrivalOnTimePct`, `outcome.arrivalP50`, `outcome.arrivalP90`, `outcome.arrival.n`, `outcome.arrival.scope`, `outcome.arriveBy`, `outcome.pArriveBy`, `outcome.within`, `outcome.dataThrough`, `outcome.asOf`. The `outcome.arriveBy` deadline may differ from the requested plan anchor; check before using `pArriveBy`. Percentiles are local clock times in observed results; handle overnight journeys using date context. Identical physical trains across origin stations can have different estimates; inspect sample scope and avoid cherry-picking the most favorable forecast. Board metadata may describe live mode without explicit delay fields; fetch detail/status if necessary.

## Google Maps

- `google_maps_search_places({textQuery, pageSize: 1})`: resolve names/addresses to place IDs and coordinates. Use specific station names and city.
- `google_maps_compute_routes({origin: {address: "..."}, destination: {latLng: {latitude: 0, longitude: 0}}, travelMode: "WALK"})`: use real coordinates instead of placeholders. Supported waypoint keys include `address`, `placeId`, `latLng`; modes include `WALK`, `BICYCLE`, `DRIVE`, `TRANSIT`. Observed responses include `routes[].distanceMeters`, `duration` (e.g. `323s`), attribution and optionally geometry. Preserve attribution. Route computation may geocode a waypoint directly, avoiding redundant search calls.

## Nextbike / Welo

- `nextbike_list_networks({query})`: network discovery. Empty name search can occur even for a functioning known network.
- `nextbike_find_nearby_bikes({latitude, longitude, city_id, radius_m: 500, limit: 20})`: coordinates first, then search. Known city IDs: Bonn/Rhein-Sieg Welo = 1170; Cologne KVB-Rad = 14. Default standard bikes only; use e-bike/cargo flags only if desired. Known limits: radius 1–5000 m, limit 1–20.
- `nextbike_find_bike({bike_number, city_id})`: lookup by printed ID.

Observed response: `structuredContent.fetchedAt`, `structuredContent.results[]` (or equivalent parsed content), `kind`, `latitude`, `longitude`, `bikesAvailable`, `bikeNumbers`, `distanceMeters`, `nextbikeUrl`, `mapUrl`. Distances are straight-line. Count bikes, not markers; a station with five bikes is one marker and five bikes. If results hit the limit, describe counts as lower bounds. Inspect actual timestamps and use local timezone in output. The observed interface has no dedicated return-zone lookup; do not assume one exists. If no authoritative return location can be established, retain conditional status and a fallback.

## Skill loading through MCP

A generic skill provider can advertise name and description in its tool metadata and return SKILL.md and optional references via read-only calls. Its actual implementation, client discovery and native installation are separate from this skill package. A portable skill cannot itself install connectors or guarantee automatic triggering in ChatGPT Web.
