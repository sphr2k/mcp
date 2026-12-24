# MCP Gateway agent rules

This repository (`sphr2k/mcp`) builds and tests the MCP Workers using
`config/build.yaml` synthetic test fixtures. `sphr2k/cloud` owns production
Cloudflare MCP Portal, Access, secrets, and OpenTofu/Worker deployments via
`sphr2k/ci`. Track Gateway work in GitHub Issues.

For implementation, use the connected repository's code and
[README](README.md) as authoritative. Prefer T3-derived Codex `full-stop`
for a tested, CI-green, **unmerged** PR; `full-send` requires explicit
merge authorization. No mandatory independent-model review.

Review architecture decisions before and after substantial changes.
Document only material boundaries and rationale, not facts already defined
in `config/build.yaml`, schemas or code. GitHub Issues own acceptance.

Do not apply Cloudflare Portal/Worker changes, rotate credentials, modify
remote membership or access secrets without explicit authorization.
Use `bun run check` and focused tests for local validation.

Use the `cf` CLI (1.0.0 or later) for local Worker development, builds, and
dry-runs only (`cf dev`, `cf build`, `cf deploy --dry-run`); do not use
`wrangler`. Retain the README's no-secret-logging and pinned-source guarantees.

## OpenAPI-backed MCPs

Start from an existing OpenAPI specification or write one for the API operations
the MCP should expose. Choose the MCP layer based on the tool surface.

- Use the pinned [openapi-mcp-generator](https://github.com/harsha-iiiv/openapi-mcp-generator)
  through `gateway add` for a curated set of named tools. Regenerate from the
  spec when the tool contract changes.
- Use Cloudflare's [`openApiMcpServer()`](https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/)
  from `@cloudflare/codemode/mcp` for large API surfaces where on-demand
  discovery helps. Its `search` and `execute` tools use a host request callback
  that owns API credentials and authorizes operations. This is separate from
  the Portal's `code_mode` setting.

Keep service-specific login, token handling, and workflows in the API
integration layer. Use the chosen OpenAPI tooling for the MCP layer.
