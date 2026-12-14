---
name: multimodal-routing
description: Plan reliable door-to-door journeys combining walking, shared or private bicycles, rail and local public transit. Use for appointments with arrival deadlines, departure-time recommendations, station selection, train comparisons, first/last-mile optimization, live bike availability and bike maps, including terse requests such as "Praxis am Ring um 16 Uhr", "wann muss ich los?", "ist der RE5 zu knapp?" or "Räder am Südbahnhof". Use the relevant subset of the workflow for follow-ups; do not activate for unrelated railway facts or generic geographic questions.
compatibility: Works with MCP-capable assistants. Prefer ImTakt, Google Maps and Nextbike/Welo when available; discover actual tool schemas at runtime. Maps and contextual memory are optional.
---

# Multimodal routing

Find a practical, reliable journey, not merely the fastest scheduled train. Optimize door-to-door departure time subject to the user's arrival deadline, acceptable risk, effort, cost and transport preferences. Treat an appointment as a hard deadline; do not silently substitute station arrival for destination arrival.

## 1. Resolve intent and context

- Reuse the known origin, destination, date, ticket, mobility preferences and earlier route constraints. Resolve relative times in the journey's local timezone. If the user only changes one constraint, retain the others and refresh affected data.
- Resolve ambiguous places to actual addresses or place IDs. Distinguish railway stations from similarly named buildings (e.g. Bonn UN Campus station vs. UN offices). Do not invent a home address or assume precise current location.
- For appointments, use a default five-minute check-in margin and aim for a 90% on-time planning target where defensible. These are adjustable planning defaults, not measured guarantees. Honor explicit risk preferences. For ordinary journeys without a hard deadline, emphasize expected travel time and convenience.
- If a single essential fact is genuinely missing, ask for it; otherwise proceed with clearly stated assumptions. Use the user's language.

## 2. Discover tools and assign responsibilities

Inspect available tools and schemas rather than assuming a namespace or parameter spelling. Parallelize independent read-only calls if supported.

| Domain             | Preferred tools                                                                    | Responsibility                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| German railway     | `imtakt_find`, `imtakt_plan`, `imtakt_show`, `imtakt_status`, `imtakt_follow`      | Stations, schedules, live times, cancellations, platforms, transfer and historical arrival distributions |
| Local departures   | `oepnv-live_departures`, `oepnv-live_find`, `oepnv-live_trip`, `oepnv-live_status` | Independent local transit departures and skipped-stop/cancellation checks                                |
| Geographic routing | `google_maps_search_places`, `google_maps_compute_routes`                          | Geocoding, actual walking/cycling/driving routes and travel durations; local transit when necessary      |
| Bikesharing        | `welo_list_networks`, `welo_find_nearby_bikes`, `welo_find_bike`                   | Live bikes, station inventory, coordinates, bike IDs and deep links                                      |

Tools may be prefixed by the MCP gateway. Read returned timestamps, field semantics and units. See [references/tools.md](references/tools.md) for known interfaces and caveats if needed. Prefer specialist tools to generic searches; use verified alternatives if unavailable and explain degradation. An enabled MCP server does not establish that its tools are callable. Empty or failed discovery does not prove that no bikes or trains exist.

For local transit departures, prefer the ÖPNV.live board when available, particularly Bonn/Rhein-Sieg. Resolve the station with ImTakt first and pass its returned original name, coordinates (map ImTakt `lng` to `lon`) and modes to the ÖPNV.live tool. Do not retry an ambiguous mapping by guessing. A mode_mismatch warning means the station identity matched despite different transport taxonomies; check that the required service exists. For enrichment, compare line, direction/destination and planned departure time and only attach an ÖPNV.live cancellation or delay to a uniquely corresponding ImTakt departure. Keep source attribution and original ImTakt data distinct; no matching departure or a null delay does not prove a cancellation or punctuality. A null delay is unconfirmed; an explicitly cancelled departure is not a viable boarding option. ImTakt remains primary for routing and historical reliability. Check relevant local legs without live confirmation against ÖPNV.live; surface conflicting or missing evidence rather than declaring them confirmed.

## 3. Generate viable candidate journeys

1. Identify plausible access and egress stations, including alternative rail stations on the same corridor. Compare the time to board the same train from different stations; account for route direction and station access. Do not compare distances to the wrong station entrance.
2. Query rail arrival windows based on the appointment deadline minus last-mile time and a check-in margin. Include earlier trains, later plausible trains, direct and reasonable transfer options. Expand the window or paginate if necessary. Respect the user's ticket and mode constraints. For departure-oriented queries, search forward from the feasible boarding time.
3. Query bike availability near relevant origins and arrival stations, ideally within 300–500 m initially. Expand only if helpful. Retrieve enough results to characterize alternatives rather than treating a truncated list as a total. A station may contain multiple bikes; deduplicate by bike ID when possible.
4. Construct competing access and egress chains: walk, walk-to-shared-bike then ride, private bike if available, local public transit if appropriate. Use routing durations for actual legs, not straight-line distance or a generic cycling speed. Walking can be faster than bike rental over short distances.
5. For shared bikes, shortlist several pickup locations using distance, direction toward the destination, inventory redundancy and likely route cost. Route origin → exact pickup on foot, then pickup → feasible return point by bike, then return point → platform/destination on foot. Compare the summed times, not just the closest bike. If return locations cannot be verified, label the bike chain conditional and retain a feasible alternative.
6. Avoid unnecessary tool calls: prune clearly dominated candidates using lower bounds, then calculate actual routes for competitive candidates. Do not claim global optimality over unexamined alternatives.

## 4. Evaluate timings and reliability

Maintain a timeline for each candidate: departure from origin → pickup walk → unlock → ride → return → station access → boarding → train/transfer → exit → pickup/egress → arrival at destination → check-in deadline.

Use measured routing durations when available and distinguish them from assumptions. Add explicit overhead for bike unlock/return, station access, platform changes and building entry. If unknown, reasonable starting estimates are 1–2 min each for unlock/return and 3–5 min for station access/exit; adjust for layout, known conditions or user preference. Avoid double-counting overhead already included in the routing result. Round recommended departure earlier to a usable minute.

Compute backwards:

- `latest_boarding_access_start = planned_departure - access_chain_duration - boarding_margin`
- `latest_station_arrival = appointment - check_in_margin - egress_chain_duration`
- `destination_arrival_quantile(q) = station_arrival_quantile(q) + egress_chain_duration` (conditional on fixed egress duration)
- `slack(q) = appointment - check_in_margin - destination_arrival_quantile(q)`

Use the actual train's historical destination-arrival distribution, not just the route's average delay. Prefer a deadline-specific probability if the provider's deadline and outcome match the question. Otherwise use reported P50/P90 and empirical threshold probabilities as bounds or contextual indicators. Do not reinterpret a probability for arrival within five minutes as the probability of making an appointment. Do not extrapolate exact tail probabilities from P50/P90 alone.

Historical percentiles are model estimates, not live guarantees. Check sample size, observation scope, freshness, cancellation handling and live disruptions. A P90 for train arrival plus a fixed egress time is not a calibrated end-to-end P90 if bike availability, walk durations, boarding or other legs vary. Do not add independent percentiles or multiply probabilities without justified joint assumptions. For multi-leg rail journeys use the provider's joint arrival/transfer model if available; otherwise discuss bottlenecks and uncertainty qualitatively.

Treat live delays and cancellations as current constraints. Do not add a live delay to a historical arrival forecast blindly: inspect whether it is already incorporated. If not, show a separate live scenario and historical scenario, or clearly label a conservative approximation. Do not rely on an anticipated delay to catch a train unless a verified live departure supports that decision and the user accepts the risk.

Bike inventory is a snapshot, not a reservation or forecast. Several available bikes or stations improve redundancy but do not establish a numeric future availability probability. Evaluate walking or transit fallback explicitly. Distinguish a robust itinerary that works without a bike from one that depends on a bike being available. Check return rules where possible; pickup inventory is not evidence that arbitrary return is legal.

## 5. Select and communicate

For fixed deadlines, prefer the latest practical departure among candidates that meet the planning target and have an adequate fallback. Compare expected destination arrival, downside risk, slack, transfers, walking effort, cost and convenience. If a later option is attractive but depends on a bike or unusually punctual train, present it as a riskier alternative rather than dismissing it categorically. If no candidate meets the target, say so and present the best feasible option or earlier departure.

Lead with a concrete recommended departure and train, then provide:

- Chronological door-to-door itinerary, with stations, train numbers/lines, times, platforms if verified, rental points and destination arrival.
- Compact comparison of meaningful alternatives, showing scheduled and historical arrival quantiles (with sample size if available), relevant buffers and conditional fallback timing.
- Live bike counts, distances explicitly labeled as straight-line unless routed, timestamp and actionable deep links. For station counts, report bikes rather than result rows. If the user asks only for bikes, skip unrelated train planning.
- A map for spatial questions and requested routes, using the client's supported map component. Plot actual returned coordinates, a clear reference point and all relevant bikes or station clusters. Keep separate mode segments distinct; do not imply a continuous bike/drive route across a rail leg. If mixed-mode routing is unsupported, use a pin map and provide mode-specific directions links. Never emit invented map syntax. If the map cannot render, provide individual real map links or a verified map artifact if supported.
- Short fallback instructions and material limitations: unverified return point, unavailable provider, uncertain inventory, missing live data or incomplete historical model. Cite/attribute actual tools and timestamps, including provider links when supplied.

Use compact language. Do not repeat the entire itinerary when the user asks a narrow follow-up. For "is train X too tight?", compare the exact train with the previously recommended train against the actual destination deadline. For "map of bikes", refresh inventory if appropriate and return the map with counts and timestamp. Never reserve a bike or purchase a ticket merely because the user requests planning.

## 6. Recheck before departure

When asked to refresh, reuse the itinerary, check live train status/cancellations/platforms, refresh pickup inventory, and recompute only affected legs and margins. Do not claim to monitor in the background unless a supported scheduled task was actually created. Recommend a specific recheck time when useful, but do not imply it is scheduled.
