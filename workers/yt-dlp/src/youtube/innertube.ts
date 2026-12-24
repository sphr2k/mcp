// Minimal hand-rolled InnerTube client for the shapes this Worker needs: transcripts and
// video info, both through a TVHTML5 (Samsung) player request.
//
// - The TV client's caption track URLs are fetchable with a plain GET, unlike the URLs
//   issued to WEB/ANDROID/ANDROID_VR clients, which answer with an empty 200 outside
//   their apps. The TV session needs cookies + visitorData scraped from
//   https://www.youtube.com/tv and the player `signatureTimestamp` (sts).
// - Media formats come from the same TV player response. Their URLs carry `n`/`sig`
//   challenges that streams.ts solves with yt-dlp-ejs; this file only reads the formats.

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

export interface RawFormat {
  itag?: number;
  url?: string;
  signatureCipher?: string;
  cipher?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number;
  contentLength?: string;
  approxDurationMs?: string;
  width?: number;
  height?: number;
  fps?: number;
  qualityLabel?: string;
  audioQuality?: string;
  initRange?: { start?: string; end?: string };
  indexRange?: { start?: string; end?: string };
  drmFamilies?: string[];
  audioTrack?: { audioIsDefault?: boolean };
}

export interface PlayerResponse {
  streamingData?: { formats?: RawFormat[]; adaptiveFormats?: RawFormat[] };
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
  /** False for clients whose URLs need no player signature timestamp. */
  usesSts?: boolean;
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
  visionos: {
    clientName: "VISIONOS",
    clientVersion: "1.02",
    clientNameId: "101",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
    extra: {
      deviceMake: "Apple",
      deviceModel: "RealityDevice17,1",
      osName: "visionOS",
      osVersion: "26.5.23O471",
    },
    usesSts: false,
  },
} satisfies Record<string, ClientConfig>;

type ClientKind = keyof typeof CLIENTS;

interface TvSession {
  cookieHeader: string;
  visitorData?: string;
  sts?: number;
  /** Id of the player script the TV page references, e.g. 1ba5f3ca. */
  playerId?: string;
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
  const playerId = html.match(/"jsUrl":"\/s\/player\/([0-9a-f]{8})\//)?.[1];
  return {
    cookieHeader,
    visitorData,
    ...(Number.isFinite(sts) ? { sts } : {}),
    ...(playerId ? { playerId } : {}),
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
  stsOverride?: number,
): Promise<PlayerResponse> {
  const client = CLIENTS[clientKind];
  const session = await getTvSession(fetchFn);
  const sts = client.usesSts === false ? undefined : (stsOverride ?? session.sts);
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
        ...(sts ? { signatureTimestamp: sts } : {}),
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

/** Id of the player script the TV session was issued for. */
export async function tvPlayerId(fetchFn: FetchFn): Promise<string> {
  const { playerId } = await getTvSession(fetchFn);
  if (!playerId) throw new Error("TV page did not name a player");
  return playerId;
}

/** TV player response with streaming data, asked for the given signature timestamp. */
export function fetchTvPlayer(
  videoId: string,
  fetchFn: FetchFn,
  sts: number,
): Promise<PlayerResponse> {
  return postPlayer("tvSamsung", videoId, fetchFn, sts);
}

export const MEDIA_USER_AGENT = TV_UA;

/**
 * visionOS player response (yt-dlp's default client). Its format URLs need no JS
 * challenge, but it needs the TV session's visitor data to be answered for many videos.
 * YouTube still answers LOGIN_REQUIRED for some videos the TV client can play, and the
 * TV client's URLs are refused for some videos this one serves.
 */
export function fetchVisionosPlayer(videoId: string, fetchFn: FetchFn): Promise<PlayerResponse> {
  return postPlayer("visionos", videoId, fetchFn);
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
  let player = await postPlayer("tvSamsung", videoId, fetchFn);
  // A playable response can intermittently omit the entire captions section.
  if (player.playabilityStatus?.status === "OK" && !captionTracksOf(player).length) {
    player = await postPlayer("tvSamsung", videoId, fetchFn);
  }
  const tracks = captionTracksOf(player);
  if (!tracks.length && player.playabilityStatus?.status !== "OK") {
    throw new Error("YouTube player unavailable; caption availability unknown.");
  }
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

export async function fetchVideoInfo(
  videoId: string,
  fetchFn: FetchFn = fetch,
): Promise<VideoInfo> {
  const player = await postPlayer("tvSamsung", videoId, fetchFn);
  const details = player.videoDetails;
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
  };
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
