import { registerDetails } from "./details";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { egressFetch } from "./egress";
import type { Env } from "./env";
import { registerFrames, type FramesResult, type ReadFramesFn } from "./frames";
import { pickMediaPlan, type ContainerPref, type MediaMode, type ResolvedInfo } from "./formats";
import type { DashPayload, PlayerPayload, StreamPayload } from "./media";
import { isSafeUpstreamUrl, newExpiry, signResourceUrl } from "./signing";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

const mediaConfigured = (env: Env) => Boolean(env.YTDLP_MEDIA_BASE_URL && env.YTDLP_STREAM_SECRET);

function ok(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

export type ResolveMediaFn = (url: string) => Promise<ResolvedInfo>;

async function callContainer<T>(
  ns: DurableObjectNamespace | undefined,
  path: string,
  request: object,
): Promise<T> {
  if (!ns) throw new Error("YTDLP_CONTAINER binding is not configured.");
  const id = ns.idFromName("default");
  const stub = ns.get(id);
  const res = await stub.fetch("http://container" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok && /sign in to confirm you.re not a bot/i.test(body.error ?? "")) {
    throw new Error("YouTube temporarily refused automated access. Try again later.");
  }
  if (!res.ok) throw new Error(body.error || `Container request failed (${res.status})`);
  return body;
}

export const resolveViaContainer = (ns: DurableObjectNamespace | undefined, url: string) =>
  callContainer<ResolvedInfo>(ns, "/resolve", { url });

export const readFramesViaContainer = (
  ns: DurableObjectNamespace | undefined,
  request: Parameters<ReadFramesFn>[0],
) => callContainer<FramesResult>(ns, "/frames", request);

async function shortLinks(env: Env, exp: number, signed: Promise<string>[]) {
  if (!env.MEDIA_LINKS || !env.YTDLP_MEDIA_BASE_URL) throw new Error("Link storage unavailable.");
  const [stream, player] = await Promise.all(signed);
  const id = crypto.randomUUID().replaceAll("-", "");
  const origin = new URL(env.YTDLP_MEDIA_BASE_URL).origin;
  await env.MEDIA_LINKS.put(id, JSON.stringify({ stream, player }), { expiration: exp });
  return [origin + "/s/" + id, origin + "/p/" + id];
}

export function createServer(env: Env, resolveMedia?: ResolveMediaFn, readFrames?: ReadFramesFn) {
  const server = new McpServer({
    name: "media",
    title: "Media",
    version: "0.1.0",
  });

  const resolver: ResolveMediaFn =
    resolveMedia ?? ((url) => resolveViaContainer(env.YTDLP_CONTAINER, url));

  registerDetails(server, resolver, egressFetch(env));
  registerFrames(
    server,
    env,
    resolver,
    readFrames ?? ((request) => readFramesViaContainer(env.YTDLP_CONTAINER, request)),
  );
  server.registerTool(
    "media_get_stream",
    {
      description:
        "Resolve a media URL via yt-dlp (supports YouTube, X/Twitter, Vimeo, TikTok, and 1000+ sites) and return signed, expiring playback/download URLs plus an embeddable playerUrl (HTML5, HLS, or DASH with dash.js + MPD).",
      inputSchema: z.object({
        url: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe("Public media page URL supported by yt-dlp."),
        mode: z
          .enum(["video", "audio"])
          .default("video")
          .describe("Return video+audio ('video') or audio-only ('audio')."),
        max_height: z
          .number()
          .int()
          .min(144)
          .max(4320)
          .default(1080)
          .describe("Maximum video height in pixels for video mode (e.g. 720, 1080, 2160)."),
        container: z
          .enum(["mp4", "webm"])
          .default("mp4")
          .describe("Preferred media container when multiple formats exist."),
      }),
      annotations,
    },
    async ({ url, mode, max_height, container }) => {
      if (!mediaConfigured(env)) return fail("Media streaming is not configured on this server.");
      if (!isSafeUpstreamUrl(url)) return fail("A valid public http(s) URL is required.");

      let info: ResolvedInfo;
      try {
        info = await resolver(url);
      } catch (err) {
        return fail(err instanceof Error ? err.message : "Failed to resolve media URL.");
      }

      try {
        const plan = pickMediaPlan(info, {
          mode: mode as MediaMode,
          maxHeight: max_height,
          container: container as ContainerPref,
        });
        const exp = newExpiry();
        const expiresAt = new Date(exp * 1000).toISOString();

        if (plan.kind === "dash") {
          const dashPayload: DashPayload = {
            title: plan.title,
            durationSec: plan.durationSec,
            video: plan.video,
            audio: plan.audio,
          };
          const playerPayload: PlayerPayload = {
            mode: "dash",
            title: plan.title,
            target: dashPayload,
          };
          const [manifestUrl, playerUrl] = await shortLinks(env, exp, [
            signResourceUrl(env, "dash.mpd", dashPayload, exp),
            signResourceUrl(env, "play.html", playerPayload, exp),
          ]);
          return ok({
            kind: "dash",
            id: plan.id,
            title: plan.title,
            extractor: plan.extractor,
            durationSec: plan.durationSec,
            manifestUrl,
            playerUrl,
            expiresAt,
            video: {
              formatId: plan.video.formatId,
              height: plan.video.height,
              fps: plan.video.fps,
              codecs: plan.video.codecs,
              bitrate: plan.video.bitrate,
            },
            audio: {
              formatId: plan.audio.formatId,
              codecs: plan.audio.codecs,
              bitrate: plan.audio.bitrate,
            },
          });
        }

        if (plan.kind === "hls") {
          const streamPayload: StreamPayload = {
            url: plan.track.url,
            headers: plan.track.headers,
            mimeType: "application/vnd.apple.mpegurl",
          };
          const playerPayload: PlayerPayload = {
            mode: "hls",
            title: plan.title,
            isAudio: plan.isAudioOnly,
            target: streamPayload,
          };
          const [streamUrl, playerUrl] = await shortLinks(env, exp, [
            signResourceUrl(env, "playlist.m3u8", streamPayload, exp),
            signResourceUrl(env, "play.html", playerPayload, exp),
          ]);
          return ok({
            kind: "hls",
            id: plan.id,
            title: plan.title,
            extractor: plan.extractor,
            durationSec: plan.durationSec,
            streamUrl,
            playerUrl,
            expiresAt,
            format: {
              formatId: plan.track.formatId,
              ext: plan.track.ext,
              codecs: plan.track.codecs,
              bitrate: plan.track.bitrate,
              height: plan.track.height,
            },
          });
        }

        // Progressive direct stream
        const streamPayload: StreamPayload = {
          url: plan.track.url,
          headers: plan.track.headers,
          mimeType: plan.track.mimeType,
        };
        const playerPayload: PlayerPayload = {
          mode: "progressive",
          title: plan.title,
          isAudio: mode === "audio",
          target: streamPayload,
        };
        const [streamUrl, playerUrl] = await shortLinks(env, exp, [
          signResourceUrl(env, "stream", streamPayload, exp),
          signResourceUrl(env, "play.html", playerPayload, exp),
        ]);
        return ok({
          kind: "progressive",
          id: plan.id,
          title: plan.title,
          extractor: plan.extractor,
          durationSec: plan.durationSec,
          streamUrl,
          playerUrl,
          expiresAt,
          format: {
            formatId: plan.track.formatId,
            ext: plan.track.ext,
            mimeType: plan.track.mimeType,
            codecs: plan.track.codecs,
            bitrate: plan.track.bitrate,
            height: plan.track.height,
            filesize: plan.track.filesize,
          },
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : "Could not select a playable stream.");
      }
    },
  );

  return server;
}
