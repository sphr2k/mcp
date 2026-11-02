# bring-mcp-catalog – in-repo ESM fork

Original source: https://github.com/SpellsPT/bring-mcp-catalog
Pinned upstream commit: `c0fe61002f8bbb32d8e4becbfa11d80c788eac98` (0.3.0).

Original authors: Florian Wittkamp (original bring-mcp) and SpellsPT (catalog extension).
License: MIT; see [LICENSE](LICENSE). Original docs and changelog are preserved.

**Local adaptation:** The original upstream package compiles CommonJS and its own
MCP SDK copy is incompatible with Cloudflare Agents SDK stateless
`createMcpHandler()` for protocol 2026-07-28. This vendor fork retains the
original TypeScript ESM source code and uses the *single* root
`@modelcontextprotocol/server` dependency. Wrangler bundles the source
directly; no separately installed or compiled CommonJS server is used.
`createBringServer()` and all upstream tool implementations are unchanged.

Upstream changes should be reviewed and cherry-picked deliberately, with
protocol tests for 2025-era and 2026-07-28 before deployment.
Never enable `BRING_MCP_RAW=1` in the public Worker.
