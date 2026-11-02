#!/usr/bin/env bash
set -euo pipefail

# The Wrangler OAuth client cannot request Cloudflare Access application scopes.
# Use the Cloudflare CLI (cf) with its separate, scoped OAuth profile instead.
PROFILE="${CF_MCP_PROFILE:-mcp-portal}"
if ! command -v cf >/dev/null 2>&1; then
  echo "cf CLI missing. Run npm ci from sphr2k/mcp-gateway." >&2
  exit 1
fi
exec cf auth create "$PROFILE" \
  --scopes user:read account:read access-app.read access-app.write access-acct.read
