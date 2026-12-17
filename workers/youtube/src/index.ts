import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  extractVideoId,
  fetchTranscript,
  fetchVideoInfo,
  NoCaptionsError,
  resolveAudio,
  segmentsToSrt,
  segmentsToText,
  segmentsToVtt,
  streamAudio,
} from "./innertube";

export interface Env {
  YOUTUBE_STREAM_SECRET?: string;
  YOUTUBE_ALLOW_UNSIGNED_STREAMS?: string;
  YOUTUBE_PUBLIC_BASE_URL?: string;
}

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const STREAM_TTL_SECONDS = 3600;

const videoRef = {
  video_id: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("YouTube video ID (11 characters)."),
  url: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe("YouTube watch/shorts/live/youtu.be URL. Ignored when video_id is set."),
};

function requireVideoId(input: { video_id?: string; url?: string }): string {
  const id = extractVideoId(input.video_id ?? input.url ?? "");
  if (!id) throw new Error("A valid YouTube video_id or url is required.");
  return id;
}

function ok(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function streamSecret(env: Env): string | undefined {
  if (env.YOUTUBE_STREAM_SECRET) return env.YOUTUBE_STREAM_SECRET;
  return env.YOUTUBE_ALLOW_UNSIGNED_STREAMS === "1" ? "unsigned-dev-secret" : undefined;
}

export async function signStreamUrl(
  env: Env,
  baseUrl: string,
  videoId: string,
): Promise<{ streamUrl: string; expiresAt: string }> {
  const secret = streamSecret(env);
  if (secret === undefined) throw new Error("YOUTUBE_STREAM_SECRET is not configured.");
  const exp = Math.floor(Date.now() / 1000) + STREAM_TTL_SECONDS;
  const sig = await hmacHex(secret, `${videoId}.${exp}`);
  const streamUrl = `${baseUrl.replace(/\/$/, "")}/stream/${videoId}?exp=${exp}&sig=${sig}`;
  return { streamUrl, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function verifyStream(
  env: Env,
  videoId: string,
  exp: string,
  sig: string,
): Promise<boolean> {
  const secret = streamSecret(env);
  if (secret === undefined) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacHex(secret, `${videoId}.${expNum}`);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

export function createServer(env: Env) {
  const server = new McpServer({
    name: "youtube",
    title: "YouTube",
    version: "0.1.0",
  });

  server.registerTool(
    "youtube_get_transcript",
    {
      description:
        "Get the transcript (caption text with timings) for a YouTube video. Prefers a manual track in the requested language, falls back to auto-generated (ASR) captions and then to any available track. Errors when the video has no captions at all; the available tracks are listed in that case.",
      inputSchema: z.object({
        ...videoRef,
        lang: z
          .string()
          .trim()
          .min(2)
          .max(35)
          .default("en")
          .describe("Caption language to prefer, e.g. en, de, de-DE, ko."),
        kind: z
          .enum(["any", "manual", "asr"])
          .default("any")
          .describe("Restrict to manual captions, ASR captions, or either."),
        format: z
          .enum(["text", "segments", "srt", "vtt"])
          .default("text")
          .describe("Output format: plain text, timed segments, SRT, or WebVTT."),
      }),
      annotations,
    },
    async ({ video_id, url, lang, kind, format }) => {
      try {
        const id = requireVideoId({ video_id, url });
        const result = await fetchTranscript(id, { lang, kind });
        const base = {
          videoId: result.videoId,
          title: result.title,
          track: result.track,
          availableTracks: result.availableTracks,
        };
        if (format === "segments") return ok({ ...base, segments: result.segments });
        if (format === "srt") return ok({ ...base, srt: segmentsToSrt(result.segments) });
        if (format === "vtt") return ok({ ...base, vtt: segmentsToVtt(result.segments) });
        return ok({ ...base, text: segmentsToText(result.segments) });
      } catch (error) {
        if (error instanceof NoCaptionsError) {
          return fail(`${error.message} Available tracks: ${JSON.stringify(error.tracks)}`);
        }
        return fail("Could not fetch the transcript for this video.");
      }
    },
  );

  server.registerTool(
    "youtube_list_caption_tracks",
    {
      description:
        "List the caption tracks (manual and auto-generated) available for a YouTube video without downloading the transcript text.",
      inputSchema: z.object({ ...videoRef }),
      annotations,
    },
    async ({ video_id, url }) => {
      try {
        const id = requireVideoId({ video_id, url });
        const info = await fetchVideoInfo(id);
        return ok({ videoId: id, title: info.title, captionTracks: info.captionTracks });
      } catch {
        return fail("Could not list caption tracks for this video.");
      }
    },
  );

  server.registerTool(
    "youtube_get_info",
    {
      description:
        "Get basic metadata for a YouTube video (title, author, duration, views, playability), its caption tracks, and the audio formats that can be streamed through youtube_get_audio_stream_url. Format URLs are not included.",
      inputSchema: z.object({ ...videoRef }),
      annotations,
    },
    async ({ video_id, url }) => {
      try {
        const id = requireVideoId({ video_id, url });
        return ok(await fetchVideoInfo(id));
      } catch {
        return fail("Could not fetch video info for this video.");
      }
    },
  );

  server.registerTool(
    "youtube_get_audio_stream_url",
    {
      description:
        "Get a signed, expiring URL that streams the video's audio track. The Worker proxies the bytes (upstream Range-chunked) because YouTube throttles plain downloads of the underlying media URLs. Prefer youtube_get_transcript when only the spoken text is needed.",
      inputSchema: z.object({
        ...videoRef,
        base_url: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe("Override the public base URL used to build the stream URL."),
      }),
      annotations,
    },
    async ({ video_id, url, base_url }, extra) => {
      try {
        const id = requireVideoId({ video_id, url });
        const audio = await resolveAudio(id);
        const origin =
          base_url ??
          env.YOUTUBE_PUBLIC_BASE_URL ??
          requestOrigin(extra) ??
          "http://localhost:8787";
        const { streamUrl, expiresAt } = await signStreamUrl(env, origin, id);
        return ok({
          videoId: id,
          streamUrl,
          expiresAt,
          mimeType: audio.mimeType,
          bitrate: audio.bitrate,
          itag: audio.itag,
          source: audio.kind === "adaptive" ? "vr-adaptive" : "muxed",
          contentLength: audio.contentLength,
        });
      } catch {
        return fail("Could not resolve an audio stream for this video.");
      }
    },
  );

  return server;
}

type ToolExtra = { requestInfo?: { url?: string } };

function requestOrigin(extra: unknown): string | undefined {
  const url = (extra as ToolExtra | undefined)?.requestInfo?.url;
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

const jsonHeaders = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: jsonHeaders });

export default {
  async fetch(request: Request, env: Env, ctx: Parameters<ReturnType<typeof createMcpHandler>>[2]) {
    const { pathname } = new URL(request.url);

    // Signed capability URL for media players, which cannot present the
    // Access service token that /mcp requires.
    const streamMatch = pathname.match(/^\/stream\/([\w-]{11})$/);
    if (streamMatch) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return reply(405, "method_not_allowed");
      }
      const videoId = streamMatch[1];
      const params = new URL(request.url).searchParams;
      const exp = params.get("exp") ?? "";
      const sig = params.get("sig") ?? "";
      if (!(await verifyStream(env, videoId, exp, sig))) return reply(401, "invalid_stream_url");
      try {
        return await streamAudio(videoId, {
          rangeHeader: request.headers.get("range"),
          headOnly: request.method === "HEAD",
        });
      } catch {
        return reply(502, "stream_failed");
      }
    }

    if (pathname !== "/mcp") return reply(404, "not_found");
    if (!ctx?.access) return reply(401, "unauthorized");
    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
};
