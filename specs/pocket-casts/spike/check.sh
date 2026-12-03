#!/usr/bin/env bash
set -euo pipefail

schema_revision=96e4f160df6b35129888e15aa0803c3384cfe318
schema_sha256=1eed40d065f89ced4e3a1d5d698904693b398bb2d13ed0b2e7c99bc52818e5e7
scratch=$(mktemp -d "$PWD/node_modules/pocket-casts-sync.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

curl --fail --silent --show-error --location \
  "https://raw.githubusercontent.com/Automattic/pocket-casts-android/$schema_revision/modules/services/protobuf/src/main/proto/sync_api.proto" \
  --output "$scratch/sync_api.proto"
printf '%s  %s\n' "$schema_sha256" "$scratch/sync_api.proto" | shasum -a 256 -c -

protoc --plugin="protoc-gen-es=$PWD/node_modules/.bin/protoc-gen-es" \
  --proto_path="$scratch" --es_out="$scratch" --es_opt=target=ts "$scratch/sync_api.proto"
cp roundtrip.ts "$scratch/"
bun "$scratch/roundtrip.ts"

# Also decode independently with protoc to verify the generated wire payload.
protoc --proto_path="$scratch" --decode=com.pocketcasts.service.api.SyncUpdateRequest \
  "$scratch/sync_api.proto" < "$scratch/request.bin"
