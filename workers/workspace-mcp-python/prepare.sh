#!/bin/sh
set -eu
cd "$(dirname "$0")"
ref=cfe5b4cc1fe131eda2fb265b86a6c6d6169ca776
if [ ! -d .upstream/.git ]; then
  git init -q .upstream
  git -C .upstream remote add origin https://github.com/taylorwilsdon/google_workspace_mcp.git
fi
git -C .upstream fetch --depth=1 origin "$ref"
git -C .upstream checkout --detach "$ref"
test "$(git -C .upstream rev-parse HEAD)" = "$ref"
for dir in auth core gmail; do
  rm -rf "src/$dir"
  cp -R ".upstream/$dir" "src/$dir"
done
uvx --from workers-py pywrangler --version
uvx --from workers-py pywrangler sync
# googleapiclient ships ~110 MiB of discovery documents for every Google API;
# keep only the ones the enabled tools use (Workers limit: 64 MiB uncompressed).
docs=python_modules/googleapiclient/discovery_cache/documents
find "$docs" -name '*.json' ! -name 'gmail.v1.json' -delete
npm install --no-audit --no-fund --save-exact wrangler@4.173.1
