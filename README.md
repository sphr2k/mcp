# MCP Gateway

This repository builds and tests the MCP Workers. The build manifest in
`config/build.yaml` describes local sources and synthetic test resources.
It contains no production destinations. Production configuration and the
OpenTofu root are maintained privately.

Use Bun 1.4.3 and the pinned dependencies. Run `bun install --frozen-lockfile`
and `bun run check`. The Worker checks include local Cloudflare dry runs.
The Python Worker uses the pinned submodules in `.gitmodules`.
Do not deploy the local test profiles or use them to populate production.

## Third-party sources

The Bring Worker includes an adapted copy of
[bring-mcp-catalog](https://github.com/SpellsPT/bring-mcp-catalog/tree/c0fe61002f8bbb32d8e4becbfa11d80c788eac98).
Its [MIT license and copyright notices](workers/bring/vendor/bring-mcp-catalog/LICENSE)
are included with the source. The Offers Python integrations reference the
five upstream projects listed in [.gitmodules](.gitmodules).

The Gmail Filters tooling adapts Google's [Gmail API discovery document](https://gmail.googleapis.com/$discovery/rest?version=v1)
into an OpenAPI description and generated tools using local overlays.
The [API description](workers/gmail-filters/openapi.yaml) credits Google
under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
The DHL Worker uses the [DHL Shipment Tracking API](https://developer.dhl.com/api-reference/shipment-tracking)
with a local OpenAPI overlay.
