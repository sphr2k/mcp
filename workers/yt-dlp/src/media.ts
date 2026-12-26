import { buildDashPlayerHtml, buildHlsPlayerHtml, buildHtmlPlayerHtml, buildMpd } from "./dash";
import { egressFetch } from "./egress";
import type { Env } from "./env";
import type { TrackRef } from "./formats";
import { isSafeUpstreamUrl, signResourceUrl, verifyResourceToken } from "./signing";

const baseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const PLAYER_CSP =
  "default-src 'none'; script-src 'unsafe-inline' https://cdn.dashjs.org https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'none'";

const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { ...baseHeaders, "Content-Type": "application/json" },
  });

export interface StreamPayload {
  url: string;
  headers?: Record<string, string>;
  mimeType: string;
}

export interface DashPayload {
  title?: string;
  durationSec?: number;
  video: TrackRef;
  audio: TrackRef;
}

export interface PlayerPayload {
  mode: "progressive" | "dash" | "hls";
  title?: string;
  isAudio?: boolean;
  /** Signed same-origin path or full URL? We pass the signed token/resource or full URL. */
  target: StreamPayload | DashPayload;
}

async function proxyUpstream(
  request: Request,
  payload: StreamPayload,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (!isSafeUpstreamUrl(payload.url)) return reply(400, "unsafe_upstream_url");
  const headers = new Headers(payload.headers ?? {});
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  const upstream = await fetchImpl(payload.url, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    redirect: "follow",
  });
  if (!upstream.ok && upstream.status !== 206) {
    return reply(
      upstream.status === 403 || upstream.status === 404 ? upstream.status : 502,
      "upstream_failed",
    );
  }

  const outHeaders = new Headers(baseHeaders);
  outHeaders.set("Content-Type", upstream.headers.get("Content-Type") || payload.mimeType);
  for (const h of ["Content-Length", "Content-Range", "Accept-Ranges"]) {
    const val = upstream.headers.get(h);
    if (val) outHeaders.set(h, val);
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

export async function rewriteM3u8(
  playlistText: string,
  baseUrl: string,
  headers: Record<string, string> | undefined,
  exp: number,
  env: Env,
): Promise<string> {
  const lines = playlistText.split(/\r?\n/);
  const out: string[] = [];
  const signTarget = async (rawUri: string, asPlaylist: boolean) => {
    const resolved = new URL(rawUri, baseUrl).toString();
    if (!isSafeUpstreamUrl(resolved)) throw new Error("unsafe_hls_uri");
    const resource = asPlaylist ? "playlist.m3u8" : "hls-seg";
    return signResourceUrl(
      env,
      resource,
      {
        url: resolved,
        headers,
        mimeType: asPlaylist ? "application/vnd.apple.mpegurl" : "video/mp2t",
      },
      exp,
    );
  };

  let nextIsStreamInf = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith("#")) {
      if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
        nextIsStreamInf = true;
        out.push(line);
        continue;
      }
      // Rewrite URI="..." attributes inside tags like #EXT-X-MAP, #EXT-X-KEY, #EXT-X-MEDIA
      const uriMatch = line.match(/URI="([^"]+)"/);
      if (uriMatch) {
        const isMediaPlaylist =
          trimmed.startsWith("#EXT-X-MEDIA:") || trimmed.startsWith("#EXT-X-I-FRAME-STREAM-INF:");
        const signed = await signTarget(uriMatch[1], isMediaPlaylist);
        out.push(line.replace(/URI="([^"]+)"/, `URI="${signed}"`));
        continue;
      }
      out.push(line);
      continue;
    }
    const asPlaylist = nextIsStreamInf || trimmed.split("?")[0].endsWith(".m3u8");
    nextIsStreamInf = false;
    out.push(await signTarget(trimmed, asPlaylist));
  }
  return out.join("\n");
}

export async function handleMediaRequest(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = egressFetch(env),
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return reply(405, "method_not_allowed");
  let url = new URL(request.url);
  let jpeg: string | undefined;
  const short = /^\/(s|p)\/([a-f0-9]{32})$/.exec(url.pathname);
  if (short) {
    const raw = await env.MEDIA_LINKS?.get(short[2]);
    if (!raw) return reply(404, "link_not_found");
    const links = JSON.parse(raw) as { stream: string; player?: string; jpeg?: string };
    const target = short[1] === "s" ? links.stream : links.player;
    if (!target) return reply(404, "link_not_found");
    jpeg = links.jpeg;
    // Resolve internally so the browser never follows a redirect to the long URL.
    // The usual HMAC and expiry checks also cover stale KV reads.
    url = new URL(target);
  }
  if (!url.pathname.startsWith("/m/")) return reply(404, "not_found");
  const resource = url.pathname.slice(3);
  const token = url.searchParams.get("t");
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");

  const mediaEnv: Env = {
    ...env,
    YTDLP_MEDIA_BASE_URL: env.YTDLP_MEDIA_BASE_URL || url.origin,
  };

  if (resource === "frame.jpg") {
    if (!(await verifyResourceToken(env.YTDLP_STREAM_SECRET, resource, token, exp, sig)))
      return reply(403, "invalid_signature");
    if (!jpeg) return reply(404, "not_found");
    const image = Uint8Array.from(atob(jpeg), (char) => char.charCodeAt(0));
    return new Response(request.method === "HEAD" ? null : image, {
      headers: {
        ...baseHeaders,
        "Content-Type": "image/jpeg",
        "Content-Length": String(image.length),
      },
    });
  }

  if (resource === "stream" || resource === "track" || resource === "hls-seg") {
    const payload = await verifyResourceToken<StreamPayload>(
      env.YTDLP_STREAM_SECRET,
      resource,
      token,
      exp,
      sig,
    );
    if (!payload) return reply(403, "invalid_signature");
    return proxyUpstream(request, payload, fetchImpl);
  }

  if (resource === "playlist.m3u8") {
    const payload = await verifyResourceToken<StreamPayload>(
      env.YTDLP_STREAM_SECRET,
      resource,
      token,
      exp,
      sig,
    );
    if (!payload) return reply(403, "invalid_signature");
    if (!isSafeUpstreamUrl(payload.url)) return reply(400, "unsafe_upstream_url");
    const upstream = await fetchImpl(payload.url, {
      headers: new Headers(payload.headers ?? {}),
      redirect: "follow",
    });
    if (!upstream.ok) return reply(502, "upstream_failed");
    const text = await upstream.text();
    const rewritten = await rewriteM3u8(
      text,
      upstream.url || payload.url,
      payload.headers,
      Number(exp),
      mediaEnv,
    );
    return new Response(request.method === "HEAD" ? null : rewritten, {
      status: 200,
      headers: { ...baseHeaders, "Content-Type": "application/vnd.apple.mpegurl" },
    });
  }

  if (resource === "dash.mpd") {
    const payload = await verifyResourceToken<DashPayload>(
      env.YTDLP_STREAM_SECRET,
      resource,
      token,
      exp,
      sig,
    );
    if (!payload) return reply(403, "invalid_signature");
    const expNum = Number(exp);
    const [videoUrl, audioUrl] = await Promise.all([
      signResourceUrl(
        mediaEnv,
        "track",
        {
          url: payload.video.url,
          headers: payload.video.headers,
          mimeType: payload.video.mimeType,
        },
        expNum,
      ),
      signResourceUrl(
        mediaEnv,
        "track",
        {
          url: payload.audio.url,
          headers: payload.audio.headers,
          mimeType: payload.audio.mimeType,
        },
        expNum,
      ),
    ]);
    const mpd = buildMpd({
      durationSec: payload.durationSec,
      video: payload.video,
      audio: payload.audio,
      videoUrl,
      audioUrl,
    });
    return new Response(request.method === "HEAD" ? null : mpd, {
      status: 200,
      headers: { ...baseHeaders, "Content-Type": "application/dash+xml" },
    });
  }

  if (resource === "play.html") {
    const payload = await verifyResourceToken<PlayerPayload>(
      env.YTDLP_STREAM_SECRET,
      resource,
      token,
      exp,
      sig,
    );
    if (!payload) return reply(403, "invalid_signature");
    const expNum = Number(exp);
    let html: string;
    if (payload.mode === "dash") {
      const mpdUrl = await signResourceUrl(mediaEnv, "dash.mpd", payload.target, expNum);
      html = buildDashPlayerHtml(mpdUrl, payload.title);
    } else if (payload.mode === "hls") {
      const playlistUrl = await signResourceUrl(mediaEnv, "playlist.m3u8", payload.target, expNum);
      html = buildHlsPlayerHtml(playlistUrl, Boolean(payload.isAudio), payload.title);
    } else {
      const streamUrl = await signResourceUrl(mediaEnv, "stream", payload.target, expNum);
      html = buildHtmlPlayerHtml(streamUrl, Boolean(payload.isAudio), payload.title);
    }
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": PLAYER_CSP,
      },
    });
  }

  return reply(404, "not_found");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleMediaRequest(request, env);
  },
};
