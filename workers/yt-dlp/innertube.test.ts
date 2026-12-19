import { describe, expect, test } from "bun:test";
import {
  extractVideoId,
  fetchTranscript,
  fetchVideoInfo,
  NoCaptionsError,
  parseJson3,
  pickTrack,
  resetTvSessionForTests,
  segmentsToText,
  type CaptionTrack,
} from "./src/youtube/innertube";

const VIDEO_ID = "dQw4w9WgXcQ";

const json3Body = JSON.stringify({
  events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "Hello " }, { utf8: "world\n" }] },
    { tStartMs: 1000, dDurationMs: 500, segs: [{ utf8: "[music]" }] },
    { segs: [{ utf8: "   " }] },
  ],
});

function fakeFetch(calls: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof URL ? input.href : input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (url === "https://www.youtube.com/tv") {
      const headers = new Headers();
      headers.append("set-cookie", "VISITOR_INFO1_LIVE=abc; Path=/; HttpOnly");
      headers.append("set-cookie", "YSC=xyz; Path=/");
      return new Response('<html>ytcfg.set({"VISITOR_DATA":"visitor-token","STS":17975})</html>', {
        headers,
      });
    }
    if (url.includes("/youtubei/v1/player")) {
      const clientName = (
        JSON.parse(String(init?.body ?? "{}")) as {
          context?: { client?: { clientName?: string } };
        }
      ).context?.client?.clientName;
      if (clientName === "TVHTML5") {
        return Response.json({
          playabilityStatus: { status: "OK" },
          videoDetails: { title: "Some Title", author: "Some Author" },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=en&fmt=srv3`,
                  languageCode: "en",
                  name: { simpleText: "English" },
                },
                {
                  baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=en&kind=asr&fmt=srv3`,
                  languageCode: "en",
                  kind: "asr",
                  name: { simpleText: "English (auto-generated)" },
                },
                {
                  baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO_ID}&lang=de&fmt=srv3`,
                  languageCode: "de-DE",
                  name: { simpleText: "German" },
                },
              ],
            },
          },
        });
      }
      if (clientName === "ANDROID_VR") {
        return Response.json({
          playabilityStatus: { status: "OK" },
          videoDetails: {
            title: "Some Title",
            author: "Some Author",
            lengthSeconds: "213",
            viewCount: "1500000000",
          },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 251,
                mimeType: 'audio/webm; codecs="opus"',
                bitrate: 136000,
                url: "https://rr.example/videoplayback?itag=251&clen=3433755",
              },
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 130000,
                url: "https://rr.example/videoplayback?itag=140&clen=3000000",
              },
            ],
            formats: [],
          },
        });
      }
      return Response.json({
        playabilityStatus: { status: "OK" },
        videoDetails: { title: "Some Title" },
        streamingData: {
          formats: [
            {
              itag: 18,
              mimeType: "video/mp4",
              bitrate: 400000,
              url: "https://rr.example/videoplayback?itag=18",
            },
          ],
          adaptiveFormats: [],
        },
      });
    }
    if (url.includes("/api/timedtext")) {
      return new Response(json3Body);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("extractVideoId", () => {
  test("accepts bare IDs and common URL shapes", () => {
    expect(extractVideoId(VIDEO_ID)).toBe(VIDEO_ID);
    expect(extractVideoId(`https://www.youtube.com/watch?v=${VIDEO_ID}&t=5s`)).toBe(VIDEO_ID);
    expect(extractVideoId(`https://youtu.be/${VIDEO_ID}`)).toBe(VIDEO_ID);
    expect(extractVideoId(`https://www.youtube.com/shorts/${VIDEO_ID}`)).toBe(VIDEO_ID);
    expect(extractVideoId(`https://music.youtube.com/watch?v=${VIDEO_ID}`)).toBe(VIDEO_ID);
  });

  test("rejects junk", () => {
    expect(extractVideoId("https://example.com/nope")).toBeUndefined();
    expect(extractVideoId("short")).toBeUndefined();
    expect(extractVideoId("")).toBeUndefined();
  });
});

describe("pickTrack", () => {
  const tracks: CaptionTrack[] = [
    { baseUrl: "u-en-asr", languageCode: "en", kind: "asr" },
    { baseUrl: "u-en-manual", languageCode: "en" },
    { baseUrl: "u-de", languageCode: "de-DE" },
  ];

  test("prefers manual in the requested language", () => {
    expect(pickTrack(tracks, "en")?.baseUrl).toBe("u-en-manual");
    expect(pickTrack(tracks, "de")?.baseUrl).toBe("u-de");
  });

  test("honours kind restrictions", () => {
    expect(pickTrack(tracks, "en", "asr")?.baseUrl).toBe("u-en-asr");
    expect(pickTrack(tracks, "en", "manual")?.baseUrl).toBe("u-en-manual");
  });

  test("falls back across languages", () => {
    expect(pickTrack(tracks, "fr")?.baseUrl).toBe("u-en-manual");
  });
});

describe("parseJson3", () => {
  test("joins segments and skips empty events", () => {
    const segments = parseJson3(json3Body);
    expect(segments).toEqual([
      { startMs: 0, durationMs: 1000, text: "Hello world" },
      { startMs: 1000, durationMs: 500, text: "[music]" },
    ]);
    expect(segmentsToText(segments)).toBe("Hello world [music]");
  });
});

describe("fetchTranscript with stubbed fetch", () => {
  test("runs the TV session + player + timedtext flow", async () => {
    resetTvSessionForTests();
    const calls: string[] = [];
    const result = await fetchTranscript(VIDEO_ID, {}, fakeFetch(calls));
    expect(result.title).toBe("Some Title");
    expect(result.track).toEqual({ languageCode: "en", name: "English" });
    expect(result.availableTracks).toHaveLength(3);
    expect(segmentsToText(result.segments)).toBe("Hello world [music]");
    expect(calls.some((c) => c.startsWith("GET https://www.youtube.com/tv"))).toBe(true);
    expect(calls.some((c) => c.includes("fmt=json3"))).toBe(true);
    // Session is cached across calls within the isolate.
    const before = calls.length;
    await fetchTranscript(VIDEO_ID, { lang: "de" }, fakeFetch(calls));
    expect(calls.slice(before).some((c) => c.includes("youtube.com/tv"))).toBe(false);
  });

  test("blocked player responses do not prove captions are absent", async () => {
    resetTvSessionForTests();
    const normal = fakeFetch([]);
    const blocked = (async (input, init) =>
      String(input).includes("/player")
        ? Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } })
        : normal(input, init)) as typeof fetch;
    await expect(fetchTranscript(VIDEO_ID, {}, blocked)).rejects.toThrow("availability unknown");
  });

  test("recovers when a playable response temporarily omits tracks", async () => {
    resetTvSessionForTests();
    const normal = fakeFetch([]);
    let players = 0;
    const flaky = (async (input, init) =>
      String(input).includes("/player") && ++players === 1
        ? Response.json({ playabilityStatus: { status: "OK" } })
        : normal(input, init)) as typeof fetch;
    expect((await fetchTranscript(VIDEO_ID, {}, flaky)).segments.length).toBeGreaterThan(0);
    expect(players).toBe(2);
  });

  test("throws NoCaptionsError when the player has no tracks", async () => {
    resetTvSessionForTests();
    const emptyFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://www.youtube.com/tv") {
        return new Response('<html>{"VISITOR_DATA":"v","STS":17975}</html>');
      }
      if (url.includes("/youtubei/v1/player")) {
        return Response.json({ playabilityStatus: { status: "OK" }, videoDetails: {} });
      }
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
    await expect(fetchTranscript(VIDEO_ID, {}, emptyFetch)).rejects.toBeInstanceOf(NoCaptionsError);
  });
});

describe("fetchVideoInfo with stubbed fetch", () => {
  test("reports metadata and caption tracks from the TV client", async () => {
    resetTvSessionForTests();
    const calls: string[] = [];
    const info = await fetchVideoInfo(VIDEO_ID, fakeFetch(calls));
    expect(info.title).toBe("Some Title");
    expect(info.author).toBe("Some Author");
    expect(info.playability).toBe("OK");
    expect(info.captionTracks).toHaveLength(3);
    // One player request, and it is the TV client: no audio clients are asked.
    expect(calls.filter((c) => c.includes("/youtubei/v1/player"))).toHaveLength(1);
  });

  test("passes the playability reason through when YouTube blocks the video", async () => {
    resetTvSessionForTests();
    const base = fakeFetch([]);
    const blocked = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/youtubei/v1/player")) {
        return Response.json({
          playabilityStatus: {
            status: "LOGIN_REQUIRED",
            reason: "Sign in to confirm you\u2019re not a bot",
          },
        });
      }
      return base(input, init);
    }) as typeof fetch;
    const info = await fetchVideoInfo(VIDEO_ID, blocked);
    expect(info.playability).toBe("LOGIN_REQUIRED");
    expect(info.playabilityReason).toContain("not a bot");
    expect(info.captionTracks).toEqual([]);
  });
});
