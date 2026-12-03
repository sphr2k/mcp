import { expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import worker from "./src/index";
import {
  SyncUpdateRequestSchema,
  SyncUpdateResponseSchema,
  UserPodcastListResponseSchema,
  UserPodcastResponseSchema,
  PodcastFolderSchema,
} from "./src/generated/sync_api_pb";

const folderUuid = "d60c6ad4-f31b-404b-8905-6d3ed925ca52";
const memberUuid = "3d046018-20aa-49c0-af8d-3253f64d891f";
const newUuid = "1afa4280-7a28-013e-555a-0afffd5db61b";
const episodeUuid = "5a7e165a-f11e-4dde-81a6-c1946110e5ff";
const homeUuid = "973df93c-e4dc-41fb-879e-0c7b532ebb70";
const env = { POCKETS_CAST_CREDENTIALS: '{"email":"example@example.com","password":"fixture"}' };

async function call(name: string, args: object = {}) {
  const request = new Request("https://worker.example/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const result = await worker.fetch(request, env, { access: {} });
  const text = await result.text();
  return JSON.parse(
    text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6),
  );
}

test("search, subscriptions, mixed home ordering and folder deletion use the generated tools", async () => {
  const fetchBefore = globalThis.fetch;
  const folders = new Map([
    [
      folderUuid,
      create(PodcastFolderSchema, { folderUuid, name: "Fixture", color: 9, sortPosition: 0 }),
    ],
  ]);
  const podcasts = new Map([
    [
      memberUuid,
      create(UserPodcastResponseSchema, {
        uuid: memberUuid,
        folderUuid,
        autoStartFrom: 30,
        episodesSortOrder: 1,
      }),
    ],
  ]);
  const writes: ReturnType<typeof fromBinary<typeof SyncUpdateRequestSchema>>[] = [];

  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/discover/search") {
      expect(JSON.parse(String(init?.body)).term).toBe("Fixture");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return Response.json([
        { uuid: memberUuid, title: "Fixture" },
        { uuid: newUuid, title: "Fixture" },
      ]);
    }
    if (path === "/mobile/show_notes/full/" + newUuid)
      return Response.json({ podcast: { uuid: newUuid } });
    if (path === "/user/login_pocket_casts") return Response.json({ accessToken: "fixture" });
    if (path === "/user/last_sync_at") return Response.json({ lastSyncAt: "2026-12-03T10:00:00Z" });
    if (path === "/user/podcast/list") {
      return new Response(
        toBinary(
          UserPodcastListResponseSchema,
          create(UserPodcastListResponseSchema, {
            podcasts: [...podcasts.values()],
            folders: [...folders.values()],
          }),
        ),
      );
    }
    if (path === "/user/sync/update") {
      const message = fromBinary(SyncUpdateRequestSchema, init?.body as Uint8Array);
      writes.push(message);
      for (const { record } of message.records) {
        if (record.case === "folder") {
          const { $typeName: _type, ...folder } = record.value;
          if (folder.isDeleted) folders.delete(folder.folderUuid);
          else folders.set(folder.folderUuid, create(PodcastFolderSchema, folder));
        }
        if (record.case === "podcast") {
          const { $typeName: _type, ...podcast } = record.value;
          if (podcast.isDeleted) podcasts.delete(podcast.uuid);
          else podcasts.set(podcast.uuid, create(UserPodcastResponseSchema, podcast));
        }
      }
      return new Response(toBinary(SyncUpdateResponseSchema, create(SyncUpdateResponseSchema)));
    }
    throw new Error("Unknown mock route");
  }, fetchBefore);
  try {
    expect(
      (await call("search_podcasts", { term: "Fixture" })).result.structuredContent.podcasts.map(
        ({ uuid }: { uuid: string }) => uuid,
      ),
    ).toEqual([memberUuid, newUuid]);
    expect(
      (await call("subscribe_podcast", { podcastUuid: newUuid })).result.structuredContent
        .subscribed,
    ).toBe(true);
    expect(
      (await call("reorder_home_grid", { requestBody: { order: [memberUuid] } })).result.isError,
    ).toBe(true);
    expect(writes).toHaveLength(1);
    expect(
      (await call("reorder_home_grid", { requestBody: { order: [newUuid, folderUuid] } })).result
        .structuredContent.order,
    ).toEqual([
      { kind: "podcast", uuid: newUuid, sortPosition: 0 },
      { kind: "folder", uuid: folderUuid, sortPosition: 1 },
    ]);
    const result = await call("delete_folder", { folderUuid });
    expect(result.result.structuredContent).toEqual({
      folderUuid,
      deleted: true,
      movedPodcasts: 1,
    });
    expect(writes.at(-1)?.records.map(({ record }) => record.case)).toEqual(["podcast", "folder"]);
    expect(podcasts.get(memberUuid)).toMatchObject({
      folderUuid: homeUuid,
      autoStartFrom: 30,
      episodesSortOrder: 1,
    });
    expect(folders.has(folderUuid)).toBe(false);
    expect(
      (await call("delete_folder", { folderUuid })).result.structuredContent.movedPodcasts,
    ).toBe(0);
    expect(writes).toHaveLength(3);
    expect(
      (await call("unsubscribe_podcast", { podcastUuid: newUuid })).result.structuredContent
        .subscribed,
    ).toBe(false);
    expect(podcasts.has(memberUuid)).toBe(true);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("Up Next and episode flags use the expected account contracts and read back mutations", async () => {
  const fetchBefore = globalThis.fetch;
  let queue: { uuid: string; title: string; podcast: string }[] = [];
  let status = 1;
  let archived = false;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    switch (new URL(String(input)).pathname) {
      case "/user/login_pocket_casts":
        return Response.json({ accessToken: "fixture" });
      case "/user/episode":
        return Response.json({
          uuid: episodeUuid,
          podcastUuid: memberUuid,
          title: "Fixture",
          url: "https://cdn.example/episode.mp3",
          published: "2026-01-01T10:00:00Z",
          playingStatus: status,
          isArchived: archived,
        });
      case "/user/last_sync_at":
        return Response.json({ lastSyncAt: "2026-12-03T10:00:00Z" });
      case "/up_next/list":
        return Response.json({ episodes: queue });
      case "/up_next/play_last": {
        const { episode, version } = JSON.parse(String(init?.body));
        expect(version).toBe(2);
        expect(episode.podcast).toBe(memberUuid);
        queue = [{ uuid: episode.uuid, title: episode.title, podcast: episode.podcast }];
        return Response.json({});
      }
      case "/up_next/remove":
        expect(JSON.parse(String(init?.body)).uuids).toEqual([episodeUuid]);
        queue = [];
        return Response.json({});
      case "/user/sync/update": {
        const [{ record }] = fromBinary(SyncUpdateRequestSchema, init?.body as Uint8Array).records;
        if (record.case !== "episode") throw Error("Unexpected record");
        expect(record.value).toMatchObject({ uuid: episodeUuid, podcastUuid: memberUuid });
        if (record.value.playingStatus !== undefined) status = record.value.playingStatus;
        if (record.value.isDeleted !== undefined) archived = record.value.isDeleted;
        return new Response(toBinary(SyncUpdateResponseSchema, create(SyncUpdateResponseSchema)));
      }
      default:
        throw Error("Unexpected route");
    }
  }, fetchBefore);
  try {
    expect((await call("get_up_next")).result.structuredContent.episodes).toEqual([]);
    expect(
      (await call("add_to_up_next", { episodeUuid, requestBody: { position: "last" } })).result
        .structuredContent.episodes,
    ).toHaveLength(1);
    expect(
      (
        await call("update_episode_status", {
          episodeUuid,
          requestBody: { played: true, archived: true },
        })
      ).result.structuredContent,
    ).toMatchObject({ played: true, archived: true });
    expect(
      (await call("update_episode_status", { episodeUuid, requestBody: { archived: false } }))
        .result.structuredContent,
    ).toMatchObject({ played: true, archived: false });
    expect(
      (await call("remove_from_up_next", { episodeUuid })).result.structuredContent.episodes,
    ).toEqual([]);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
