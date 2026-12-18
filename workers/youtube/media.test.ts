import { beforeEach, describe, expect, test } from "bun:test";
import { buildMpd } from "./src/dash";
import type { Env } from "./src/env";
import { resetTvSessionForTests } from "./src/innertube";
import { handleMedia, parseRange, warmCache } from "./src/media";
import { loadPlayer, solveChallenges, type SolveFn, type SolverOutput } from "./src/solver";
import { createStore } from "./src/store";
import { newExpiry, signedMediaUrl, verifyMedia } from "./src/stream-signing";
import {
  pickAudio,
  pickVideo,
  resolveStreams,
  type StreamDeps,
  type StreamFormat,
  type StreamSet,
} from "./src/streams";

const VIDEO = "dQw4w9WgXcQ";
const env: Env = {
  YOUTUBE_STREAM_SECRET: "s3cret",
  YOUTUBE_MEDIA_BASE_URL: "https://media.example",
};

describe("signed media URLs", () => {
  test("verify only the video, resource and expiry they were signed for", async () => {
    const exp = newExpiry();
    const url = new URL(await signedMediaUrl(env, VIDEO, "audio-mp4", exp));
    expect(url.pathname).toBe(`/m/${VIDEO}/audio-mp4`);
    const sig = url.searchParams.get("sig") ?? "";
    expect(await verifyMedia(env, VIDEO, "audio-mp4", String(exp), sig)).toBe(true);
    expect(await verifyMedia(env, VIDEO, "audio-webm", String(exp), sig)).toBe(false);
    expect(await verifyMedia(env, "aaaaaaaaaaa", "audio-mp4", String(exp), sig)).toBe(false);
    expect(await verifyMedia(env, VIDEO, "audio-mp4", String(exp + 1), sig)).toBe(false);
  });

  test("reject an expired URL", async () => {
    const exp = Math.floor(Date.now() / 1000) - 5;
    const url = new URL(await signedMediaUrl(env, VIDEO, "audio-mp4", exp));
    expect(
      await verifyMedia(env, VIDEO, "audio-mp4", String(exp), url.searchParams.get("sig") ?? ""),
    ).toBe(false);
  });
});

describe("solver", () => {
  const ok = (extra: Partial<SolverOutput> = {}): SolverOutput => ({
    type: "result",
    responses: [{ type: "result", data: { in1: "out1" } }],
    ...extra,
  });
  const playerFetch = (calls: string[]) =>
    (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("var x={signatureTimestamp:20801001};");
    }) as typeof fetch;

  test("solves from the full player once, then from the cached preprocessed one", async () => {
    const store = createStore({});
    const fetches: string[] = [];
    const inputs: Record<string, unknown>[] = [];
    const solve: SolveFn = async (input) => {
      inputs.push(input);
      return ok({ preprocessed_player: "PRE" });
    };
    const fetchFn = playerFetch(fetches);
    const player = await loadPlayer("abc12345", fetchFn, store);
    expect(player.sts).toBe(20801001);
    expect(fetches[0]).toContain("/s/player/abc12345/player_ias_tcl.vflset/en_US/base.js");

    const first = await solveChallenges(
      "abc12345",
      player,
      { n: ["in1"], sig: [] },
      { solve, store, fetchFn },
    );
    expect(first.n).toEqual({ in1: "out1" });
    expect(inputs[0]).toMatchObject({ type: "player", output_preprocessed: true });

    const again = await loadPlayer("abc12345", fetchFn, store);
    expect(again).toEqual({ sts: 20801001 });
    expect(fetches).toHaveLength(1);
    await solveChallenges("abc12345", again, { n: ["in1"], sig: [] }, { solve, store, fetchFn });
    expect(inputs[1]).toMatchObject({ type: "preprocessed", preprocessed_player: "PRE" });
    expect(fetches).toHaveLength(1);
  });

  test("drops a damaged cache entry and solves from the full player", async () => {
    const store = createStore({});
    await store.put("player:v1:abc12345", JSON.stringify({ sts: 1, preprocessed: "BAD" }), 60);
    const fetches: string[] = [];
    const types: string[] = [];
    const solve: SolveFn = async (input) => {
      types.push(String(input.type));
      return input.type === "preprocessed"
        ? { type: "error", error: "broken" }
        : ok({ preprocessed_player: "PRE2" });
    };
    const out = await solveChallenges(
      "abc12345",
      { sts: 1 },
      { n: ["in1"], sig: [] },
      { solve, store, fetchFn: playerFetch(fetches) },
    );
    expect(out.n).toEqual({ in1: "out1" });
    expect(types).toEqual(["preprocessed", "player"]);
  });

  test("fails loudly when a challenge has no result", async () => {
    const solve: SolveFn = async () => ({
      type: "result",
      responses: [{ type: "error", error: "nope" }],
    });
    await expect(
      solveChallenges(
        "abc12345",
        { sts: 1, script: "js" },
        { n: ["x"], sig: [] },
        { solve, store: createStore({}), fetchFn: fetch },
      ),
    ).rejects.toThrow("nope");
  });
});

function adaptive(itag: number, mimeType: string, extra: Record<string, unknown> = {}) {
  return {
    itag,
    mimeType,
    bitrate: 1000 * itag,
    contentLength: "10000",
    url: `https://rr1---sn-a.googlevideo.com/videoplayback?itag=${itag}&n=NIN`,
    initRange: { start: "0", end: "99" },
    indexRange: { start: "100", end: "199" },
    approxDurationMs: "61000",
    ...extra,
  };
}

const playerBody = {
  playabilityStatus: { status: "OK" },
  streamingData: {
    adaptiveFormats: [
      adaptive(140, 'audio/mp4; codecs="mp4a.40.2"'),
      adaptive(251, 'audio/webm; codecs="opus"'),
      adaptive(137, 'video/mp4; codecs="avc1.640028"', { width: 1920, height: 1080, fps: 30 }),
      adaptive(136, 'video/mp4; codecs="avc1.4d401f"', { width: 1280, height: 720, fps: 30 }),
      adaptive(248, 'video/webm; codecs="vp9"', { width: 1920, height: 1080, fps: 30 }),
    ],
  },
};

function youtubeFetch(calls: string[], bodies: unknown[] = [], vision?: unknown) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof URL ? input.href : input);
    calls.push(url);
    if (url === "https://www.youtube.com/tv") {
      return new Response(
        '{"jsUrl":"/s/player/abc12345/tv-player-ias.vflset/tv-player-ias.js","VISITOR_DATA":"v","STS":20111}',
      );
    }
    if (url.includes("/player_ias_tcl")) return new Response("x={signatureTimestamp:20801001}");
    if (url.includes("/youtubei/v1/player")) {
      const body = JSON.parse(String(init?.body)) as {
        context: { client: { clientName: string } };
      };
      bodies.push(body);
      if (body.context.client.clientName === "VISIONOS") return Response.json(vision ?? playerBody);
      return Response.json(playerBody);
    }
    if (url.includes("googlevideo.com")) {
      const range = new Headers(init?.headers).get("range") ?? "";
      const [start, end] = range.replace("bytes=", "").split("-").map(Number);
      return new Response("x".repeat(end - start + 1), { status: 206 });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
}

const fakeSolve: SolveFn = async (input) => ({
  type: "result",
  preprocessed_player: "PRE",
  responses: (input.requests as { challenges: string[] }[]).map((r) => ({
    type: "result" as const,
    data: Object.fromEntries(r.challenges.map((c) => [c, `${c}-solved`])),
  })),
});

function deps(calls: string[] = [], bodies: unknown[] = [], vision?: unknown): StreamDeps {
  return { fetchFn: youtubeFetch(calls, bodies, vision), store: createStore({}), solve: fakeSolve };
}

describe("resolveStreams", () => {
  beforeEach(resetTvSessionForTests);

  test("asks with the tcl player's timestamp, solves n and caches the result", async () => {
    const calls: string[] = [];
    const bodies: {
      context: { client: { clientName: string } };
      playbackContext: { contentPlaybackContext: { signatureTimestamp: number } };
    }[] = [];
    const d = deps(calls, bodies);
    const set = await resolveStreams(VIDEO, d);
    expect(set.source).toBe("tv");
    const tv = bodies.find((b) => b.context.client.clientName === "TVHTML5");
    expect(tv?.playbackContext.contentPlaybackContext.signatureTimestamp).toBe(20801001);
    expect(set.durationMs).toBe(61000);
    const audio = pickAudio(set, "mp4") as StreamFormat;
    expect(audio.itag).toBe(140);
    expect(new URL(audio.url).searchParams.get("n")).toBe("NIN-solved");
    const before = calls.length;
    expect((await resolveStreams(VIDEO, d)).resolvedAt).toBe(set.resolvedAt);
    expect(calls).toHaveLength(before);
  });

  test("uses visionOS URLs without fetching the player or solving when they are plain", async () => {
    const plain = {
      playabilityStatus: { status: "OK" },
      streamingData: {
        adaptiveFormats: playerBody.streamingData.adaptiveFormats.map((f) => ({
          ...f,
          url: f.url.replace("&n=NIN", ""),
        })),
      },
    };
    const calls: string[] = [];
    const set = await resolveStreams(VIDEO, deps(calls, [], plain));
    expect(set.source).toBe("visionos");
    expect(pickAudio(set, "mp4")?.url).not.toContain("n=");
    expect(calls.some((c) => c.includes("/player_ias_tcl"))).toBe(false);
  });

  test("falls back to the TV client when visionOS asks to sign in", async () => {
    const blocked = { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in" } };
    const set = await resolveStreams(VIDEO, deps([], [], blocked));
    expect(set.source).toBe("tv");
    expect(new URL(pickAudio(set, "mp4")?.url as string).searchParams.get("n")).toBe("NIN-solved");
  });

  test("reports an unplayable video", async () => {
    const d = {
      ...deps(),
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/youtubei/v1/player"))
          return Response.json({
            playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in" },
          });
        return youtubeFetch([])(input);
      }) as typeof fetch,
    };
    await expect(resolveStreams(VIDEO, d)).rejects.toThrow("Sign in");
  });
});

describe("format selection", () => {
  beforeEach(resetTvSessionForTests);

  test("picks the tallest mp4 video within the limit, preferring H.264", async () => {
    const set = await resolveStreams(VIDEO, deps());
    expect(pickVideo(set, "mp4", 1080)?.itag).toBe(137);
    expect(pickVideo(set, "mp4", 720)?.itag).toBe(136);
    expect(pickVideo(set, "webm", 2160)?.itag).toBe(248);
    expect(pickVideo(set, "mp4", 360)).toBeUndefined();
    expect(pickAudio(set, "webm")?.itag).toBe(251);
  });
});

describe("buildMpd", () => {
  test("describes one video and one audio representation with escaped signed URLs", async () => {
    const set = await resolveStreams(VIDEO, deps());
    const video = pickVideo(set, "mp4", 1080) as StreamFormat;
    const audio = pickAudio(set, "mp4") as StreamFormat;
    const mpd = buildMpd({
      durationMs: 61000,
      video,
      audio,
      urlFor: (f) => `https://m.example/m/${VIDEO}/itag-${f.itag}?exp=1&sig=ab`,
    });
    expect(mpd).toContain('mediaPresentationDuration="PT61.000S"');
    expect(mpd).toContain('<Representation id="137" codecs="avc1.640028"');
    expect(mpd).toContain('width="1920" height="1080" frameRate="30"');
    expect(mpd).toContain('<SegmentBase indexRange="100-199"><Initialization range="0-99"/>');
    expect(mpd).toContain(`itag-137?exp=1&amp;sig=ab</BaseURL>`);
  });
});

describe("parseRange", () => {
  test("handles closed, open and suffix ranges and rejects the rest", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=2000-3000", 1000)).toBeUndefined();
    expect(parseRange("bytes=0-1,5-9", 1000)).toBeUndefined();
  });
});

describe("handleMedia", () => {
  beforeEach(resetTvSessionForTests);
  const signed = async (resource: string) =>
    new URL(await signedMediaUrl(env, VIDEO, resource, newExpiry()));
  const get = (url: URL, headers: Record<string, string> = {}, method = "GET") =>
    new Request(url, { method, headers });

  test("refuses unsigned and wrongly signed requests", async () => {
    const d = deps();
    const url = await signed("audio-mp4");
    expect((await handleMedia(get(new URL(`${url.origin}${url.pathname}`)), env, d)).status).toBe(
      401,
    );
    const other = new URL(url);
    other.pathname = `/m/${VIDEO}/audio-webm`;
    expect((await handleMedia(get(other), env, d)).status).toBe(401);
  });

  test("serves an audio range as 206 with the right Content-Range", async () => {
    const res = await handleMedia(
      get(await signed("audio-mp4"), { Range: "bytes=10-19" }),
      env,
      deps(),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/10000");
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect((await res.arrayBuffer()).byteLength).toBe(10);
  });

  test("streams the whole file without a Range and answers HEAD with the length", async () => {
    const d = deps();
    const full = await handleMedia(get(await signed("itag-140")), env, d);
    expect(full.status).toBe(200);
    expect((await full.arrayBuffer()).byteLength).toBe(10000);
    const head = await handleMedia(get(await signed("itag-140"), {}, "HEAD"), env, d);
    expect(head.headers.get("content-length")).toBe("10000");
  });

  test("answers a manifest whose segment URLs are signed for their itags", async () => {
    const res = await handleMedia(get(await signed("dash-mp4-1080.mpd")), env, deps());
    expect(res.headers.get("content-type")).toBe("application/dash+xml");
    const body = await res.text();
    const urls = [...body.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g)].map(
      (m) => new URL(m[1].replaceAll("&amp;", "&")),
    );
    expect(urls.map((u) => u.pathname)).toEqual([`/m/${VIDEO}/itag-137`, `/m/${VIDEO}/itag-140`]);
    for (const u of urls) {
      const resource = u.pathname.split("/").pop() as string;
      expect(
        await verifyMedia(
          env,
          VIDEO,
          resource,
          u.searchParams.get("exp") ?? "",
          u.searchParams.get("sig") ?? "",
        ),
      ).toBe(true);
    }
  });

  test("signs manifest segment URLs with the request origin when no origin is configured", async () => {
    const bare: Env = { YOUTUBE_STREAM_SECRET: env.YOUTUBE_STREAM_SECRET };
    const res = await handleMedia(get(await signed("dash-mp4-1080.mpd")), bare, deps());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<BaseURL>https://media.example/m/");
  });

  test("returns 404 for a resource it does not know", async () => {
    expect((await handleMedia(get(await signed("evil")), env, deps())).status).toBe(404);
  });

  test("serves an iframe-embeddable dash.js player page with a signed same-origin MPD URL", async () => {
    const bare: Env = { YOUTUBE_STREAM_SECRET: env.YOUTUBE_STREAM_SECRET };
    const calls: string[] = [];
    const res = await handleMedia(get(await signed("play-mp4-1080.html")), bare, deps(calls));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).not.toContain("frame-ancestors");
    const html = await res.text();
    expect(html).toContain("https://cdn.dashjs.org/v4.7.4/dash.all.min.js");
    const m = html.match(/const mpdUrl = "(https:\/\/media\.example\/m\/[^"]+)";/);
    expect(m).not.toBeNull();
    const mpdUrl = new URL(m![1]);
    expect(mpdUrl.pathname).toBe(`/m/${VIDEO}/dash-mp4-1080.mpd`);
    expect(
      await verifyMedia(
        bare,
        VIDEO,
        "dash-mp4-1080.mpd",
        mpdUrl.searchParams.get("exp") ?? "",
        mpdUrl.searchParams.get("sig") ?? "",
      ),
    ).toBe(true);

    const head = await handleMedia(
      get(await signed("play-mp4-1080.html"), {}, "HEAD"),
      bare,
      deps(),
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("warmCache", () => {
  beforeEach(resetTvSessionForTests);

  test("resolves the warm-up video fresh, caches the player and checks a range", async () => {
    const calls: string[] = [];
    const d = deps(calls);
    await d.store.put("streams:v1:jNQXAC9IVRw", "{}", 60);
    await warmCache(d);
    expect(calls.some((c) => c.includes("/youtubei/v1/player"))).toBe(true);
    expect(calls.at(-1)).toContain("googlevideo.com");
    expect(await d.store.get("player:v1:abc12345")).not.toBeNull();
  });

  test("fails the run when googlevideo refuses the range request", async () => {
    const base = deps();
    const d = {
      ...base,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("googlevideo.com")
          ? new Response("no", { status: 403 })
          : base.fetchFn(input, init)) as typeof fetch,
    };
    await expect(warmCache(d)).rejects.toThrow("403");
  });
});

export type { StreamSet };

describe("MCP server without a media Worker", () => {
  test("keeps serving, and the media tools say they are off", async () => {
    const { createServer } = await import("./src/index");
    const server = createServer({}) as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }
      >;
    };
    const tool = server._registeredTools.youtube_get_audio_stream_url;
    const result = await tool.handler({ video_id: VIDEO, container: "mp4" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not configured");
    expect(Object.keys(server._registeredTools)).toContain("youtube_get_transcript");
  });
});
