import { isSafeUpstreamUrl } from "./signing";

export type ContainerPref = "mp4" | "webm";
export type MediaMode = "video" | "audio";

export interface ByteRange {
  start: number;
  end: number;
}

export interface RawFormat {
  format_id?: string | null;
  ext?: string | null;
  protocol?: string | null;
  vcodec?: string | null;
  acodec?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  tbr?: number | null;
  filesize?: number | null;
  url: string;
  http_headers?: Record<string, string>;
  init_range?: ByteRange;
  index_range?: ByteRange;
}

export interface ResolvedInfo {
  author?: string;
  viewCount?: number;
  captionTracks?: { languageCode: string; kind: string; baseUrl: string; ext: string }[];
  id?: string | null;
  title?: string | null;
  extractor?: string | null;
  duration?: number | null;
  formats: RawFormat[];
}

export interface TrackRef {
  url: string;
  headers: Record<string, string>;
  ext: string;
  mimeType: string;
  formatId: string;
  codecs: string;
  bitrate: number;
  width?: number;
  height?: number;
  fps?: number;
  filesize?: number;
  initRange?: ByteRange;
  indexRange?: ByteRange;
}

export type MediaPlan =
  | {
      kind: "progressive";
      id: string;
      title?: string;
      extractor?: string;
      durationSec?: number;
      track: TrackRef;
    }
  | {
      kind: "hls";
      id: string;
      title?: string;
      extractor?: string;
      durationSec?: number;
      track: TrackRef;
      isAudioOnly: boolean;
    }
  | {
      kind: "dash";
      id: string;
      title?: string;
      extractor?: string;
      durationSec?: number;
      video: TrackRef;
      audio: TrackRef;
    };

const isHls = (f: RawFormat) => f.protocol === "m3u8" || f.protocol === "m3u8_native";
const isDirectHttp = (f: RawFormat) =>
  (f.protocol === "https" || f.protocol === "http" || !f.protocol) && !isHls(f);

const isAudioOnly = (f: RawFormat) => f.vcodec === "none" && f.acodec !== "none";
const isVideoOnly = (f: RawFormat) => f.acodec === "none" && f.vcodec !== "none";
const isMuxed = (f: RawFormat) =>
  f.vcodec !== "none" &&
  f.acodec !== "none" &&
  (f.height != null || f.width != null || !isAudioOnly(f));

function matchesContainer(
  ext: string | null | undefined,
  pref: ContainerPref,
  kind: "video" | "audio",
): boolean {
  const e = (ext ?? "").toLowerCase();
  if (pref === "mp4") return kind === "audio" ? e === "m4a" || e === "mp4" : e === "mp4";
  return e === "webm" || (kind === "audio" && e === "opus");
}

function guessMime(ext: string, kind: "video" | "audio"): string {
  const e = ext.toLowerCase();
  if (kind === "audio") {
    if (e === "m4a" || e === "mp4") return "audio/mp4";
    if (e === "webm" || e === "opus") return "audio/webm";
    if (e === "mp3") return "audio/mpeg";
    return "audio/mp4";
  }
  if (e === "webm") return "video/webm";
  return "video/mp4";
}

function toTrack(f: RawFormat, kind: "video" | "audio"): TrackRef {
  const ext = (f.ext || (kind === "audio" ? "m4a" : "mp4")).toLowerCase();
  const codecs =
    kind === "audio"
      ? f.acodec && f.acodec !== "none"
        ? f.acodec
        : ext === "webm"
          ? "opus"
          : "mp4a.40.2"
      : f.vcodec && f.vcodec !== "none"
        ? f.vcodec
        : ext === "webm"
          ? "vp9"
          : "avc1.4d401f";
  return {
    url: f.url,
    headers: f.http_headers ?? {},
    ext,
    mimeType: guessMime(ext, kind),
    formatId: f.format_id ?? "unknown",
    codecs,
    bitrate: Math.round((f.tbr ?? 0) * 1000),
    width: f.width ?? undefined,
    height: f.height ?? undefined,
    fps: f.fps ?? undefined,
    filesize: f.filesize ?? undefined,
    initRange: f.init_range,
    indexRange: f.index_range,
  };
}

function sortByQualityDesc(a: RawFormat, b: RawFormat): number {
  return (
    (b.height ?? 0) - (a.height ?? 0) || (b.fps ?? 0) - (a.fps ?? 0) || (b.tbr ?? 0) - (a.tbr ?? 0)
  );
}

function sortByBitrateDesc(a: RawFormat, b: RawFormat): number {
  return (b.tbr ?? 0) - (a.tbr ?? 0);
}

export function pickMediaPlan(
  info: ResolvedInfo,
  opts: { mode: MediaMode; maxHeight: number; container: ContainerPref },
): MediaPlan {
  const safeFormats = info.formats.filter(
    (f) => typeof f.url === "string" && isSafeUpstreamUrl(f.url),
  );
  const id = info.id || "media";
  const title = info.title ?? undefined;
  const extractor = info.extractor ?? undefined;
  const durationSec =
    typeof info.duration === "number" && info.duration > 0 ? Math.round(info.duration) : undefined;

  if (opts.mode === "audio") {
    const directAudio = safeFormats.filter((f) => isDirectHttp(f) && isAudioOnly(f));
    const prefDirect = directAudio.filter((f) => matchesContainer(f.ext, opts.container, "audio"));
    const bestDirectAudio = (prefDirect.length ? prefDirect : directAudio).sort(
      sortByBitrateDesc,
    )[0];
    // YouTube direct audio can allow initial bytes but reject playback and seeks.
    const youtube = extractor?.toLowerCase() === "youtube";
    const hlsAudio = safeFormats
      .filter((f) => isHls(f) && isAudioOnly(f))
      .sort(
        (a, b) =>
          sortByBitrateDesc(a, b) ||
          (youtube ? Number(b.format_id === "234") - Number(a.format_id === "234") : 0),
      )[0];
    if (bestDirectAudio && !(youtube && hlsAudio && opts.container === "mp4")) {
      return {
        kind: "progressive",
        id,
        title,
        extractor,
        durationSec,
        track: toTrack(bestDirectAudio, "audio"),
      };
    }

    if (hlsAudio) {
      return {
        kind: "hls",
        id,
        title,
        extractor,
        durationSec,
        track: toTrack(hlsAudio, "audio"),
        isAudioOnly: true,
      };
    }

    // Fallback: some extractors only provide muxed streams even when audio is requested
    const directMuxed = safeFormats
      .filter((f) => isDirectHttp(f) && isMuxed(f))
      .sort(sortByBitrateDesc)[0];
    if (directMuxed) {
      return {
        kind: "progressive",
        id,
        title,
        extractor,
        durationSec,
        track: toTrack(directMuxed, "video"),
      };
    }
    const hlsMuxed = safeFormats.filter((f) => isHls(f) && isMuxed(f)).sort(sortByBitrateDesc)[0];
    if (hlsMuxed) {
      return {
        kind: "hls",
        id,
        title,
        extractor,
        durationSec,
        track: toTrack(hlsMuxed, "video"),
        isAudioOnly: false,
      };
    }
    throw new Error("No playable audio stream found for this URL.");
  }

  // Video mode:
  // 1. Check DASH-ready separated streams (with init_range + index_range)
  const dashVideos = safeFormats
    .filter(
      (f) =>
        isDirectHttp(f) &&
        isVideoOnly(f) &&
        f.init_range &&
        f.index_range &&
        (f.height ?? 0) <= opts.maxHeight,
    )
    .sort(sortByQualityDesc);
  const dashAudios = safeFormats
    .filter((f) => isDirectHttp(f) && isAudioOnly(f) && f.init_range && f.index_range)
    .sort(sortByBitrateDesc);

  const prefDashVideo =
    dashVideos.filter((f) => matchesContainer(f.ext, opts.container, "video"))[0] ?? dashVideos[0];
  const prefDashAudio =
    dashAudios.filter((f) => matchesContainer(f.ext, opts.container, "audio"))[0] ?? dashAudios[0];

  // 2. Check progressive muxed streams (e.g., X http-2176)
  const directMuxedAll = safeFormats.filter((f) => isDirectHttp(f) && isMuxed(f));
  const withinHeight = directMuxedAll.filter((f) => (f.height ?? 0) <= opts.maxHeight);
  const muxedPool = withinHeight.length ? withinHeight : directMuxedAll;
  const prefMuxed = muxedPool.filter((f) => matchesContainer(f.ext, opts.container, "video"));
  const bestMuxed = (prefMuxed.length ? prefMuxed : muxedPool).sort(sortByQualityDesc)[0];

  // Prefer DASH only if it gives strictly higher resolution than progressive muxed, or if no progressive muxed exists
  if (prefDashVideo && prefDashAudio) {
    const dashH = prefDashVideo.height ?? 0;
    const muxedH = bestMuxed?.height ?? 0;
    if (!bestMuxed || dashH > muxedH) {
      return {
        kind: "dash",
        id,
        title,
        extractor,
        durationSec,
        video: toTrack(prefDashVideo, "video"),
        audio: toTrack(prefDashAudio, "audio"),
      };
    }
  }

  if (bestMuxed) {
    return {
      kind: "progressive",
      id,
      title,
      extractor,
      durationSec,
      track: toTrack(bestMuxed, "video"),
    };
  }

  // 3. Fallback: HLS video (muxed or highest)
  const hlsAll = safeFormats.filter((f) => isHls(f) && !isAudioOnly(f));
  const hlsWithin = hlsAll.filter((f) => (f.height ?? 0) <= opts.maxHeight);
  const bestHls = (hlsWithin.length ? hlsWithin : hlsAll).sort(sortByQualityDesc)[0];
  if (bestHls) {
    return {
      kind: "hls",
      id,
      title,
      extractor,
      durationSec,
      track: toTrack(bestHls, "video"),
      isAudioOnly: false,
    };
  }

  throw new Error("No playable video stream found for this URL.");
}

/**
 * The cheapest video for still frames. HLS needs one segment per frame, and YouTube refuses
 * its direct files to an address other than the one that resolved them.
 */
export function pickFrameSource(info: ResolvedInfo, maxHeight: number) {
  const videos = info.formats.filter(
    (f) => f.vcodec !== "none" && (isHls(f) || isDirectHttp(f)) && isSafeUpstreamUrl(f.url),
  );
  const hls = videos.filter(isHls);
  const pool = hls.length ? hls : videos;
  const height = (f: RawFormat) => f.height ?? 0;
  const within = pool.filter((f) => height(f) <= maxHeight);
  const best = within.length ? Math.max(...within.map(height)) : Math.min(...pool.map(height));
  const isH264 = (f: RawFormat) => /^avc|^h264/.test(f.vcodec ?? "");
  const source = pool
    .filter((f) => height(f) === best)
    .sort((a, b) => Number(isH264(b)) - Number(isH264(a)) || (a.tbr ?? 0) - (b.tbr ?? 0))[0];
  if (!source) throw new Error("This URL has no video that can be read, for example only audio.");
  return { url: source.url, headers: source.http_headers ?? {}, hls: isHls(source) };
}
