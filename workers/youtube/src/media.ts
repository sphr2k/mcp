// Media Worker: serves only signed /m/<video>/<resource> URLs. It has no Access
// ingress, so media players can fetch without a service token; the HMAC signature is
// the only check. The MCP Worker (index.ts) signs these URLs.
//
// Resources: audio-<mp4|webm>, dash-<mp4|webm>-<maxHeight>.mpd, play-<mp4|webm>-<maxHeight>.html, itag-<n>.
import { buildMpd, buildPlayerHtml } from "./dash";
import type { Env } from "./env";
import { MEDIA_USER_AGENT } from "./innertube";
import { streamDeps } from "./runtime";
import { signedMediaUrl, verifyMedia } from "./stream-signing";
import {
  forgetStreams,
  pickAudio,
  pickVideo,
  resolveStreams,
  type Container,
  type StreamDeps,
  type StreamFormat,
} from "./streams";

const UPSTREAM_CHUNK_BYTES = 8 * 1024 * 1024;

const baseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const PLAYER_CSP =
  "default-src 'none'; script-src 'unsafe-inline' https://cdn.dashjs.org; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'none'";
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { ...baseHeaders, "Content-Type": "application/json" },
  });

type Resource =
  | { kind: "audio"; container: Container }
  | { kind: "dash"; container: Container; maxHeight: number }
  | { kind: "player"; container: Container; maxHeight: number }
  | { kind: "itag"; itag: number };

function parseResource(resource: string): Resource | undefined {
  let m = resource.match(/^audio-(mp4|webm)$/);
  if (m) return { kind: "audio", container: m[1] as Container };
  m = resource.match(/^dash-(mp4|webm)-(\d{3,4})\.mpd$/);
  if (m) return { kind: "dash", container: m[1] as Container, maxHeight: Number(m[2]) };
  m = resource.match(/^play-(mp4|webm)-(\d{3,4})\.html$/);
  if (m) return { kind: "player", container: m[1] as Container, maxHeight: Number(m[2]) };
  m = resource.match(/^itag-(\d{1,4})$/);
  if (m) return { kind: "itag", itag: Number(m[1]) };
  return undefined;
}

/** Parse a single `bytes=a-b` range; undefined for none or an unsupported form. */
export function parseRange(
  header: string | null,
  total: number,
): { start: number; end: number } | undefined {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
  return start <= end && start < total ? { start, end } : undefined;
}

async function proxy(
  request: Request,
  format: StreamFormat,
  deps: StreamDeps,
  videoId: string,
): Promise<Response> {
  const total = format.contentLength as number;
  const contentType = format.mimeType.split(";")[0];
  const headers: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
  };
  if (request.method === "HEAD") {
    return new Response(null, { headers: { ...headers, "Content-Length": String(total) } });
  }
  const upstreamHeaders = (start: number, end: number) => ({
    "User-Agent": MEDIA_USER_AGENT,
    Range: `bytes=${start}-${end}`,
  });
  const rangeHeader = request.headers.get("range");
  const range = parseRange(rangeHeader, total);
  if (rangeHeader && !range) {
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${total}` },
    });
  }
  if (range) {
    const end = Math.min(range.end, range.start + UPSTREAM_CHUNK_BYTES - 1);
    const upstream = await deps.fetchFn(format.url, { headers: upstreamHeaders(range.start, end) });
    if (upstream.status === 206 && upstream.body) {
      return new Response(upstream.body, {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${range.start}-${end}/${total}`,
          "Content-Length": String(end - range.start + 1),
        },
      });
    }
    await forgetStreams(videoId, deps.store);
    throw new Error(`upstream range fetch failed: ${upstream.status}`);
  }

  // No Range: stream the whole file, one bounded upstream request at a time.
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= total) return controller.close();
      const end = Math.min(offset + UPSTREAM_CHUNK_BYTES - 1, total - 1);
      const res = await deps.fetchFn(format.url, { headers: upstreamHeaders(offset, end) });
      if (res.status !== 206) {
        await forgetStreams(videoId, deps.store);
        return controller.error(new Error(`upstream range fetch failed: ${res.status}`));
      }
      const chunk = new Uint8Array(await res.arrayBuffer());
      if (!chunk.byteLength) return controller.close();
      controller.enqueue(chunk);
      offset += chunk.byteLength;
    },
  });
  return new Response(stream, { headers: { ...headers, "Content-Length": String(total) } });
}

export async function handleMedia(request: Request, env: Env, deps: StreamDeps): Promise<Response> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/m\/([\w-]{11})\/([\w.-]+)$/);
  if (!match) return reply(404, "not_found");
  if (!["GET", "HEAD"].includes(request.method)) return reply(405, "method_not_allowed");
  const [, videoId, resource] = match;
  const exp = url.searchParams.get("exp") ?? "";
  if (!(await verifyMedia(env, videoId, resource, exp, url.searchParams.get("sig") ?? ""))) {
    return reply(401, "invalid_media_url");
  }
  const parsed = parseResource(resource);
  if (!parsed) return reply(404, "not_found");

  if (parsed.kind === "player") {
    // Point at the same-origin MPD so browser playback needs no CORS.
    const mpdUrl = await signedMediaUrl(
      { ...env, YOUTUBE_MEDIA_BASE_URL: url.origin },
      videoId,
      `dash-${parsed.container}-${parsed.maxHeight}.mpd`,
      Number(exp),
    );
    return new Response(request.method === "HEAD" ? null : buildPlayerHtml(mpdUrl), {
      headers: {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": PLAYER_CSP,
      },
    });
  }

  try {
    const set = await resolveStreams(videoId, deps);
    if (parsed.kind === "itag") {
      const format = set.formats.find((f) => f.itag === parsed.itag && f.contentLength);
      return format ? await proxy(request, format, deps, videoId) : reply(404, "format_not_found");
    }
    if (parsed.kind === "audio") {
      const format = pickAudio(set, parsed.container);
      return format ? await proxy(request, format, deps, videoId) : reply(404, "format_not_found");
    }
    const video = pickVideo(set, parsed.container, parsed.maxHeight);
    const audio = pickAudio(set, parsed.container);
    if (!video || !audio || !set.durationMs) return reply(404, "format_not_found");
    const expNum = Number(exp);
    const urls = new Map<number, string>();
    for (const format of [video, audio]) {
      // The manifest points back at this Worker: take the origin from the request, so the
      // media Worker needs no origin setting of its own.
      urls.set(
        format.itag,
        await signedMediaUrl(
          { ...env, YOUTUBE_MEDIA_BASE_URL: url.origin },
          videoId,
          `itag-${format.itag}`,
          expNum,
        ),
      );
    }
    const mpd = buildMpd({
      durationMs: set.durationMs,
      video,
      audio,
      urlFor: (format) => urls.get(format.itag) as string,
    });
    return new Response(request.method === "HEAD" ? null : mpd, {
      headers: { ...baseHeaders, "Content-Type": "application/dash+xml" },
    });
  } catch (error) {
    console.error("media request failed", error instanceof Error ? error.message : error);
    return reply(502, "stream_failed");
  }
}

// A short, public, long-lived video. The daily run resolves it from scratch: that
// caches the preprocessed player for the current YouTube player, so the first user
// request after a player change does not pay for the full parse. It also proves the
// whole path (egress, solver, googlevideo) and fails the run when any part breaks.
const WARM_VIDEO = "jNQXAC9IVRw";

export async function warmCache(deps: StreamDeps): Promise<void> {
  await forgetStreams(WARM_VIDEO, deps.store);
  const audio = pickAudio(await resolveStreams(WARM_VIDEO, deps), "mp4");
  if (!audio) throw new Error("warm-up video has no mp4 audio stream");
  const res = await deps.fetchFn(audio.url, {
    headers: { "User-Agent": MEDIA_USER_AGENT, Range: "bytes=0-1023" },
  });
  await res.arrayBuffer();
  if (res.status !== 206) throw new Error(`warm-up range request failed: ${res.status}`);
}

export default {
  fetch: (request: Request, env: Env) => handleMedia(request, env, streamDeps(env)),
  scheduled: (_controller: unknown, env: Env) => warmCache(streamDeps(env)),
};
