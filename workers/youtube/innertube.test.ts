import { describe, expect, test } from "bun:test";
import {
  extractVideoId,
  fetchTranscript,
  fetchVideoInfo,
  NoCaptionsError,
  parseJson3,
  parseRangeHeader,
  pickTrack,
  resetResolveCacheForTests,
  resetTvSessionForTests,
  segmentsToText,
  streamAudio,
  type CaptionTrack,
} from "./src/innertube";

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

describe("parseRangeHeader", () => {
  const total = 1000;
  test("parses closed, open-ended, and suffix ranges", () => {
    expect(parseRangeHeader("bytes=100-199", total)).toEqual({ start: 100, end: 199 });
    expect(parseRangeHeader("bytes=900-", total)).toEqual({ start: 900, end: 999 });
    expect(parseRangeHeader("bytes=-100", total)).toEqual({ start: 900, end: 999 });
    expect(parseRangeHeader("bytes=0-99999", total)).toEqual({ start: 0, end: 999 });
  });

  test("rejects absent, multi, malformed, and out-of-total ranges", () => {
    expect(parseRangeHeader(null, total)).toBeUndefined();
    expect(parseRangeHeader("bytes=0-99,200-299", total)).toBeUndefined();
    expect(parseRangeHeader("bytes=abc", total)).toBeUndefined();
    expect(parseRangeHeader("bytes=1000-1001", total)).toBeUndefined();
    expect(parseRangeHeader("bytes=0-", undefined)).toBeUndefined();
  });
});

describe("streamAudio range passthrough", () => {
  const total = 3000;
  const payload = new Uint8Array(total).map((_, i) => i % 251);

  function stubFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof URL ? input.href : input);
      if (url === "https://www.youtube.com/tv") {
        return new Response('<html>{"VISITOR_DATA":"v","STS":17975}</html>');
      }
      if (url.includes("/youtubei/v1/player")) {
        return Response.json({
          playabilityStatus: { status: "OK" },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 251,
                mimeType: "audio/webm",
                bitrate: 136000,
                url: `https://rr.example/videoplayback?itag=251&clen=${total}`,
              },
            ],
            formats: [],
          },
        });
      }
      if (url.startsWith("https://rr.example/")) {
        const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
        const m = range.match(/bytes=(\d+)-(\d+)/);
        if (!m) return new Response("no range", { status: 400 });
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": String(slice.byteLength),
          },
        });
      }
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
  }

  test("passes a single bounded range through with 206 headers", async () => {
    resetTvSessionForTests();
    resetResolveCacheForTests();
    const res = await streamAudio(VIDEO_ID, { rangeHeader: "bytes=1000-1999" }, stubFetch());
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 1000-1999/${total}`);
    const body = await res.arrayBuffer();
    expect(body.byteLength).toBe(1000);
    expect(new Uint8Array(body)[0]).toBe(1000 % 251);
  });

  test("HEAD returns length and mime without a body", async () => {
    resetResolveCacheForTests();
    const res = await streamAudio(VIDEO_ID, { headOnly: true }, stubFetch());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(total));
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(await res.text()).toBe("");
  });
});

describe("fetchVideoInfo with stubbed fetch", () => {
  test("merges VR adaptive audio and Android muxed formats", async () => {
    resetTvSessionForTests();
    const info = await fetchVideoInfo(VIDEO_ID, fakeFetch([]));
    expect(info.title).toBe("Some Title");
    expect(info.durationSec).toBe(213);
    expect(info.audioFormats).toContainEqual(
      expect.objectContaining({ itag: 251, kind: "adaptive", hasDirectUrl: true }),
    );
    expect(info.audioFormats).toContainEqual(
      expect.objectContaining({ itag: 18, kind: "muxed", hasDirectUrl: true }),
    );
  });
});
