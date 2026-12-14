# ÖPNV.live MCP

Read-only native MCP integration for the public [Netnou JSON API](https://github.com/xiidoz/netnou/blob/main/docs/api.md). It does not import GTFS or reproduce the upstream departure calculations. The default upstream is https://öpnv.live; configure `OEPNV_UPSTREAM` for another trusted Netnou instance. No upstream availability guarantee is assumed.

Pass the resolved source station name, latitude, longitude (ImTakt's `lng` becomes `lon`) and modes, not a free-form user search term. The resolver restricts candidates to 500 metres and compatible modes, prefers a unique case-insensitive exact match, then a unique normalized name (including town and common abbreviations), and finally Fuzzball WRatio >=90 with a >=5-point lead. Ties and weak matches fail closed. Fuzzball implements the WRatio family, but is not byte-for-byte identical to Python RapidFuzz; the implementation reproduced the exploratory 126-pair benchmark. This is not a nationwide accuracy guarantee.

The complete search index is cached in compact columns for up to ten minutes per isolate and revalidated using its ETag. Mappings are recomputed against the cached index, not persisted as permanent cross-provider IDs. Departure lookup uses the exact indexed coordinate and verifies the returned name and location; a changed/mismatched board invalidates the index. The endpoint returns the upstream board including nullable delay (seconds), planned Unix timestamps (seconds), and explicit cancellation/skipped-stop flags. A null delay is not proof of on-time operation. Trip IDs are scoped to the current feed and service day. Query status for feed freshness.

Data attribution: [GTFS.de](https://gtfs.de/) and [DELFI](https://www.delfi.de/) via [öpnv.live](https://öpnv.live/). Keep the upstream data attribution and applicable feed licenses when displaying or redistributing data.

Run `bun install --frozen-lockfile && bun test` from this directory. The exploratory benchmark excluded unresolved/ambiguous source queries; a larger independently labelled validation remains tracked in issue #14.
