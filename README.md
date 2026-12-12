# MCP Gateway

This repository builds and tests the MCP Workers. The build manifest in
`config/build.yaml` describes local sources and synthetic test resources.
It contains no production destinations. Production configuration and the
OpenTofu root are maintained privately.

Use Bun 1.4.3 and the pinned dependencies. Run `bun install --frozen-lockfile`
and `bun run check`. The Worker checks include local Cloudflare dry runs.
The Python Worker uses the pinned submodules in `.gitmodules`.
Do not deploy the local test profiles or use them to populate production.
