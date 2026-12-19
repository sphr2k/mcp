import type { TrackRef } from "./formats";

const esc = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function representation(id: string, format: TrackRef, baseUrl: string): string {
  const isVideo = format.width != null && format.height != null;
  const video = isVideo
    ? ` width="${format.width}" height="${format.height}"${format.fps ? ` frameRate="${format.fps}"` : ""}`
    : "";
  const init = format.initRange!;
  const index = format.indexRange!;
  return `<Representation id="${esc(id)}" codecs="${esc(format.codecs)}" bandwidth="${Math.max(1, Math.round(format.bitrate))}"${video}>
<BaseURL>${esc(baseUrl)}</BaseURL>
<SegmentBase indexRange="${index.start}-${index.end}"><Initialization range="${init.start}-${init.end}"/></SegmentBase>
</Representation>`;
}

export function buildMpd(input: {
  durationSec?: number;
  video: TrackRef;
  audio: TrackRef;
  videoUrl: string;
  audioUrl: string;
}): string {
  const { video, audio } = input;
  for (const format of [video, audio]) {
    if (!format.initRange || !format.indexRange) {
      throw new Error(`format ${format.formatId} has no index ranges`);
    }
  }
  const durationAttr = input.durationSec
    ? ` mediaPresentationDuration="PT${input.durationSec.toFixed(3)}S"`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static"${durationAttr} minBufferTime="PT2S">
<Period>
<AdaptationSet mimeType="${esc(video.mimeType)}" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
${representation(video.formatId, video, input.videoUrl)}
</AdaptationSet>
<AdaptationSet mimeType="${esc(audio.mimeType)}" lang="und" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
${representation(audio.formatId, audio, input.audioUrl)}
</AdaptationSet>
</Period>
</MPD>
`;
}

const DASHJS_URL = "https://cdn.dashjs.org/v4.7.4/dash.all.min.js";
const DASHJS_SRI = "sha384-fl7i8WZxcPlF9b1503+Gm+izr/2hpilydj0i/DlQTIafROZ1NP4rAWjyl6p3s1ev";
const HLSJS_URL = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";

const PLAYER_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; background: #000; color: #eef0f5; font: 14px/1.4 system-ui, sans-serif; overflow: hidden; }
  video, audio { width: 100%; height: 100%; display: block; object-fit: contain; background: #000; }
  body.audio { display: grid; place-items: center; padding: 24px; }
  body.audio audio { max-width: 560px; height: 54px; }
  #status { position: fixed; top: 12px; left: 12px; right: 12px; max-width: 640px; margin: 0 auto; padding: 8px 12px; border-radius: 8px; background: rgba(20, 24, 32, 0.88); color: #d5dce8; text-align: center; pointer-events: none; transition: opacity .2s; }
  #status[hidden] { display: none; }
`;

export function buildDashPlayerHtml(mpdUrl: string, title = "DASH Player"): string {
  const safeMpdUrl = JSON.stringify(mpdUrl).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style>${PLAYER_CSS}</style>
<script src="${DASHJS_URL}" integrity="${DASHJS_SRI}" crossorigin="anonymous"></script>
</head>
<body>
<video id="video" controls playsinline preload="auto"></video>
<div id="status" role="status" aria-live="polite">Loading DASH stream…</div>
<script>
(() => {
  const video = document.getElementById("video");
  const status = document.getElementById("status");
  const mpdUrl = ${safeMpdUrl};
  const say = (msg) => { status.textContent = msg; status.hidden = false; };
  if (!window.dashjs) { say("Failed to load dash.js."); return; }
  const player = dashjs.MediaPlayer().create();
  player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => { status.hidden = true; });
  player.on(dashjs.MediaPlayer.events.ERROR, (e) => {
    const detail = [e?.error, e?.event?.message, e?.message].filter(Boolean).join(" — ");
    say("DASH error: " + (detail || "playback failed"));
  });
  player.initialize(video, mpdUrl, false);
  window.addEventListener("beforeunload", () => player.reset(), { once: true });
})();
</script>
</body>
</html>
`;
}

export function buildHtmlPlayerHtml(
  streamUrl: string,
  isAudio: boolean,
  title = "Media Player",
): string {
  const safeUrl = JSON.stringify(streamUrl).replace(/</g, "\\u003c");
  const tag = isAudio ? "audio" : "video";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style>${PLAYER_CSS}</style>
</head>
<body class="${isAudio ? "audio" : ""}">
<${tag} id="media" controls playsinline preload="metadata" src=${safeUrl}></${tag}>
</body>
</html>
`;
}

export function buildHlsPlayerHtml(
  playlistUrl: string,
  isAudio: boolean,
  title = "HLS Player",
): string {
  const safeUrl = JSON.stringify(playlistUrl).replace(/</g, "\\u003c");
  const tag = isAudio ? "audio" : "video";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style>${PLAYER_CSS}</style>
<script src="${HLSJS_URL}" crossorigin="anonymous"></script>
</head>
<body class="${isAudio ? "audio" : ""}">
<${tag} id="media" controls playsinline preload="auto"></${tag}>
<div id="status" role="status" aria-live="polite">Loading HLS stream…</div>
<script>
(() => {
  const media = document.getElementById("media");
  const status = document.getElementById("status");
  const src = ${safeUrl};
  const say = (msg) => { status.textContent = msg; status.hidden = false; };
  if (media.canPlayType("application/vnd.apple.mpegurl")) {
    media.src = src;
    media.addEventListener("loadedmetadata", () => { status.hidden = true; }, { once: true });
    return;
  }
  if (!window.Hls || !Hls.isSupported()) { say("HLS is not supported in this browser."); return; }
  const hls = new Hls();
  hls.on(Hls.Events.MANIFEST_PARSED, () => { status.hidden = true; });
  hls.on(Hls.Events.ERROR, (_, data) => { if (data?.fatal) say("HLS error: " + (data.details || "playback failed")); });
  hls.loadSource(src);
  hls.attachMedia(media);
  window.addEventListener("beforeunload", () => hls.destroy(), { once: true });
})();
</script>
</body>
</html>
`;
}
