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
