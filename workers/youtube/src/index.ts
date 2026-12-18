import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  extractVideoId,
  fetchTranscript,
  fetchVideoInfo,
  NoCaptionsError,
  segmentsToSrt,
  segmentsToText,
  segmentsToVtt,
} from "./innertube";

import { egressFetch } from "./egress";
import type { Env } from "./env";
import { streamDeps } from "./runtime";
import { newExpiry, signedMediaUrl } from "./stream-signing";
import { pickAudio, pickVideo, resolveStreams, type Container } from "./streams";

export type { Env };

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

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

/** Audio and DASH need the media Worker; without it only transcripts and info work. */
const mediaConfigured = (env: Env) =>
  Boolean(env.YOUTUBE_MEDIA_BASE_URL && env.YOUTUBE_STREAM_SECRET);
const MEDIA_OFF = "Media streaming is not configured on this server.";

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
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
        const result = await fetchTranscript(id, { lang, kind }, egressFetch(env));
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
        const info = await fetchVideoInfo(id, egressFetch(env));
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
        "Get basic metadata for a YouTube video (title, author, duration, views, playability), and its caption tracks.",
      inputSchema: z.object({ ...videoRef }),
      annotations,
    },
    async ({ video_id, url }) => {
      try {
        const id = requireVideoId({ video_id, url });
        return ok(await fetchVideoInfo(id, egressFetch(env)));
      } catch {
        return fail("Could not fetch video info for this video.");
      }
    },
  );

  const container = z
    .enum(["mp4", "webm"])
    .default("mp4")
    .describe("mp4 = H.264 + AAC (most compatible), webm = VP9/AV1 + Opus.");

  server.registerTool(
    "youtube_get_audio_stream_url",
    {
      description:
        "Get a signed, expiring URL that streams the video's audio track (Range requests supported). Prefer youtube_get_transcript when only the spoken text is needed.",
      inputSchema: z.object({ ...videoRef, container }),
      annotations,
    },
    async ({ video_id, url, container }) => {
      if (!mediaConfigured(env)) return fail(MEDIA_OFF);
      try {
        const id = requireVideoId({ video_id, url });
        const set = await resolveStreams(id, streamDeps(env));
        const audio = pickAudio(set, container as Container);
        if (!audio) return fail("This video has no audio stream in that container.");
        const exp = newExpiry();
        return ok({
          videoId: id,
          streamUrl: await signedMediaUrl(env, id, `audio-${container}`, exp),
          expiresAt: new Date(exp * 1000).toISOString(),
          mimeType: audio.mimeType,
          bitrate: audio.bitrate,
          itag: audio.itag,
          contentLength: audio.contentLength,
        });
      } catch {
        return fail("Could not resolve an audio stream for this video.");
      }
    },
  );

  server.registerTool(
    "youtube_get_dash_manifest_url",
    {
      description:
        "Get a signed, expiring DASH manifest (MPD) and a browser-ready, iframe-embeddable playerUrl (dash.js) that join the best video stream up to max_height with the best audio stream. Open playerUrl in a browser tab, or play manifestUrl in mpv/VLC or save with `ffmpeg -i <manifestUrl> -c copy out.mkv`. The server does not mux; the player does.",
      inputSchema: z.object({
        ...videoRef,
        container,
        max_height: z
          .number()
          .int()
          .min(144)
          .max(4320)
          .default(1080)
          .describe("Highest video height in pixels, e.g. 720, 1080, 2160."),
      }),
      annotations,
    },
    async ({ video_id, url, container, max_height }) => {
      if (!mediaConfigured(env)) return fail(MEDIA_OFF);
      try {
        const id = requireVideoId({ video_id, url });
        const set = await resolveStreams(id, streamDeps(env));
        const video = pickVideo(set, container as Container, max_height);
        const audio = pickAudio(set, container as Container);
        if (!video || !audio) return fail("This video has no matching video and audio streams.");
        const exp = newExpiry();
        return ok({
          videoId: id,
          manifestUrl: await signedMediaUrl(env, id, `dash-${container}-${max_height}.mpd`, exp),
          playerUrl: await signedMediaUrl(env, id, `play-${container}-${max_height}.html`, exp),
          expiresAt: new Date(exp * 1000).toISOString(),
          durationSec: set.durationMs ? Math.round(set.durationMs / 1000) : undefined,
          video: {
            itag: video.itag,
            height: video.height,
            fps: video.fps,
            codecs: video.codecs,
            bitrate: video.bitrate,
          },
          audio: { itag: audio.itag, codecs: audio.codecs, bitrate: audio.bitrate },
        });
      } catch {
        return fail("Could not resolve DASH streams for this video.");
      }
    },
  );

  return server;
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
    if (pathname !== "/mcp") return reply(404, "not_found");
    if (!ctx?.access) return reply(401, "unauthorized");
    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
};
