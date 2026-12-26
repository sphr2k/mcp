import { describe, expect, test } from "bun:test";
import { forwardToResolver } from "./src/container";
import { egressFetch } from "./src/egress";
import type { Env } from "./src/env";
import { pickFrameSource, pickMediaPlan, type ResolvedInfo } from "./src/formats";
import type { FramesRequest } from "./src/frames";
import { handleMediaRequest, rewriteM3u8 } from "./src/media";
import { createServer } from "./src/server";
import { isSafeUpstreamUrl, newExpiry, signResourceUrl, verifyResourceToken } from "./src/signing";

const links = new Map<string, string>();
const TEST_ENV: Env = {
  MEDIA_LINKS: {
    async put(key, value, options) {
      expect(options.expiration).toBeGreaterThan(Date.now() / 1000);
      links.set(key, value);
    },
    async get(key) {
      return links.get(key) ?? null;
    },
  },
  YTDLP_MEDIA_BASE_URL: "https://yt-dlp-media.example.invalid",
  YTDLP_STREAM_SECRET: "super-secret-test-key-0123456789",
};

// Fixture modeled directly on real `yt-dlp -J` output for X/Twitter
const X_FIXTURE: ResolvedInfo = {
  id: "2134228443470434305",
  title: "Sample X Video",
  extractor: "twitter",
  duration: 491.287,
  formats: [
    {
      format_id: "hls-audio-64000-Audio",
      ext: "mp4",
      protocol: "m3u8_native",
      vcodec: "none",
      acodec: null,
      tbr: 64,
      url: "https://video.twimg.com/amplify_video/1/pl/mp4a/64000/a.m3u8",
      http_headers: { "User-Agent": "Mozilla/5.0" },
    },
    {
      format_id: "hls-audio-128000-Audio",
      ext: "mp4",
      protocol: "m3u8_native",
      vcodec: "none",
      acodec: null,
      tbr: 128,
      url: "https://video.twimg.com/amplify_video/1/pl/mp4a/128000/b.m3u8",
      http_headers: { "User-Agent": "Mozilla/5.0" },
    },
    {
      format_id: "http-832",
      ext: "mp4",
      protocol: "https",
      vcodec: null,
      acodec: null,
      width: 640,
      height: 360,
      tbr: 832,
      url: "https://video.twimg.com/amplify_video/1/vid/avc1/640x360/mid.mp4",
      http_headers: { "User-Agent": "Mozilla/5.0" },
    },
    {
      format_id: "http-2176",
      ext: "mp4",
      protocol: "https",
      vcodec: null,
      acodec: null,
      width: 1280,
      height: 720,
      tbr: 2176,
      url: "https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/hd.mp4",
      http_headers: { "User-Agent": "Mozilla/5.0" },
    },
  ],
};

const DASH_FIXTURE: ResolvedInfo = {
  id: "dash-vid-1",
  title: "Sample DASH Video",
  extractor: "youtube",
  duration: 120,
  formats: [
    {
      format_id: "18",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.42001E",
      acodec: "mp4a.40.2",
      width: 640,
      height: 360,
      tbr: 500,
      url: "https://cdn.example.com/360.mp4",
    },
    {
      format_id: "137",
      ext: "mp4",
      protocol: "https",
      vcodec: "avc1.640028",
      acodec: "none",
      width: 1920,
      height: 1080,
      fps: 30,
      tbr: 2500,
      url: "https://cdn.example.com/1080v.mp4",
      init_range: { start: 0, end: 700 },
      index_range: { start: 701, end: 1200 },
    },
    {
      format_id: "140",
      ext: "m4a",
      protocol: "https",
      vcodec: "none",
      acodec: "mp4a.40.2",
      tbr: 128,
      url: "https://cdn.example.com/audio.m4a",
      init_range: { start: 0, end: 600 },
      index_range: { start: 601, end: 900 },
    },
  ],
};

describe("isSafeUpstreamUrl", () => {
  test("accepts public https and rejects private/loopback", () => {
    expect(isSafeUpstreamUrl("https://video.twimg.com/foo.mp4")).toBe(true);
    expect(isSafeUpstreamUrl("http://127.0.0.1:8080/x")).toBe(false);
    expect(isSafeUpstreamUrl("http://169.254.169.254/latest")).toBe(false);
    expect(isSafeUpstreamUrl("http://localhost/test")).toBe(false);
    expect(isSafeUpstreamUrl("file:///etc/passwd")).toBe(false);
  });
});

describe("pickMediaPlan", () => {
  test("selects progressive HD MP4 for X video mode", () => {
    const plan = pickMediaPlan(X_FIXTURE, { mode: "video", maxHeight: 1080, container: "mp4" });
    expect(plan.kind).toBe("progressive");
    if (plan.kind !== "progressive") throw new Error("unexpected");
    expect(plan.track.formatId).toBe("http-2176");
    expect(plan.track.height).toBe(720);
  });

  test("selects highest HLS audio for X audio mode", () => {
    const plan = pickMediaPlan(X_FIXTURE, { mode: "audio", maxHeight: 1080, container: "mp4" });
    expect(plan.kind).toBe("hls");
    if (plan.kind !== "hls") throw new Error("unexpected");
    expect(plan.track.formatId).toBe("hls-audio-128000-Audio");
    expect(plan.isAudioOnly).toBe(true);
  });

  test("selects DASH when 1080p separated streams beat 360p progressive", () => {
    const plan = pickMediaPlan(DASH_FIXTURE, { mode: "video", maxHeight: 1080, container: "mp4" });
    expect(plan.kind).toBe("dash");
    if (plan.kind !== "dash") throw new Error("unexpected");
    expect(plan.video.formatId).toBe("137");
    expect(plan.audio.formatId).toBe("140");
  });

  test("respects maxHeight for DASH vs progressive", () => {
    const plan = pickMediaPlan(DASH_FIXTURE, { mode: "video", maxHeight: 720, container: "mp4" });
    expect(plan.kind).toBe("progressive");
    if (plan.kind !== "progressive") throw new Error("unexpected");
    expect(plan.track.formatId).toBe("18");
  });
});

describe("signing & media worker", () => {
  test("verifies valid tokens and rejects tampered or expired tokens", async () => {
    const exp = newExpiry();
    const url = new URL(
      await signResourceUrl(
        TEST_ENV,
        "stream",
        { url: "https://cdn.example.com/a.mp4", mimeType: "video/mp4" },
        exp,
      ),
    );
    const t = url.searchParams.get("t");
    const e = url.searchParams.get("exp");
    const sig = url.searchParams.get("sig");
    expect(
      await verifyResourceToken(TEST_ENV.YTDLP_STREAM_SECRET, "stream", t, e, sig),
    ).toBeDefined();
    expect(
      await verifyResourceToken(TEST_ENV.YTDLP_STREAM_SECRET, "stream", t, e, "0".repeat(64)),
    ).toBeUndefined();
    expect(
      await verifyResourceToken(TEST_ENV.YTDLP_STREAM_SECRET, "stream", t, "1", sig),
    ).toBeUndefined();
  });

  test("proxies progressive stream with Range and upstream headers", async () => {
    const exp = newExpiry();
    const signed = await signResourceUrl(
      TEST_ENV,
      "stream",
      {
        url: "https://cdn.example.com/hd.mp4",
        headers: { "User-Agent": "TestUA" },
        mimeType: "video/mp4",
      },
      exp,
    );
    let seenRange = "";
    let seenUa = "";
    const res = await handleMediaRequest(
      new Request(signed, { headers: { Range: "bytes=0-3" } }),
      TEST_ENV,
      async (_input, init) => {
        const h = new Headers(init?.headers);
        seenRange = h.get("Range") ?? "";
        seenUa = h.get("User-Agent") ?? "";
        return new Response("abcd", {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-3/100" },
        });
      },
    );
    expect(res.status).toBe(206);
    expect(seenRange).toBe("bytes=0-3");
    expect(seenUa).toBe("TestUA");
    expect(await res.text()).toBe("abcd");
  });

  test("rewrites m3u8 playlist URLs into signed hls-seg URLs", async () => {
    const exp = newExpiry();
    const m3u8 = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:3.0,",
      "seg0.m4s",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const rewritten = await rewriteM3u8(
      m3u8,
      "https://video.twimg.com/amplify_video/1/pl/a.m3u8",
      { "User-Agent": "TestUA" },
      exp,
      TEST_ENV,
    );
    expect(rewritten).toContain(`${TEST_ENV.YTDLP_MEDIA_BASE_URL}/m/hls-seg?t=`);
    const lines = rewritten.split("\n");
    expect(lines[2]).toContain("/m/hls-seg?t=");
    expect(lines[4]).toContain("/m/hls-seg?t=");
  });

  test("rejects unsigned requests with 403", async () => {
    const res = await handleMediaRequest(
      new Request(`${TEST_ENV.YTDLP_MEDIA_BASE_URL}/m/stream?t=abc&exp=9999999999&sig=bad`),
      TEST_ENV,
    );
    expect(res.status).toBe(403);
  });
});

describe("MCP tool media_get_stream", () => {
  test("returns signed progressive & player URLs and serves valid player HTML", async () => {
    const server = createServer(TEST_ENV, async () => X_FIXTURE);
    // Access registered tool handler via McpServer internal tool registry or in-memory call
    const tool = (server as unknown as { _registeredTools: Record<string, { handler: Function }> })
      ._registeredTools["media_get_stream"];
    expect(tool).toBeDefined();
    const result = await tool.handler({
      url: "https://x.com/ozzy0123pi/status/2134228529600462868",
      mode: "video",
      max_height: 1080,
      container: "mp4",
    });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { kind: string; streamUrl: string; playerUrl: string };
    expect(data.kind).toBe("progressive");
    expect(data.streamUrl).toMatch(/\/s\/[a-f0-9]{32}$/);
    expect(data.playerUrl).toMatch(/\/p\/[a-f0-9]{32}$/);

    const playerRes = await handleMediaRequest(new Request(data.playerUrl), TEST_ENV);
    expect(playerRes.status).toBe(200);
    const html = await playerRes.text();
    expect(html).toContain("<video");
    expect(html).toContain("/m/stream?");
  });

  test("returns DASH manifest + dash.js player URL when DASH plan is chosen", async () => {
    const server = createServer(TEST_ENV, async () => DASH_FIXTURE);
    const tool = (server as unknown as { _registeredTools: Record<string, { handler: Function }> })
      ._registeredTools["media_get_stream"];
    const result = await tool.handler({
      url: "https://youtube.com/watch?v=dQw4w9WgXcQ",
      mode: "video",
      max_height: 1080,
      container: "mp4",
    });
    const data = result.structuredContent as {
      kind: string;
      manifestUrl: string;
      playerUrl: string;
    };
    expect(data.kind).toBe("dash");
    const mpdRes = await handleMediaRequest(new Request(data.manifestUrl), TEST_ENV);
    expect(mpdRes.status).toBe(200);
    const mpd = await mpdRes.text();
    expect(mpd).toContain("<MPD");
    expect(mpd).toContain("/m/track?t=");

    const playerRes = await handleMediaRequest(new Request(data.playerUrl), TEST_ENV);
    expect(playerRes.status).toBe(200);
    const html = await playerRes.text();
    expect(html).toContain("dash.all.min.js");
  });
});

test("waits for the resolver listener and reuses a running container", async () => {
  let starts = 0;
  let probes = 0;
  let calls = 0;
  const egress = {};
  const intercepted: string[] = [];
  const container = {
    get running() {
      return starts > 0;
    },
    start(options?: { enableInternet?: boolean }) {
      expect(options).toEqual({ enableInternet: false });
      expect(intercepted).toEqual(["http", "https *"]);
      starts++;
    },
    async interceptAllOutboundHttp(target: unknown) {
      expect(target).toBe(egress);
      intercepted.push("http");
    },
    async interceptOutboundHttps(host: string, target: unknown) {
      expect(target).toBe(egress);
      intercepted.push("https " + host);
    },
    getTcpPort: () => ({
      async fetch(input: RequestInfo | URL) {
        if (input === "http://container/health") {
          if (++probes === 1) throw new Error("not listening");
          return Response.json({ ok: true });
        }
        calls++;
        return Response.json({ ok: true });
      },
    }),
  };
  for (let i = 0; i < 2; i++) {
    await forwardToResolver(
      container,
      new Request("http://container/resolve", { method: "POST" }),
      egress,
    );
  }
  expect({ starts, probes, calls }).toEqual({ starts: 1, probes: 3, calls: 2 });
});

describe("egress", () => {
  const seen: { url: string; host: string | null; cookie: string | null; range: string | null }[] =
    [];
  const env: Env = {
    ...TEST_ENV,
    YTDLP_EGRESS_HOST: "egress.invalid",
    EGRESS: {
      async fetch(url, init) {
        const headers = new Headers(init?.headers);
        expect(init?.redirect).toBe("manual");
        expect(init?.cache).toBe("no-store");
        const [host, cookie, range] = ["X-Egress-Host", "Cookie", "Range"].map((h) =>
          headers.get(h),
        );
        seen.push({ url, host, cookie, range });
        if (url.includes("/local"))
          return new Response(null, { status: 302, headers: { Location: "http://10.0.0.1/" } });
        if (host === "a.example.com")
          return new Response(null, {
            status: 302,
            headers: { Location: "https://b.example.com/v/list.m3u8" },
          });
        return new Response("#EXTM3U\n#EXTINF:1,\nseg.ts\n", { status: range ? 206 : 200 });
      },
    },
  };

  test("streams and playlists go through the proxy and follow redirects there", async () => {
    seen.length = 0;
    const payload = {
      url: "https://a.example.com/x?y=1",
      headers: { Cookie: "c=1" },
      mimeType: "video/mp4",
    };
    const stream = await handleMediaRequest(
      new Request(await signResourceUrl(env, "stream", payload, newExpiry()), {
        headers: { Range: "bytes=0-9" },
      }),
      env,
    );
    expect(stream.status).toBe(206);
    expect(seen).toEqual([
      {
        url: "https://egress.invalid/x?y=1",
        host: "a.example.com",
        cookie: "c=1",
        range: "bytes=0-9",
      },
      {
        url: "https://egress.invalid/v/list.m3u8",
        host: "b.example.com",
        cookie: null,
        range: "bytes=0-9",
      },
    ]);
    const playlist = await handleMediaRequest(
      new Request(await signResourceUrl(env, "playlist.m3u8", payload, newExpiry())),
      env,
    );
    const segment = new URL((await playlist.text()).split("\n")[2]).searchParams.get("t")!;
    expect(atob(segment.replace(/-/g, "+").replace(/_/g, "/"))).toContain(
      "https://b.example.com/v/seg.ts",
    );
  });

  test("fails instead of going out directly when only half is configured", async () => {
    const { EGRESS, YTDLP_EGRESS_HOST } = env;
    for (const half of [{ EGRESS }, { YTDLP_EGRESS_HOST }])
      expect(egressFetch({ ...TEST_ENV, ...half })("https://a.example.com/")).rejects.toThrow(
        "egress_misconfigured",
      );
  });

  test("refuses private redirect targets and unwanted redirects", async () => {
    const run = egressFetch(env);
    expect(run("https://c.example.com/local")).rejects.toThrow("unsafe_upstream_url");
    expect(run("https://a.example.com/", { redirect: "error" })).rejects.toThrow(
      "unexpected_redirect",
    );
  });
});

describe("media routing", () => {
  const youtube = "https://youtu.be/dQw4w9WgXcQ";
  const args = { url: youtube, lang: "de", kind: "any", format: "text" };
  function tools(resolve: Parameters<typeof createServer>[1]) {
    return (
      createServer(TEST_ENV, resolve) as unknown as {
        _registeredTools: Record<string, { handler: Function }>;
      }
    )._registeredTools;
  }
  test("native info and captions use no container and expose no track URLs", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/tv")) {
          return new Response('ytcfg.set({"VISITOR_DATA":"visitor","STS":17975})', {
            headers: { "Set-Cookie": "YSC=abc; Path=/" },
          });
        }
        if (String(input).includes("/oembed")) return Response.json({ title: "Test" });
        if (String(input).includes("/player")) {
          return Response.json({
            playabilityStatus: { status: "OK" },
            captions: {
              playerCaptionsTracklistRenderer: {
                captionTracks: ["en", "de"].map((languageCode) => ({
                  languageCode,
                  baseUrl: "https://www.youtube.com/private",
                })),
              },
            },
          });
        }
        return Response.json({ events: [{ tStartMs: 10, segs: [{ utf8: "Hallo" }] }] });
      }) as typeof fetch;
      const t = tools(async () => {
        calls++;
        return X_FIXTURE;
      });
      expect(Object.keys(t).sort()).toEqual([
        "media_get_frames",
        "media_get_info",
        "media_get_stream",
        "media_get_transcript",
      ]);
      expect((await t.media_get_info.handler(args)).structuredContent.title).toBe("Test");
      const result = await t.media_get_transcript.handler(args);
      expect(result.structuredContent.text).toBe("Hallo");
      expect(result.structuredContent.track.languageCode).toBe("de");
      expect(result.structuredContent.availableTracks).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain("/private");
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });
  test("other hosts with a YouTube-like ID use the resolver and VTT cues", async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHi")) as typeof fetch;
      const t = tools(async () => ({
        ...X_FIXTURE,
        captionTracks: [
          {
            languageCode: "de",
            kind: "manual",
            ext: "vtt",
            baseUrl: "https://example.com/private",
          },
        ],
      }));
      const r = await t.media_get_transcript.handler({
        ...args,
        url: "https://example.com/watch?v=dQw4w9WgXcQ",
        format: "segments",
      });
      expect(r.structuredContent.segments).toEqual([
        { startMs: 1000, durationMs: 2500, text: "Hi" },
      ]);
      expect(JSON.stringify(r)).not.toContain("/private");
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("audio links hide upstream URLs and support byte ranges until expiry", async () => {
  const server = createServer(TEST_ENV, async () => DASH_FIXTURE);
  const tool = (server as unknown as { _registeredTools: Record<string, { handler: Function }> })
    ._registeredTools.media_get_stream;
  const result = await tool.handler({
    url: "https://youtu.be/dQw4w9WgXcQ",
    mode: "audio",
    max_height: 1080,
    container: "mp4",
  });
  const { streamUrl, playerUrl } = result.structuredContent;
  expect(JSON.stringify(result)).not.toContain("cdn.example.com");
  expect(JSON.stringify(result)).not.toContain("?t=");
  expect(streamUrl.length).toBeLessThan(100);
  expect(playerUrl.length).toBeLessThan(100);
  const request = new Request(streamUrl, { headers: { Range: "bytes=0-2" } });
  const response = await handleMediaRequest(request, TEST_ENV, (async (_url, init) => {
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=0-2");
    return new Response("abc", { status: 206 });
  }) as typeof fetch);
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("abc");
  const key = streamUrl.split("/").pop();
  links.set(key, JSON.stringify({ stream: await signResourceUrl(TEST_ENV, "stream", {}, 1) }));
  expect((await handleMediaRequest(request, TEST_ENV)).status).toBe(403);
  links.delete(key);
  expect((await handleMediaRequest(request, TEST_ENV)).status).toBe(404);
});

test("YouTube audio prefers the high audio-only HLS track over direct M4A", () => {
  const formats = [
    ...DASH_FIXTURE.formats,
    ...["233", "234"].map((format_id) => ({
      format_id,
      protocol: "m3u8_native",
      vcodec: "none",
      ext: "mp4",
      url: "https://example.com/" + format_id + ".m3u8",
    })),
  ];
  const plan = pickMediaPlan(
    { ...DASH_FIXTURE, formats },
    { mode: "audio", maxHeight: 1080, container: "mp4" },
  );
  expect(plan.kind).toBe("hls");
  if (plan.kind === "hls") {
    expect(plan.isAudioOnly).toBe(true);
    expect(plan.track.formatId).toBe("234");
  }
});

describe("MCP tool media_get_frames", () => {
  const url = "https://x.com/ozzy0123pi/status/2134228529600462868";
  function setup(resolve = async () => X_FIXTURE, missingSec: number[] = []) {
    const calls: FramesRequest[] = [];
    const server = createServer(TEST_ENV, resolve, async (request) => {
      calls.push(request);
      return {
        durationSec: 491.287,
        frames: [1.5, 3].map((timestampSec) => ({
          timestampSec,
          width: 640,
          height: 360,
          jpeg: btoa("jpeg " + timestampSec),
        })),
        missingSec,
      };
    });
    const tool = (server as unknown as { _registeredTools: Record<string, any> })._registeredTools
      .media_get_frames;
    return { calls, tool };
  }

  test("returns ordered image links that work until they expire", async () => {
    const { calls, tool } = setup();
    const result = await tool.handler({ url, timestamps: [3, 1.5], max_height: 480 });
    const { frames, expiresAt } = result.structuredContent;
    expect(result.structuredContent.missingSec).toBeUndefined();
    expect(calls).toEqual([
      {
        url: "https://video.twimg.com/amplify_video/1/vid/avc1/640x360/mid.mp4",
        headers: { "User-Agent": "Mozilla/5.0" },
        hls: false,
        maxHeight: 480,
        timestamps: [3, 1.5],
      },
    ]);
    expect(frames.map((f: { timestampSec: number }) => f.timestampSec)).toEqual([1.5, 3]);
    expect(frames[0]).toMatchObject({ width: 640, height: 360 });
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(result)).not.toContain("twimg");
    expect(JSON.stringify(result)).not.toContain(btoa("jpeg 3"));

    const { imageUrl } = frames[1];
    expect(imageUrl).toMatch(/\/s\/[a-f0-9]{32}$/);
    const image = await handleMediaRequest(new Request(imageUrl), TEST_ENV);
    expect(image.headers.get("Content-Type")).toBe("image/jpeg");
    expect(await image.text()).toBe("jpeg 3");

    // KV can still return a record after its expiry.
    const key = imageUrl.split("/").pop();
    const stream = await signResourceUrl(TEST_ENV, "frame.jpg", { id: key }, 1);
    links.set(key, JSON.stringify({ stream, jpeg: btoa("jpeg") }));
    expect((await handleMediaRequest(new Request(imageUrl), TEST_ENV)).status).toBe(403);
    links.delete(key);
    expect((await handleMediaRequest(new Request(imageUrl), TEST_ENV)).status).toBe(404);
  });

  test("samples an interval and rejects bad input before resolving", async () => {
    const { calls, tool } = setup();
    await tool.handler({ url, start: 10, end: 20, max_height: 480 });
    expect(calls[0]).toMatchObject({ count: 6, start: 10, end: 20 });

    const both = await tool.handler({ url, timestamps: [1], start: 0, max_height: 480 });
    expect(both.content[0].text).toContain("either timestamps or count");
    const reversed = await tool.handler({ url, start: 5, end: 5, max_height: 480 });
    expect(reversed.content[0].text).toContain("start must be before end");
    expect(calls).toHaveLength(1);

    const accepts = (input: object) => tool.inputSchema.safeParse({ url, ...input }).success;
    expect(accepts({ timestamps: [0, 0, 5.5] })).toBe(true);
    expect(tool.inputSchema.parse({ url }).max_height).toBe(720);
    expect(accepts({ max_height: 1080 })).toBe(true);
    expect(accepts({ max_height: 2160 })).toBe(true);
    for (const input of [
      { timestamps: [] },
      { timestamps: [-1] },
      { timestamps: Array(13).fill(1) },
      { count: 13 },
      { max_height: 2161 },
      { url: "http://127.0.0.1/video.mp4" },
    ])
      expect(accepts(input)).toBe(false);
  });

  test("passes the requested high resolution to the container", async () => {
    const { calls, tool } = setup();
    await tool.handler({ url, timestamps: [1], max_height: 2160 });
    expect(calls[0]).toMatchObject({ maxHeight: 2160 });
  });

  test("passes on what is missing and why a source cannot be read", async () => {
    const partial = await setup(undefined, [7]).tool.handler({ url, max_height: 480 });
    expect(partial.structuredContent.missingSec).toEqual([7]);
    const { tool } = setup(async () => ({
      ...X_FIXTURE,
      formats: X_FIXTURE.formats.filter((f) => f.vcodec === "none"),
    }));
    const result = await tool.handler({ url, max_height: 480 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only audio");
  });

  test("prefers H.264 in HLS and the smallest video when all are too high", () => {
    const hls = (height: number, vcodec: string) => ({
      protocol: "m3u8_native",
      height,
      vcodec,
      url: `https://example.com/${height}-${vcodec}.m3u8`,
    });
    const info = {
      ...X_FIXTURE,
      formats: [
        ...X_FIXTURE.formats,
        ...[568, 852].flatMap((height) => [hls(height, "vp9"), hls(height, "avc1.4d401e")]),
      ],
    };
    expect(pickFrameSource(info, 720)).toMatchObject({
      url: "https://example.com/568-avc1.4d401e.m3u8",
      hls: true,
    });
    expect(pickFrameSource(info, 480).url).toBe("https://example.com/568-avc1.4d401e.m3u8");
  });
});
