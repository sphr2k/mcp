// Minimal hand-rolled InnerTube client for the two shapes this Worker needs:
//
// - Transcripts: a TVHTML5 (Samsung) player request. Its caption track URLs
//   are fetchable with a plain GET, unlike the URLs issued to WEB/ANDROID/
//   ANDROID_VR clients, which answer with an empty 200 outside their apps.
//   The TV session needs cookies + visitorData scraped from
//   https://www.youtube.com/tv and the player `signatureTimestamp` (sts).
// - Audio formats: ANDROID_VR 1.60.19 issues plain (non-ciphered) URLs that
//   serve Range requests at full speed but throttle plain GETs to ~32 KB/s.
//   Newer VR/IOS/TV clients issue SABR-bound URLs (403 past ~1 MB), so older
//   client versions are pinned deliberately. ANDROID serves one classic
//   muxed format (itag 18) that tolerates plain GETs at full speed.
//
// Ciphered formats are not deciphered (no JS evaluation on Workers); such
// entries are skipped.

const API_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";

export type FetchFn = typeof fetch;

export interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string;
  name?: string;
}

export interface TranscriptSegment {
  startMs: number;
  durationMs: number;
  text: string;
}

interface RawFormat {
  itag?: number;
  url?: string;
  signatureCipher?: string;
  mimeType?: string;
  bitrate?: number;
}

interface PlayerResponse {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: {
    title?: string;
    author?: string;
    channelId?: string;
    lengthSeconds?: string;
    viewCount?: string;
    isLive?: boolean;
    shortDescription?: string;
  };
  streamingData?: { formats?: RawFormat[]; adaptiveFormats?: RawFormat[] };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: {
        baseUrl?: string;
        languageCode?: string;
        kind?: string;
        name?: { simpleText?: string; runs?: { text?: string }[] };
      }[];
    };
  };
}

export interface AudioFormatInfo {
  itag: number;
  mimeType: string;
  bitrate: number;
  kind: "adaptive" | "muxed";
  hasDirectUrl: boolean;
}

export interface ResolvedAudio {
  url: string;
  mimeType: string;
  bitrate: number;
  itag: number;
  kind: "adaptive" | "muxed";
  contentLength?: number;
}

export interface VideoInfo {
  id: string;
  title?: string;
  author?: string;
  channelId?: string;
  durationSec?: number;
  viewCount?: number;
  isLive?: boolean;
  playability?: string;
  playabilityReason?: string;
  captionTracks: { languageCode: string; kind?: string; name?: string }[];
  audioFormats: AudioFormatInfo[];
}

const TV_UA =
  "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1";

interface ClientConfig {
  clientName: string;
  clientVersion: string;
  clientNameId: string;
  userAgent: string;
  extra: Record<string, string>;
  origin?: string;
}

const CLIENTS = {
  tvSamsung: {
    clientName: "TVHTML5",
    clientVersion: "5.20260707",
    clientNameId: "7",
    userAgent: TV_UA,
    extra: {
      deviceMake: "Samsung",
      deviceModel: "UKS9800",
      osName: "Tizen",
      osVersion: "2.4.0",
    },
    origin: "https://www.youtube.com/tv",
  },
  androidVr: {
    clientName: "ANDROID_VR",
    clientVersion: "1.60.19",
    clientNameId: "28",
    userAgent: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; GB) gzip",
    extra: {
      deviceMake: "Oculus",
      deviceModel: "Quest 3",
      osName: "Android",
      osVersion: "12",
      androidSdkVersion: "32",
    },
  },
  android: {
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    clientNameId: "3",
    userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    extra: { osName: "Android", osVersion: "14", androidSdkVersion: "34" },
  },
} satisfies Record<string, ClientConfig>;

type ClientKind = keyof typeof CLIENTS;

interface TvSession {
  cookieHeader: string;
  visitorData?: string;
  sts?: number;
}

let sessionPromise: Promise<TvSession> | undefined;

async function fetchSignatureTimestamp(fetchFn: FetchFn): Promise<number | undefined> {
  const iframeJs = await (await fetchFn("https://www.youtube.com/iframe_api")).text();
  const playerId = iframeJs.match(/player\\\/([^\\]+)\\\//)?.[1];
  if (!playerId) return undefined;
  const baseJs = await (
    await fetchFn(`https://www.youtube.com/s/player/${playerId}/player_es6.vflset/en_US/base.js`)
  ).text();
  const match = baseJs.match(/(?:signatureTimestamp|sts)\s*:\s*(\d{5,8})/);
  return match ? Number(match[1]) : undefined;
}

async function loadTvSession(fetchFn: FetchFn): Promise<TvSession> {
  const res = await fetchFn("https://www.youtube.com/tv", {
    headers: { "User-Agent": TV_UA, "Accept-Language": "en-us,en;q=0.5" },
    redirect: "follow",
  });
  const html = await res.text();
  const cookieHeader = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const visitorData =
    html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] ?? html.match(/visitorData":"([^"]+)"/)?.[1];
  let sts = Number(html.match(/"STS":(\d{5,8})/)?.[1] ?? NaN);
  if (!Number.isFinite(sts)) sts = (await fetchSignatureTimestamp(fetchFn)) ?? NaN;
  return {
    cookieHeader,
    visitorData,
    ...(Number.isFinite(sts) ? { sts } : {}),
  };
}

function getTvSession(fetchFn: FetchFn): Promise<TvSession> {
  sessionPromise ??= loadTvSession(fetchFn).catch((error: unknown) => {
    sessionPromise = undefined;
    throw error;
  });
  return sessionPromise;
}

/** Test hook: forget the cached TV session. */
export function resetTvSessionForTests(): void {
  sessionPromise = undefined;
}

async function postPlayer(
  clientKind: ClientKind,
  videoId: string,
  fetchFn: FetchFn,
): Promise<PlayerResponse> {
  const client = CLIENTS[clientKind];
  const session = await getTvSession(fetchFn);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": client.userAgent,
    "X-YouTube-Client-Name": client.clientNameId,
    "X-YouTube-Client-Version": client.clientVersion,
    "X-Goog-Api-Key": API_KEY,
    "Accept-Language": "en-us,en;q=0.5",
    ...(client.origin ? { Origin: client.origin, Referer: `${client.origin}/` } : {}),
    ...(session.visitorData ? { "X-Goog-Visitor-Id": session.visitorData } : {}),
    ...(session.cookieHeader ? { Cookie: session.cookieHeader } : {}),
  };
  const body = {
    context: {
      client: {
        ...client.extra,
        clientName: client.clientName,
        clientVersion: client.clientVersion,
        hl: "en",
        gl: "US",
        utcOffsetMinutes: -60,
        ...(session.visitorData ? { visitorData: session.visitorData } : {}),
      },
      user: {},
      request: { useSsl: true },
    },
    videoId,
    playbackContext: {
      contentPlaybackContext: {
        ...(session.sts ? { signatureTimestamp: session.sts } : {}),
        html5Preference: "HTML5_PREF_WANTS",
        vis: 0,
        splay: false,
        lactMilliseconds: "-1",
      },
    },
    racyCheckOk: true,
    contentCheckOk: true,
  };
  const res = await fetchFn(PLAYER_URL, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`player request failed: ${res.status}`);
  return (await res.json()) as PlayerResponse;
}

function captionTracksOf(player: PlayerResponse): CaptionTrack[] {
  const raw = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  return raw
    .filter((t) => t.baseUrl && t.languageCode)
    .map((t) => ({
      baseUrl: t.baseUrl as string,
      languageCode: t.languageCode as string,
      ...(t.kind ? { kind: t.kind } : {}),
      name: t.name?.simpleText ?? t.name?.runs?.map((r) => r.text ?? "").join(""),
    }));
}

/**
 * Pick a caption track. Preference: exact language (manual before ASR when
 * kind=any), then language prefix, then any manual track, then any ASR track.
 */
export function pickTrack(
  tracks: CaptionTrack[],
  lang = "en",
  kind: "any" | "manual" | "asr" = "any",
): CaptionTrack | undefined {
  const wantAsr = kind === "asr";
  const pools = wantAsr
    ? [tracks.filter((t) => t.kind === "asr"), tracks]
    : kind === "manual"
      ? [tracks.filter((t) => t.kind !== "asr"), tracks]
      : [
          tracks.filter((t) => t.languageCode === lang && t.kind !== "asr"),
          tracks.filter((t) => t.languageCode === lang),
          tracks.filter((t) => t.languageCode.startsWith(lang) && t.kind !== "asr"),
          tracks.filter((t) => t.languageCode.startsWith(lang)),
          tracks.filter((t) => t.kind !== "asr"),
          tracks,
        ];
  for (const pool of pools) {
    const exactish = pool.find((t) => t.languageCode === lang) ?? pool[0];
    if (exactish) return exactish;
  }
  return undefined;
}

interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: { utf8?: string }[];
}

/** Parse a timedtext `json3` body into clean segments. */
export function parseJson3(body: string): TranscriptSegment[] {
  const parsed = JSON.parse(body) as { events?: Json3Event[] };
  const segments: TranscriptSegment[] = [];
  for (const event of parsed.events ?? []) {
    const text = (event.segs ?? [])
      .map((s) => s.utf8 ?? "")
      .join("")
      .replace(/\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    segments.push({
      startMs: event.tStartMs ?? 0,
      durationMs: event.dDurationMs ?? 0,
      text,
    });
  }
  return segments;
}

export function segmentsToText(segments: TranscriptSegment[]): string {
  return segments.map((s) => s.text).join(" ");
}

function timestamp(ms: number, separator: string): string {
  const total = Math.max(0, Math.floor(ms));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const rest = total % 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(rest, 3)}`;
}

export function segmentsToSrt(segments: TranscriptSegment[]): string {
  return segments
    .map((s, i) => {
      const end = s.startMs + (s.durationMs || 2000);
      return `${i + 1}\n${timestamp(s.startMs, ",")} --> ${timestamp(end, ",")}\n${s.text}`;
    })
    .join("\n\n");
}

export function segmentsToVtt(segments: TranscriptSegment[]): string {
  const cues = segments
    .map((s) => {
      const end = s.startMs + (s.durationMs || 2000);
      return `${timestamp(s.startMs, ".")} --> ${timestamp(end, ".")}\n${s.text}`;
    })
    .join("\n\n");
  return `WEBVTT\n\n${cues}`;
}

export interface TranscriptResult {
  videoId: string;
  title?: string;
  track: { languageCode: string; kind?: string; name?: string };
  availableTracks: { languageCode: string; kind?: string; name?: string }[];
  segments: TranscriptSegment[];
}

export class NoCaptionsError extends Error {
  readonly tracks: { languageCode: string; kind?: string; name?: string }[];
  constructor(videoId: string, tracks: TranscriptResult["availableTracks"]) {
    super(`Video ${videoId} has no caption tracks.`);
    this.name = "NoCaptionsError";
    this.tracks = tracks;
  }
}

export async function fetchTranscript(
  videoId: string,
  options: { lang?: string; kind?: "any" | "manual" | "asr" } = {},
  fetchFn: FetchFn = fetch,
): Promise<TranscriptResult> {
  const player = await postPlayer("tvSamsung", videoId, fetchFn);
  const tracks = captionTracksOf(player);
  const availableTracks = tracks.map(({ languageCode, kind, name }) => ({
    languageCode,
    ...(kind ? { kind } : {}),
    ...(name ? { name } : {}),
  }));
  const track = pickTrack(tracks, options.lang ?? "en", options.kind ?? "any");
  if (!track) throw new NoCaptionsError(videoId, availableTracks);

  const url = new URL(track.baseUrl);
  url.searchParams.set("fmt", "json3");
  const res = await fetchFn(url, { headers: { "User-Agent": TV_UA } });
  if (!res.ok) throw new Error(`caption fetch failed: ${res.status}`);
  const body = await res.text();
  if (!body) throw new Error("caption fetch returned an empty body");
  return {
    videoId,
    title: player.videoDetails?.title,
    track: {
      languageCode: track.languageCode,
      ...(track.kind ? { kind: track.kind } : {}),
      ...(track.name ? { name: track.name } : {}),
    },
    availableTracks,
    segments: parseJson3(body),
  };
}

function toAudioFormatInfo(format: RawFormat, kind: "adaptive" | "muxed"): AudioFormatInfo {
  return {
    itag: format.itag ?? 0,
    mimeType: format.mimeType ?? "",
    bitrate: format.bitrate ?? 0,
    kind,
    hasDirectUrl: Boolean(format.url),
  };
}

function bestAudio(player: PlayerResponse, kind: "adaptive" | "muxed"): ResolvedAudio | undefined {
  const streaming = player.streamingData;
  if (!streaming) return undefined;
  const entries = kind === "adaptive" ? streaming.adaptiveFormats : streaming.formats;
  const candidates = (entries ?? [])
    .filter((f) => f.url && f.mimeType?.startsWith("audio/"))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const best = candidates[0];
  if (!best?.url) return undefined;
  const clen = new URL(best.url).searchParams.get("clen");
  return {
    url: best.url,
    mimeType: best.mimeType ?? "audio/mp4",
    bitrate: best.bitrate ?? 0,
    itag: best.itag ?? 0,
    kind,
    ...(clen ? { contentLength: Number(clen) } : {}),
  };
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Parse a single-range `Range: bytes=…` header. Returns undefined for
 * anything we do not pass through (absent, multi-range, malformed), in
 * which case the caller falls back to a full sequential stream. `total`
 * is required for open-ended and suffix ranges.
 */
export function parseRangeHeader(
  header: string | null,
  total: number | undefined,
): ByteRange | undefined {
  if (!header) return undefined;
  const match = header.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return undefined;
  const [, startPart, endPart] = match;
  if (startPart === "" && endPart === "") return undefined;
  if (total === undefined) return undefined;
  if (startPart === "") {
    const suffix = Number(endPart);
    if (!Number.isFinite(suffix) || suffix <= 0) return undefined;
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startPart);
  if (!Number.isFinite(start) || start < 0 || start >= total) return undefined;
  const requestedEnd = endPart === "" ? total - 1 : Number(endPart);
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) return undefined;
  return { start, end: Math.min(requestedEnd, total - 1) };
}

// Media URLs are signed for ~6 hours; cache the resolution briefly so
// per-chunk range requests do not each trigger a player POST.
const RESOLVE_CACHE_TTL_MS = 50 * 60_000;
const resolveCache = new Map<string, { audio: ResolvedAudio; expiresAt: number }>();

async function resolveAudioCached(videoId: string, fetchFn: FetchFn): Promise<ResolvedAudio> {
  const hit = resolveCache.get(videoId);
  if (hit && hit.expiresAt > Date.now()) return hit.audio;
  const audio = await resolveAudio(videoId, fetchFn);
  if (resolveCache.size >= 50) resolveCache.clear();
  resolveCache.set(videoId, { audio, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS });
  return audio;
}

/** Test hook: forget cached audio resolutions. */
export function resetResolveCacheForTests(): void {
  resolveCache.clear();
}

/** Resolve a directly downloadable audio URL (VR adaptive preferred). */
export async function resolveAudio(
  videoId: string,
  fetchFn: FetchFn = fetch,
): Promise<ResolvedAudio> {
  const vr = await postPlayer("androidVr", videoId, fetchFn).catch(() => undefined);
  const adaptive = vr ? bestAudio(vr, "adaptive") : undefined;
  if (adaptive) return adaptive;
  const android = await postPlayer("android", videoId, fetchFn);
  const muxed = (android.streamingData?.formats ?? [])
    .filter((f) => f.url && f.mimeType?.startsWith("video/"))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
  if (muxed?.url) {
    const clen = new URL(muxed.url).searchParams.get("clen");
    return {
      url: muxed.url,
      mimeType: muxed.mimeType ?? "video/mp4",
      bitrate: muxed.bitrate ?? 0,
      itag: muxed.itag ?? 0,
      kind: "muxed",
      ...(clen ? { contentLength: Number(clen) } : {}),
    };
  }
  throw new Error(`No directly downloadable audio format for ${videoId}.`);
}

export async function fetchVideoInfo(
  videoId: string,
  fetchFn: FetchFn = fetch,
): Promise<VideoInfo> {
  const [vr, android] = await Promise.all([
    postPlayer("androidVr", videoId, fetchFn).catch(() => undefined),
    postPlayer("android", videoId, fetchFn).catch(() => undefined),
  ]);
  const player = vr ?? android;
  if (!player) throw new Error(`Could not fetch video info for ${videoId}.`);
  const details = player.videoDetails;
  const audioFormats: AudioFormatInfo[] = [
    ...(vr?.streamingData?.adaptiveFormats ?? [])
      .filter((f) => f.mimeType?.startsWith("audio/"))
      .map((f) => toAudioFormatInfo(f, "adaptive")),
    ...(android?.streamingData?.formats ?? [])
      .filter((f) => f.mimeType?.startsWith("video/"))
      .map((f) => toAudioFormatInfo(f, "muxed")),
  ].sort((a, b) => b.bitrate - a.bitrate);
  return {
    id: videoId,
    title: details?.title,
    author: details?.author,
    channelId: details?.channelId,
    durationSec: details?.lengthSeconds ? Number(details.lengthSeconds) : undefined,
    viewCount: details?.viewCount ? Number(details.viewCount) : undefined,
    isLive: details?.isLive,
    playability: player.playabilityStatus?.status,
    playabilityReason: player.playabilityStatus?.reason,
    captionTracks: captionTracksOf(player).map(({ languageCode, kind, name }) => ({
      languageCode,
      ...(kind ? { kind } : {}),
      ...(name ? { name } : {}),
    })),
    audioFormats,
  };
}

// 10 MiB chunks (as used by yt-dlp): each chunk is one fetch subrequest, so
// larger chunks keep long-form audio well under per-request subrequest limits
// while staying far below isolate memory limits.
const RANGE_CHUNK_BYTES = 10 * 1024 * 1024;

/**
 * Stream audio bytes to the client. Adaptive (VR) URLs throttle plain GETs
 * but serve Range requests at full speed, so they are pulled in sequential
 * range chunks and concatenated. Muxed URLs tolerate plain GETs and are
 * piped through directly. No object storage is involved: bytes flow through
 * the isolate, which keeps first-byte latency low and avoids storing
 * transient media.
 */
export async function streamAudio(
  videoId: string,
  options: { rangeHeader?: string | null; headOnly?: boolean } = {},
  fetchFn: FetchFn = fetch,
): Promise<Response> {
  const audio = await resolveAudioCached(videoId, fetchFn);

  if (options.headOnly) {
    return new Response(null, {
      headers: {
        "Content-Type": audio.mimeType,
        "Accept-Ranges": "bytes",
        ...(audio.contentLength ? { "Content-Length": String(audio.contentLength) } : {}),
        "Cache-Control": "no-store",
      },
    });
  }

  // Client asked for a byte range: pass exactly one bounded upstream range
  // through, so each client request stays a short, low-CPU invocation.
  const range = parseRangeHeader(options.rangeHeader ?? null, audio.contentLength);
  if (range) {
    const end = Math.min(range.end, range.start + RANGE_CHUNK_BYTES - 1);
    const upstream = await fetchFn(audio.url, {
      headers: { Range: `bytes=${range.start}-${end}` },
    });
    if (upstream.status === 206 && upstream.body) {
      return new Response(upstream.body, {
        status: 206,
        headers: {
          "Content-Type": audio.mimeType,
          "Accept-Ranges": "bytes",
          "Content-Range":
            upstream.headers.get("Content-Range") ??
            `bytes ${range.start}-${end}/${audio.contentLength}`,
          "Content-Length": upstream.headers.get("Content-Length") ?? String(end - range.start + 1),
          "Cache-Control": "no-store",
        },
      });
    }
    if (
      upstream.status === 200 &&
      range.start === 0 &&
      audio.contentLength === end + 1 &&
      upstream.body
    ) {
      return new Response(upstream.body, {
        headers: {
          "Content-Type": audio.mimeType,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    }
    // Stale resolution (e.g. expired upstream URL): drop and fail; the
    // client re-requests and gets a fresh resolution.
    resolveCache.delete(videoId);
    throw new Error(`upstream range fetch failed: ${upstream.status}`);
  }
  if (audio.kind === "muxed") {
    const upstream = await fetchFn(audio.url);
    if (!upstream.ok || !upstream.body) {
      throw new Error(`upstream audio fetch failed: ${upstream.status}`);
    }
    return new Response(upstream.body, {
      headers: {
        "Content-Type": audio.mimeType,
        ...(audio.contentLength ? { "Content-Length": String(audio.contentLength) } : {}),
        "Cache-Control": "no-store",
      },
    });
  }

  const total = audio.contentLength;
  if (!total) {
    const upstream = await fetchFn(audio.url, {
      headers: { Range: `bytes=0-${RANGE_CHUNK_BYTES - 1}` },
    });
    if ((upstream.status !== 206 && upstream.status !== 200) || !upstream.body) {
      throw new Error(`upstream audio fetch failed: ${upstream.status}`);
    }
    return new Response(upstream.body, {
      headers: { "Content-Type": audio.mimeType, "Cache-Control": "no-store" },
    });
  }

  let offset = 0;
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (stopped || offset >= total) {
        controller.close();
        return;
      }
      const end = Math.min(offset + RANGE_CHUNK_BYTES - 1, total - 1);
      let res: Response;
      try {
        res = await fetchFn(audio.url, { headers: { Range: `bytes=${offset}-${end}` } });
      } catch {
        controller.error(new Error("upstream range fetch failed"));
        return;
      }
      if (res.status !== 206 && res.status !== 200) {
        controller.error(new Error(`upstream range fetch failed: ${res.status}`));
        return;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0) {
        controller.close();
        return;
      }
      controller.enqueue(buf);
      offset += buf.byteLength;
      if (res.status === 200) {
        // Server ignored Range and sent the full body; nothing left to pull.
        offset = total;
      }
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": audio.mimeType,
      "Content-Length": String(total),
      "Cache-Control": "no-store",
    },
  });
}

/** Extract an 11-character video ID from an ID or common YouTube URL shape. */
export function extractVideoId(input: string): string | undefined {
  const trimmed = input.trim();
  if (/^[\w-]{11}$/.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const v = url.searchParams.get("v");
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const segments = url.pathname.split("/").filter(Boolean);
    for (const segment of segments) {
      if (/^[\w-]{11}$/.test(segment)) return segment;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
