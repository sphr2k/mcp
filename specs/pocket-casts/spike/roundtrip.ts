import assert from "node:assert/strict";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  SyncUpdateRequestSchema,
  SyncUpdateResponseSchema,
  UserPodcastListResponseSchema,
} from "./sync_api_pb.js";

const podcastUuid = "d60c6ad4-f31b-404b-8905-6d3ed925ca52";
const folderUuid = "3d046018-20aa-49c0-af8d-3253f64d891f";
const lastModified = 1796300000000n;

const library = create(UserPodcastListResponseSchema, {
  podcasts: [
    {
      uuid: podcastUuid,
      folderUuid: "973df93c-e4dc-41fb-879e-0c7b532ebb70",
      sortPosition: 4,
      autoStartFrom: 30,
      autoSkipLast: 15,
      episodesSortOrder: 1,
      dateAdded: { seconds: 1796200000n },
    },
  ],
});
const [podcast] = fromBinary(
  UserPodcastListResponseSchema,
  toBinary(UserPodcastListResponseSchema, library),
).podcasts;
assert.ok(podcast);

const request = create(SyncUpdateRequestSchema, {
  deviceId: "pocket-casts-offline-spike",
  deviceUtcTimeMs: lastModified + 1000n,
  lastModified,
  records: [
    { record: { case: "folder", value: { folderUuid, name: "Spike" } } },
    {
      record: {
        case: "podcast",
        value: {
          uuid: podcast.uuid,
          folderUuid,
          subscribed: true,
          isDeleted: false,
          sortPosition: podcast.sortPosition,
          autoStartFrom: podcast.autoStartFrom,
          autoSkipLast: podcast.autoSkipLast,
          episodesSortOrder: podcast.episodesSortOrder,
          dateAdded: podcast.dateAdded,
        },
      },
    },
  ],
});

const bytes = toBinary(SyncUpdateRequestSchema, request);
const decoded = fromBinary(SyncUpdateRequestSchema, bytes);
assert.deepEqual(decoded, request);
assert.equal(decoded.lastModified, lastModified);

const response = create(SyncUpdateResponseSchema, {
  lastModified: lastModified + 1000n,
  records: decoded.records,
});
assert.deepEqual(
  fromBinary(SyncUpdateResponseSchema, toBinary(SyncUpdateResponseSchema, response)),
  response,
);
await Bun.write(new URL("./request.bin", import.meta.url), bytes);
console.log("Library, folder creation, podcast move and sync response passed offline round-trip.");
