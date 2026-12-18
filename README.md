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

## Gmail Desired Rules

`gmail-filters` includes the generated Desired Rules tools for the configured
Google account. Their TypeScript adapter reuses the connector's Google OAuth
grant to preview a rule change, apply the reviewed Gmail filter plan and
verify the two destinations separately. The Worker signs previews so that a
retry can apply remaining approved changes without requiring Worker storage.
Use `replace_all` with the full YAML to adopt a revision already applied to
Gmail. The Worker compares the candidate with the live filters, keeps matching
filters and preserves the exact YAML bytes on publication.

The existing Apps Script project runs drift detection and TTL. Its
`Code.gs` keeps the same runtime and receives the compiled rules. The
`RulesYaml.html` project file contains the exact UTF-8 YAML encoded as Base64
with its SHA-256. It replaces the prior Git archive and bundle. Publication
preserves the rest of the project and verifies both the compiled artifact and
the YAML by reading them back. Rule publication preserves the selected TTL
mode. A TTL mode change has its own confirmed preview.

To prepare the one-time migration, obtain an authorized export of the Apps
Script project's current content and run
`bun workers/gmail-filters/migrate-desired-rules.ts PROJECT_JSON RULES_YAML OUTPUT_JSON`.
The command writes a local `projects.updateContent` payload only. It checks
the recovered YAML against the existing compiled rule checksum. The approved
deployment sets `GMAIL_RULES_OWNER`, `GMAIL_RULES_SCRIPT_ID` and the Worker
secret `GMAIL_RULES_PREVIEW_KEY`. Reconnect the configured Gmail account to
grant the label scope used for filter planning. The existing Apps Script
trigger continues to use its own Google authorization.

Set `GMAIL_RULES_MAIL_TOOLS` to `true` for triage and backfill and reconnect the
Gmail account to consent to `gmail.modify`. Backfill applies only reviewed
user labels and TTL labels. It archives eligible Inbox mail only when
requested and preserves starred and protected messages.

TTL execution statuses use the existing Apps Script grant. For aggregate TTL
metrics, set `GMAIL_RULES_LOG_PROJECT` to the Cloud project linked to the Apps
Script and authorize the connector's `logging.read` scope with access to
that project's logs. The instrumentation adds only aggregate counts. It
reports ambiguous rule attribution under `_unattributed`.

## Scheduled Workers

A Worker declares cron triggers with `worker.crons` (up to five, five-field UTC
expressions) and exports a `scheduled` handler. This repository only validates the
field. The deployed trigger comes from the same entry in the Infra repository's
`portal.yaml`, where OpenTofu applies it as one `cloudflare_workers_cron_trigger`
per Worker. A trigger change never changes the Worker release fingerprint.
