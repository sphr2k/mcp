// Resolves the playable audio and video formats of a video: reads the TV player
// response, solves the `n` (and `sig`) challenges in the format URLs and caches the
// result for a short time. The URLs are bound to the IP that asked for them, so the
// caller has to use the same egress for this request and for the media requests.
import {
  fetchTvPlayer,
  fetchVisionosPlayer,
  tvPlayerId,
  type FetchFn,
  type PlayerResponse,
  type RawFormat,
} from "./innertube";
import { loadPlayer, solveChallenges, type Solved, type SolveFn } from "./solver";
import type { Store } from "./store";

export type Container = "mp4" | "webm";

export interface ByteRange {
  start: number;
  end: number;
}

export interface StreamFormat {
  itag: number;
  kind: "audio" | "video";
  container: Container;
  mimeType: string;
  codecs: string;
  bitrate: number;
  contentLength?: number;
  width?: number;
  height?: number;
  fps?: number;
  initRange?: ByteRange;
  indexRange?: ByteRange;
  url: string;
}

export interface StreamSet {
  videoId: string;
  /** Which InnerTube client the URLs came from. */
  source?: "visionos" | "tv";
  durationMs?: number;
  formats: StreamFormat[];
  resolvedAt: number;
}

export interface StreamDeps {
  fetchFn: FetchFn;
  store: Store;
  solve: SolveFn;
}

const STREAMS_TTL_SECONDS = 1800;
const cacheKey = (videoId: string) => `streams:v1:${videoId}`;

export class StreamUnavailableError extends Error {}

function range(raw?: { start?: string; end?: string }): ByteRange | undefined {
  const start = Number(raw?.start);
  const end = Number(raw?.end);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : undefined;
}

function parseMime(
  mimeType: string,
): { kind: "audio" | "video"; container: Container; codecs: string } | undefined {
  const match = mimeType.match(/^(audio|video)\/(mp4|webm)(?:;\s*codecs="([^"]+)")?/);
  if (!match) return undefined;
  return {
    kind: match[1] as "audio" | "video",
    container: match[2] as Container,
    codecs: match[3] ?? "",
  };
}

interface Pending {
  raw: RawFormat;
  url: URL;
  sig?: { s: string; param: string };
}

function pendingOf(raw: RawFormat): Pending | undefined {
  const cipher = raw.signatureCipher ?? raw.cipher;
  try {
    if (cipher) {
      const params = new URLSearchParams(cipher);
      const url = params.get("url");
      const s = params.get("s");
      if (!url || !s) return undefined;
      return { raw, url: new URL(url), sig: { s, param: params.get("sp") ?? "signature" } };
    }
    return raw.url ? { raw, url: new URL(raw.url) } : undefined;
  } catch {
    return undefined;
  }
}

function pendingFormats(response: PlayerResponse): Pending[] {
  const raws = [
    ...(response.streamingData?.adaptiveFormats ?? []),
    ...(response.streamingData?.formats ?? []),
  ];
  return raws
    .filter((raw) => raw.itag !== undefined && !raw.drmFamilies?.length)
    .map(pendingOf)
    .filter((p): p is Pending => p !== undefined);
}

export async function resolveStreams(videoId: string, deps: StreamDeps): Promise<StreamSet> {
  const cachedRaw = await deps.store.get(cacheKey(videoId));
  if (cachedRaw) {
    try {
      return JSON.parse(cachedRaw) as StreamSet;
    } catch {
      // resolve again
    }
  }

  // visionOS first: its URLs need no JS challenge. Usable only when it plays the video and
  // offers plain URLs; otherwise the TV client, whose `n` challenge the solver handles.
  let response: PlayerResponse | undefined;
  let source: "visionos" | "tv" = "visionos";
  let pending: Pending[] = [];
  try {
    const candidate = await fetchVisionosPlayer(videoId, deps.fetchFn);
    const found = pendingFormats(candidate);
    if (
      (!candidate.playabilityStatus?.status || candidate.playabilityStatus.status === "OK") &&
      found.length &&
      found.every((p) => !p.sig && !p.url.searchParams.has("n"))
    ) {
      response = candidate;
      pending = found;
    }
  } catch {
    // fall back to the TV client
  }

  let solved: Solved = { n: {}, sig: {} };
  if (!response) {
    source = "tv";
    const playerId = await tvPlayerId(deps.fetchFn);
    const player = await loadPlayer(playerId, deps.fetchFn, deps.store);
    response = await fetchTvPlayer(videoId, deps.fetchFn, player.sts);
    const status = response.playabilityStatus?.status;
    if (status && status !== "OK") {
      throw new StreamUnavailableError(response.playabilityStatus?.reason ?? `video is ${status}`);
    }
    pending = pendingFormats(response);
    if (!pending.length)
      throw new StreamUnavailableError("the player returned no playable formats");
    const nValues = [...new Set(pending.flatMap((p) => p.url.searchParams.get("n") ?? []))];
    const sValues = [...new Set(pending.flatMap((p) => p.sig?.s ?? []))];
    solved = await solveChallenges(
      playerId,
      player,
      { n: nValues, sig: sValues },
      { solve: deps.solve, store: deps.store, fetchFn: deps.fetchFn },
    );
  }

  const formats: StreamFormat[] = [];
  for (const { raw, url, sig } of pending) {
    const mime = parseMime(raw.mimeType ?? "");
    if (!mime) continue;
    const n = url.searchParams.get("n");
    if (n) url.searchParams.set("n", solved.n[n] ?? n);
    if (sig) url.searchParams.set(sig.param, solved.sig[sig.s] ?? sig.s);
    const contentLength = Number(raw.contentLength ?? url.searchParams.get("clen"));
    formats.push({
      itag: raw.itag as number,
      ...mime,
      mimeType: raw.mimeType as string,
      bitrate: raw.averageBitrate ?? raw.bitrate ?? 0,
      ...(Number.isFinite(contentLength) && contentLength > 0 ? { contentLength } : {}),
      ...(raw.width ? { width: raw.width } : {}),
      ...(raw.height ? { height: raw.height } : {}),
      ...(raw.fps ? { fps: raw.fps } : {}),
      ...(range(raw.initRange) ? { initRange: range(raw.initRange) } : {}),
      ...(range(raw.indexRange) ? { indexRange: range(raw.indexRange) } : {}),
      url: url.toString(),
    });
  }

  const durationMs = Number(pending.find((p) => p.raw.approxDurationMs)?.raw.approxDurationMs);
  const set: StreamSet = {
    videoId,
    source,
    ...(Number.isFinite(durationMs) ? { durationMs } : {}),
    formats,
    resolvedAt: Date.now(),
  };
  await deps.store.put(cacheKey(videoId), JSON.stringify(set), STREAMS_TTL_SECONDS);
  console.log(JSON.stringify({ evt: "streams", videoId, formats: formats.length }));
  return set;
}

export async function forgetStreams(videoId: string, store: Store): Promise<void> {
  await store.delete(cacheKey(videoId));
}

/** Best audio format of a container family; audio-only, default track, highest bitrate. */
export function pickAudio(set: StreamSet, container: Container): StreamFormat | undefined {
  return set.formats
    .filter((f) => f.kind === "audio" && f.container === container && f.contentLength)
    .sort((a, b) => b.bitrate - a.bitrate)[0];
}

const codecRank = (f: StreamFormat) =>
  f.codecs.startsWith("avc1")
    ? 3
    : f.codecs.startsWith("vp9") || f.codecs.startsWith("vp09")
      ? 2
      : 1;

/** Best video-only format up to a height; the tallest wins, then the broadest codec, then bitrate. */
export function pickVideo(
  set: StreamSet,
  container: Container,
  maxHeight: number,
): StreamFormat | undefined {
  // Only formats that have the byte ranges a DASH player needs to find the index.
  const candidates = set.formats.filter(
    (f) =>
      f.kind === "video" &&
      f.container === container &&
      f.height &&
      f.height <= maxHeight &&
      f.initRange &&
      f.indexRange,
  );
  return candidates.sort(
    (a, b) =>
      (b.height ?? 0) - (a.height ?? 0) || codecRank(b) - codecRank(a) || b.bitrate - a.bitrate,
  )[0];
}
