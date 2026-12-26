# MCP Gateway

This repository builds, tests and releases the MCP Workers. Every directory
with a `cloudflare.config.ts` is a Worker and has the name of its directory.
`workers/defaults.ts` holds what the Workers have in common. The configuration
describes code only. Bindings, secrets, routes and cron triggers belong to the
deployment, which is maintained privately.

Run `mise install`, then `bun install --frozen-lockfile` in the root and in the
Worker you work on, and `mise run check`. To build a Worker, run `bunx cf build`
in its directory. To run it locally, use `bunx cf dev`. The Python Worker uses the
pinned submodules in `.gitmodules`.

A merge to `main` that changes a Worker or the image releases one version for all
of them with [worker.yml](https://github.com/sphr2k/ci/blob/main/.github/workflows/worker.yml).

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
with a local OpenAPI overlay. The Splitwise Worker uses the official
[Splitwise API description](https://dev.splitwise.com/) with a local overlay and
filter that keep read-only operations. It signs in with the web session cookie in
the Worker secret `SPLITWISE_SESSION_COOKIE`.

The Mediathek Worker searches the film list of the
[MediathekView project](https://mediathekview.de/) through the public API of
[MediathekViewWeb](https://github.com/mediathekview/mediathekviewweb). Its
OpenAPI description is written in this repository.

## Media egress

Everything the Media server fetches goes through the home egress proxy: lookups,
captions, streams and frames. YouTube often blocks Cloudflare addresses, and it
refuses its media URLs to any address other than the one that asked for them. There
is no fallback.

The Workers present a client certificate through the `EGRESS` binding, so a stream
does not wake the container. The container has no internet access of its own. Its
Durable Object intercepts all HTTP and HTTPS requests and hands them to
`ContainerEgress`, which sends them the same way.

## Video frames

`media_get_frames` lets a client look at a public video, also without captions:

1. Call it with a `url` alone for six samples of the whole video. Add `start`,
   `end` and `count` to look closer at a part, or pass exact `timestamps`.
2. Fetch each `imageUrl`. It is a JPEG that needs no login and works until
   `expiresAt`, four hours later.
3. Use `timestampSec` to cite a frame. It is the time at which the frame appears,
   so it can be a little before the requested time. Requests for the same frame
   return it once.
4. If `missingSec` is present, the source did not deliver these times. Request
   them again.

A call returns up to 12 frames of up to 2160 pixels in height (720 by default)
and 1 MiB each. Landscape frames can reach 3840 pixels in width. Resolution
also depends on the available source formats. Reading them stops after 55 seconds.
Live and encrypted streams are not supported.
The container loads only the needed parts of the video. The images are stored in
`MEDIA_LINKS`.

Measured in the local image with 0.4 CPU and 256 MiB, including the lookup of the
URL:

| Video           | Frames     | Time | CPU time | Peak memory | Download | Images |
| --------------- | ---------- | ---- | -------- | ----------- | -------- | ------ |
| YouTube, 10 min | 6 at 480p  | 11 s | 1.5 s    | 58 MiB      | 3 MB     | 0.4 MB |
| YouTube, 10 min | 12 at 720p | 33 s | 3.9 s    | 78 MiB      | 13 MB    | 1.1 MB |
| X, 8 min        | 6 at 360p  | 8 s  | 1.2 s    | 51 MiB      | 1 MB     | 0.2 MB |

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

A Worker with a cron trigger exports a `scheduled` handler. The deployment owns
the trigger, so a new schedule needs no release.
