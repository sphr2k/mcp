# ImTakt MCP enrichment proxy

This managed Worker is a drop-in replacement for the existing external ImTakt MCP upstream. It forwards the official Streamable HTTP MCP protocol, including tool discovery, unchanged tool names and input schemas, session headers, and find/doctor. The proxy automatically enriches the structured and text JSON of status, plan, show, and follow. Clients do not need a second tool call or a particular skill. The two upstreams are the official ImTakt API and the public [Netnou JSON API](https://github.com/xiidoz/netnou/blob/main/docs/api.md). Configure trusted `IMTAKT_UPSTREAM` and `OEPNV_UPSTREAM` to replace the defaults. No upstream availability guarantee is assumed.

## Operational evidence

- For departure status, use the resolved station, exact scheduled time, line, compatible mode and direction. For arrivals, check the exact calling point of a matched trip.
- For routing, verify each ride using a uniquely matched boarding departure plus the trip's boarding and alighting stations, their scheduled times and order. The compact plan is joined to a full plan by option ID (with show fallback); compact show legs are aligned by run and endpoint IDs. A skipped boarding or alighting stop or an explicit trip cancellation makes that leg and the journey unusable. Other skipped stops do not by themselves invalidate the journey.
- For follow, identify the run using an upcoming departure and verify ordered calling points. All-skipped trips count as cancelled; partial skips are attached to the corresponding stops.
- Evidence requires fresh upstream feed and snapshot timestamps (120-second maximum age). Nullable delay stays unknown; no missing departure, failed request or unmatched trip is interpreted as cancellation. The current implementation is limited by the live departure-board horizon. Enrichment uses a bounded request-local I/O budget and small batches. Unchecked options remain unknown.
- The original ImTakt response contract, option IDs, booking data, risk scores and predictions are retained. The effective cancellation flag is monotonic (never clears an existing cancellation). Additional `operationalStatus`, `enrichment`, `effectiveDelayMinutes` and journey `usable` fields distinguish the supplementary source. `usable: false` excludes a journey; `null` does not assert usability. Original provider delay, realtime and cancellation fields are retained in provenance when an effective leg flag changes. Historical transfer probabilities are not recomputed.

## Station resolution

The resolver restricts candidates to 500 metres and compatible modes, prefers a unique case-insensitive exact match, then a unique exact name within 100 metres despite differing modes (with a machine-readable mode_mismatch warning), then a unique normalized name (including town and common abbreviations), and finally Fuzzball WRatio >=90 with a >=5-point lead. Ties and weak matches fail closed. Fuzzball implements the WRatio family, but is not byte-for-byte identical to Python RapidFuzz.

The station index is cached in compact columns for up to ten minutes per isolate and revalidated using its ETag. Mappings are recomputed, not persisted as permanent cross-provider IDs. Departure lookup uses the exact indexed coordinate and verifies the returned name and location. A changed/mismatched board invalidates the index. Trip IDs are scoped to the current feed and service day. The 1,000-stop holdout coverage benchmark and remaining independently labelled precision validation are tracked in issue #14.

Data attribution: [GTFS.de](https://gtfs.de/) and [DELFI](https://www.delfi.de/) via [öpnv.live](https://öpnv.live/). Keep upstream attribution and applicable feed licenses when displaying or redistributing data.

## Validation and rollout

Run `bun install --frozen-lockfile && bun test` from this directory. The repository build/release component is named `imtakt`, retaining the existing Portal server ID. Production must switch the existing external ImTakt server to this managed Worker using the private infra configuration, not register a second competing server. Production membership, access settings and deployment remain separate from this source change. Validate live memory, freshness, cancellation evidence, the full tool inventory and rollback to the original external endpoint before accepting the migration.
