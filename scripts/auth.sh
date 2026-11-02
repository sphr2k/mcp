#!/usr/bin/env bash
set -euo pipefail

# Cloudflare's default cf OAuth login already requests MCP Portal/Access scopes.
# Only create a dedicated profile when explicitly requested.
CF_BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/node_modules/.bin/cf"
if [[ ! -x "$CF_BIN" ]]; then
  echo "Cloudflare CLI not installed. Run bun install." >&2
  exit 1
fi
if [[ -n "${CF_MCP_PROFILE:-}" ]]; then
  exec "$CF_BIN" auth create "$CF_MCP_PROFILE" "$@"
fi
exec "$CF_BIN" auth login "$@"
