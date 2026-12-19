import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { egressFetch } from "../../youtube/src/egress";
import {
  extractVideoId,
  fetchVideoInfo,
  fetchTranscript,
  NoCaptionsError,
  pickTrack,
  parseJson3,
  segmentsToText,
  segmentsToVtt,
  segmentsToSrt,
  type TranscriptResult,
} from "../../youtube/src/innertube";
import type { Env } from "./env";
import type { ResolveMediaFn } from "./server";
import { isSafeUpstreamUrl } from "./signing";

const url = z.string().trim().max(2000).refine(isSafeUpstreamUrl);
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const ok = (data: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  structuredContent: { ...data },
});
const fail = (text: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

function youtube(input: string) {
  const host = new URL(input).hostname;
  if (/^(?:(?:www|m|music)\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(host))
    return extractVideoId(input);
}

function parseCues(body: string) {
  const ms = (ts: string) =>
    Math.round(
      ts
        .replace(",", ".")
        .split(":")
        .reduce((n, x) => 60 * n + Number(x), 0) * 1000,
    );
  return body
    .replace(/\r/g, "")
    .split(/\n\n+/)
    .flatMap((block) => {
      const cue = block.match(/^(\d[\d:]*[.,]\d+)\s+-->\s+(\d[\d:]*[.,]\d+)[^\n]*\n([\s\S]+)/m);
      if (!cue) return [];
      const startMs = ms(cue[1]);
      return [
        { startMs, durationMs: ms(cue[2]) - startMs, text: cue[3].replace(/<[^>]*>/g, "").trim() },
      ];
    });
}

export function registerDetails(server: McpServer, resolve: ResolveMediaFn, env: Env) {
  const upstream = egressFetch(env);
  server.registerTool(
    "media_get_info",
    {
      description: "Get media metadata and available caption languages for a public URL.",
      inputSchema: z.object({ url }),
      annotations,
    },
    async ({ url }) => {
      const id = youtube(url);
      if (id) {
        const info = await fetchVideoInfo(id, upstream).catch(() => null);
        if (info?.title) return ok(info);
        // TV responses can contain duration and captions but omit display metadata.
        if (info?.playability === "OK") {
          try {
            const params = new URLSearchParams({
              url: "https://www.youtube.com/watch?v=" + id,
              format: "json",
            });
            const res = await upstream("https://www.youtube.com/oembed?" + params, {
              signal: AbortSignal.timeout(5000),
            });
            if (res.ok) {
              const data = (await res.json()) as { title?: string; author_name?: string };
              if (data.title)
                return ok({ ...info, title: data.title, author: info.author ?? data.author_name });
            }
          } catch {
            // Continue with the generic resolver.
          }
        }
      }
      try {
        const {
          id,
          title,
          author,
          duration,
          viewCount,
          extractor,
          captionTracks = [],
        } = await resolve(url);
        return ok({
          id,
          title,
          author,
          durationSec: duration,
          viewCount,
          extractor,
          captionTracks: captionTracks.map(({ languageCode, kind }) => ({ languageCode, kind })),
        });
      } catch {
        return fail("Could not retrieve media information.");
      }
    },
  );

  async function transcript(
    input: string,
    lang: string,
    kind: "any" | "manual" | "asr",
  ): Promise<TranscriptResult> {
    const id = youtube(input);
    if (id) {
      try {
        const result = await fetchTranscript(id, { lang, kind }, upstream);
        if (result.segments.length) return result;
      } catch (error) {
        if (error instanceof NoCaptionsError) throw error;
      }
    }
    const info = await resolve(input);
    const tracks = info.captionTracks ?? [];
    const availableTracks = tracks.map(({ languageCode, kind }) => ({ languageCode, kind }));
    const track = pickTrack(tracks, lang, kind);
    if (!track) throw new NoCaptionsError(info.id ?? "unknown", availableTracks);
    if (!isSafeUpstreamUrl(track.baseUrl)) throw new Error();
    const res = await fetch(track.baseUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error();
    const text = await res.text();
    const ext = tracks.find((t) => t === track)?.ext;
    const segments = ext === "json3" ? parseJson3(text) : parseCues(text);
    if (!segments.length) throw new Error();
    return {
      videoId: info.id ?? input,
      title: info.title ?? undefined,
      track: { languageCode: track.languageCode, kind: track.kind },
      availableTracks,
      segments,
    };
  }
  server.registerTool(
    "media_get_transcript",
    {
      description:
        "Read existing captions, preferring the requested language. Includes available tracks. No speech recognition.",
      inputSchema: z.object({
        url,
        lang: z.string().min(2).max(35).default("en"),
        kind: z.enum(["any", "manual", "asr"]).default("any"),
        format: z.enum(["text", "segments", "srt", "vtt"]).default("text"),
      }),
      annotations,
    },
    async ({ url, lang, kind, format }) => {
      try {
        const { segments, ...base } = await transcript(url, lang, kind);
        if (format === "segments") return ok({ ...base, segments });
        return ok({
          ...base,
          [format]: { text: segmentsToText, srt: segmentsToSrt, vtt: segmentsToVtt }[format](
            segments,
          ),
        });
      } catch (error) {
        if (error instanceof NoCaptionsError)
          return fail("No captions available. Available tracks: " + JSON.stringify(error.tracks));
        return fail("Could not retrieve captions.");
      }
    },
  );
}
