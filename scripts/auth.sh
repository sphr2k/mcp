#!/usr/bin/env bash
set -euo pipefail

# Dedicated Cloudflare OAuth profile for MCP Portal administration.
# Keep the default Wrangler profile (used for Worker deploys) unchanged.
PROFILE="${WRANGLER_MCP_PROFILE:-mcp-portal}"
exec wrangler auth create "$PROFILE" \
  --scopes user:read account:read access-app.read access-app.write access-acct.read
