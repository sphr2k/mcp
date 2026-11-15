# ADR 0002: SDK control plane and CLI Worker builds

Status: accepted (2026-11-15).

## Decision

The MCP Gateway remains a stateless, declarative reconciler. The official
Cloudflare TypeScript SDK owns control-plane API requests. The local `cf` CLI
owns Worker compilation and upload, invoked with Execa and argv arrays. Validate
Cloudflare Build Output with `@cloudflare/build-output-utils`, not by parsing
terminal messages. A Cloudflare Worker version's embedded fingerprint remains
authoritative for applied code, with MCP capability status checked independently.

Local authentication continues through `cf auth login`. The SDK reads the
short-lived OAuth token from the existing CLI profile after `cf auth whoami`
refreshes it. This uses an undocumented local cache layout; keep it isolated,
tested and fail closed on missing/expired/unexpected formats. CI may use API
credentials when interactive login is unavailable. Never log credentials.

## Alternatives considered

- **`cf` subprocess for all operations:** avoids token-cache integration, but
  incurs subprocess and CLI-output coupling for each API operation, and loses
  end-to-end parameter/response types.
- **Direct REST/fetch:** adds manual retry, pagination, schema and error handling
  already supplied by the generated SDK.
- **Pulumi:** introduces remote/local IaC state and resource-lifecycle semantics
  for a small existing MCP topology, without removing the need for Worker builds
  or custom capability verification.
- **Importing internal `cf` implementation:** the package does not expose a
  documented stable JavaScript build/deploy entrypoint.

## Consequences

- Reconciliation, Portal membership, Access Service Auth and recovery remain
  unchanged in meaning; only the I/O boundary becomes asynchronous.
- Cloudflare Builds can also deploy the Offers Worker. Its standalone config
  computes the same version fingerprint to avoid artificial drift.
- The private CLI OAuth-token cache compatibility needs review if `cf` changes
  its profile storage layout; this is preferable to requiring a manually managed
  local API token against the explicit user workflow.
