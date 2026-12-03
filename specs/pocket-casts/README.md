# Pocket Casts upstream contracts

These OpenAPI 3.1 files describe observed and source-derived portions of the
private Pocket Casts API. They are inputs for designing the API integration.

| Spec                            | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Account](account.openapi.yaml) | [Community web client](https://github.com/alansmodic/pocketcasts-mcp/blob/270786a881ae6d7e916a180bb6c22d5517a503b2/pocketcasts.ts) for JSON login, refresh and subscription listing. [iOS library reader](https://github.com/Automattic/pocket-casts-ios/blob/70766e06dd4413bce45a648e8ae479ccc4ec233d/Modules/Sources/PocketCastsServer/Private/API%20Tasks/RetrievePodcastsTask.swift) for binary list requests and folder mappings. |
| [Catalog](catalog.openapi.yaml) | [cast2md](https://github.com/meltforce/cast2md/blob/84b0ee74cdbe8736c31afac3054a6eed4195893e/src/cast2md/clients/pocketcasts.py) for search and transcript lookup. [iOS episode model](https://github.com/Automattic/pocket-casts-ios/blob/70766e06dd4413bce45a648e8ae479ccc4ec233d/Modules/Sources/PocketCastsDataModel/Public/Model/Episode.swift) for transcript link fields.                                                       |

The iOS [incremental sync implementation](https://github.com/Automattic/pocket-casts-ios/blob/70766e06dd4413bce45a648e8ae479ccc4ec233d/Modules/Sources/PocketCastsServer/Public/Sync/SyncTask.swift)
and the Android schema linked from the account spec establish the binary sync
contract. The schema defines the request cursor, device ID, folder records,
and podcast records. Verify authenticated list and folder round-trips before
building a user-facing write tool.

Public search, episode metadata and transcript download were checked on
2026-12-03. Podcast `1afa4280-7a28-013e-555a-0afffd5db61b` contains the episode
_The Weight Loss Drug After Mounjaro: Retatrutide (with Dr Fatima Cody
Stanford)_, UUID `5a7e165a-f11e-4dde-81a6-c1946110e5ff`. Its publisher transcript
returned WebVTT with timed cues. The metadata supplied no generated transcript
for that episode. Transcript URLs come from episode metadata and may use
publisher-controlled hosts. Fetch them without account credentials.

## Offline Protobuf spike

From this directory, run the following to generate TypeScript from the pinned
Android schema, verify its checksum, and test the library and write payloads.

```sh
cd spike
bun install --frozen-lockfile
mise exec aqua:protocolbuffers/protobuf/protoc@33.4 -- bun run check
```

The check uses synthetic subscriptions and folders. The generated codec
round-trips the create-folder and move-podcast records, and `protoc` independently
decodes the request bytes. The only network request in the check fetches the
public schema.
