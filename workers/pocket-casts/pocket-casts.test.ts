import { expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import worker from "./src/index";
import {
  SyncUpdateRequestSchema,
  SyncUpdateResponseSchema,
  UserPodcastListResponseSchema,
} from "./src/generated/sync_api_pb";

const podcastUuid = "d60c6ad4-f31b-404b-8905-6d3ed925ca52";
const folderUuid = "3d046018-20aa-49c0-af8d-3253f64d891f";

test("generated Pocket Casts tools guard access and move a podcast through Protobuf sync", async () => {
  const env = { POCKETS_CAST_CREDENTIALS: '{"email":"example@example.com","password":"dummy"}' };
  const makeRequest = (method: string, params: object) =>
    new Request("https://worker.example/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const call = () =>
    makeRequest("tools/call", {
      name: "move_podcast",
      arguments: { podcastUuid, requestBody: { folderUuid } },
    });
  const originalFetch = globalThis.fetch;
  let moved = false;
  let outbound = 0;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    outbound++;
    expect(init?.redirect).toBe("manual");
    const path = new URL(String(input)).pathname;
    switch (path) {
      case "/user/login_pocket_casts":
        return Response.json({ accessToken: "fixture-token" });
      case "/user/last_sync_at":
        return Response.json({ lastSyncAt: "2026-12-03T10:00:00Z" });
      case "/user/podcast/list":
        return new Response(
          toBinary(
            UserPodcastListResponseSchema,
            create(UserPodcastListResponseSchema, {
              podcasts: [
                {
                  uuid: podcastUuid,
                  folderUuid: moved ? folderUuid : undefined,
                  autoStartFrom: 30,
                },
              ],
              folders: [{ folderUuid, name: "Example" }],
            }),
          ),
        );
      case "/user/sync/update": {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
        const message = fromBinary(SyncUpdateRequestSchema, init?.body as Uint8Array);
        expect(message.lastModified).toBe(BigInt(Date.parse("2026-12-03T10:00:00Z")));
        expect(message.records).toHaveLength(1);
        expect(message.records[0].record).toMatchObject({
          case: "podcast",
          value: { uuid: podcastUuid, folderUuid, subscribed: true, autoStartFrom: 30 },
        });
        moved = true;
        return new Response(toBinary(SyncUpdateResponseSchema, create(SyncUpdateResponseSchema)));
      }
      default:
        throw new Error("Unexpected upstream route");
    }
  }, originalFetch);
  try {
    expect((await worker.fetch(call(), env, {})).status).toBe(401);
    expect(outbound).toBe(0);
    const list = await worker.fetch(makeRequest("tools/list", {}), env, { access: {} });
    expect(await list.text()).toContain("create_folder");
    const result = await worker.fetch(call(), env, { access: {} });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    const body = await result.text();
    expect(body).toContain(folderUuid);
    expect(body).not.toContain('"isError":true');
    expect(moved).toBe(true);
    expect(outbound).toBe(5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the generated transcript tool falls back when a publisher fetch rejects", async () => {
  const episodeUuid = "5a7e165a-f11e-4dde-81a6-c1946110e5ff";
  const request = new Request("https://worker.example/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_transcript",
        arguments: { podcastUuid, episodeUuid },
      },
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    switch (new URL(String(input)).hostname) {
      case "podcast-api.pocketcasts.com":
        return Response.json({
          podcast: {
            episodes: [
              {
                uuid: episodeUuid,
                title: "Test episode",
                transcripts: [{ url: "https://publisher.example/episode.vtt", type: "text/vtt" }],
                pocket_casts_transcripts: [
                  { url: "https://transcripts.example/episode.vtt", type: "text/vtt" },
                ],
              },
            ],
          },
        });
      case "publisher.example":
        throw new TypeError("fetch rejected");
      case "transcripts.example":
        return new Response("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nFixture");
      default:
        throw new Error("Unexpected upstream route");
    }
  }, originalFetch);
  try {
    const result = await worker.fetch(request, {}, { access: {} });
    const body = await result.text();
    expect(result.status).toBe(200);
    expect(body).toContain("pocket_casts");
    expect(body).toContain("WEBVTT");
    expect(body).not.toContain('"isError":true');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("weekly and manual refresh write R2 Parquet and history tools keep reading the last good snapshot", async () => {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch: () => new Response('fixture') };",
      r2Buckets: ["HISTORY"],
    }),
  );
  const bucket = (await runtime.getR2Bucket("HISTORY")) as unknown as R2Bucket;
  const env = {
    HISTORY: bucket,
    POCKETS_CAST_CREDENTIALS: '{"email":"example@example.com","password":"dummy"}',
  };
  const makeRequest = (name: string, args: object = {}) =>
    new Request("https://worker.example/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
    });
  const call = async (name: string, args: object = {}) => {
    const response = await worker.fetch(makeRequest(name, args), env, { access: {} });
    const text = await response.text();
    return JSON.parse(
      text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((line) => line.startsWith("data: "))!
            .slice(6),
    ).result;
  };
  const originalFetch = globalThis.fetch;
  const loadedYears: number[] = [];
  let fail = false;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/user/login_pocket_casts") return Response.json({ accessToken: "fixture" });
    if (path !== "/history/year") throw new Error("Unexpected route");
    const { year } = JSON.parse(String(init?.body));
    loadedYears.push(year);
    if (fail) return new Response(null, { status: 500 });
    return Response.json({
      history: {
        changes: [
          {
            action: 1,
            episode: "episode-a",
            podcast: podcastUuid,
            title: "First",
            modifiedAt: String(Date.UTC(year, 0, 1, 4)),
          },
          {
            action: 1,
            episode: "episode-b",
            podcast: folderUuid,
            title: "Second",
            modifiedAt: Date.UTC(year, 0, 2, 4),
          },
        ],
      },
    });
  }, originalFetch);
  try {
    expect((await worker.fetch(makeRequest("refresh_listening_history"), env, {})).status).toBe(
      401,
    );
    expect(loadedYears).toEqual([]);
    const controller = { scheduledTime: Date.UTC(2019, 0, 7) } as ScheduledController;
    await worker.scheduled(controller, env);
    expect(loadedYears).toEqual([2019, 2018]);
    await worker.scheduled(controller, env);
    expect(loadedYears).toEqual([2019, 2018, 2019]);

    const page = await call("list_listening_history", { year: 2018, limit: 1 });
    expect(page.structuredContent.entries).toMatchObject([{ episodeUuid: "episode-b" }]);
    expect(page.structuredContent.nextOffset).toBe(1);
    const filtered = await call("list_listening_history", { year: 2018, podcastUuid });
    expect(filtered.structuredContent.entries).toMatchObject([{ episodeUuid: "episode-a" }]);
    expect(loadedYears).toHaveLength(3);

    const refreshed = await call("refresh_listening_history", { requestBody: { year: 2018 } });
    expect(refreshed.structuredContent).toMatchObject({ status: "updated", count: 2 });
    const latest = await call("list_listening_history", { year: 2018, offset: 2 });
    expect(latest.structuredContent.entries).toEqual([]);
    fail = true;
    expect((await call("refresh_listening_history", { requestBody: { year: 2018 } })).isError).toBe(
      true,
    );
    const stillReadable = await call("list_listening_history", { year: 2018 });
    expect(stillReadable.structuredContent.syncedAt).toBe(latest.structuredContent.syncedAt);
    expect(stillReadable.structuredContent.entries).toHaveLength(2);
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.dispose();
  }
});

test("folder colors round-trip through generated create and update tools", async () => {
  const env = { POCKETS_CAST_CREDENTIALS: '{"email":"example@example.com","password":"dummy"}' };
  const originalFetch = globalThis.fetch;
  let folder:
    | {
        folderUuid: string;
        name: string;
        color: number;
        sortPosition: number;
        podcastsSortType: number;
        dateAdded?: { seconds: bigint };
      }
    | undefined;
  let writes = 0;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    switch (new URL(String(input)).pathname) {
      case "/user/login_pocket_casts":
        return Response.json({ accessToken: "fixture" });
      case "/user/last_sync_at":
        return Response.json({ lastSyncAt: "2026-12-03T10:00:00Z" });
      case "/user/podcast/list":
        return new Response(
          toBinary(
            UserPodcastListResponseSchema,
            create(UserPodcastListResponseSchema, {
              folders: folder ? [folder] : [],
            }),
          ),
        );
      case "/user/sync/update": {
        const { record } = fromBinary(SyncUpdateRequestSchema, init?.body as Uint8Array).records[0];
        if (record.case !== "folder") throw new Error("Missing folder record");
        if (folder) {
          expect(record.value.sortPosition).toBe(folder.sortPosition);
          expect(record.value.podcastsSortType).toBe(folder.podcastsSortType);
          expect(record.value.dateAdded).toEqual(folder.dateAdded);
        }
        folder = { ...record.value };
        writes++;
        return new Response(toBinary(SyncUpdateResponseSchema, create(SyncUpdateResponseSchema)));
      }
      default:
        throw new Error("Unexpected route");
    }
  }, originalFetch);
  const call = async (name: string, args: object) => {
    const response = await worker.fetch(
      new Request("https://worker.example/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
      { access: {} },
    );
    const text = await response.text();
    return JSON.parse(
      text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((line) => line.startsWith("data: "))!
            .slice(6),
    );
  };
  try {
    const created = await call("create_folder", {
      requestBody: { name: "Example", color: "teal" },
    });
    expect(created.result.structuredContent).toMatchObject({
      name: "Example",
      color: "teal",
      colorId: 9,
    });
    const { folderUuid: createdUuid } = created.result.structuredContent;
    const updated = await call("edit_folder", {
      folderUuid: createdUuid,
      requestBody: { color: "blue" },
    });
    expect(updated.result.structuredContent).toMatchObject({
      folderUuid: createdUuid,
      name: "Example",
      color: "blue",
      colorId: 10,
    });
    await call("edit_folder", { folderUuid: createdUuid, requestBody: { color: "blue" } });
    expect(writes).toBe(2);
    const renamed = await call("edit_folder", {
      folderUuid: createdUuid,
      requestBody: { name: "Renamed" },
    });
    expect(renamed.result.structuredContent).toMatchObject({ name: "Renamed", color: "blue" });
    const combined = await call("edit_folder", {
      folderUuid: createdUuid,
      requestBody: { name: "Both", color: "pink" },
    });
    expect(combined.result.structuredContent).toMatchObject({ name: "Both", color: "pink" });
    const empty = await call("edit_folder", { folderUuid: createdUuid, requestBody: {} });
    expect(empty.result.isError).toBe(true);
    expect(writes).toBe(4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
