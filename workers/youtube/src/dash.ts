// Builds an on-demand DASH manifest (MPD) for one video-only and one audio-only
// stream. A player, or `ffmpeg -i manifest.mpd -c copy out.mkv`, joins them; the
// Worker never muxes. Each Representation points at a signed Worker URL.
import type { StreamFormat } from "./streams";

const esc = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function representation(format: StreamFormat, baseUrl: string): string {
  const video =
    format.kind === "video"
      ? ` width="${format.width}" height="${format.height}"${format.fps ? ` frameRate="${format.fps}"` : ""}`
      : "";
  const init = format.initRange as NonNullable<StreamFormat["initRange"]>;
  const index = format.indexRange as NonNullable<StreamFormat["indexRange"]>;
  return `<Representation id="${format.itag}" codecs="${esc(format.codecs)}" bandwidth="${Math.max(1, Math.round(format.bitrate))}"${video}>
<BaseURL>${esc(baseUrl)}</BaseURL>
<SegmentBase indexRange="${index.start}-${index.end}"><Initialization range="${init.start}-${init.end}"/></SegmentBase>
</Representation>`;
}

export function buildMpd(input: {
  durationMs: number;
  video: StreamFormat;
  audio: StreamFormat;
  urlFor: (format: StreamFormat) => string;
}): string {
  const { video, audio } = input;
  for (const format of [video, audio]) {
    if (!format.initRange || !format.indexRange)
      throw new Error(`format ${format.itag} has no index ranges`);
  }
  const seconds = (input.durationMs / 1000).toFixed(3);
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${seconds}S" minBufferTime="PT2S">
<Period>
<AdaptationSet mimeType="${video.container === "mp4" ? "video/mp4" : "video/webm"}" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
${representation(video, input.urlFor(video))}
</AdaptationSet>
<AdaptationSet mimeType="${audio.container === "mp4" ? "audio/mp4" : "audio/webm"}" lang="und" subsegmentAlignment="true" subsegmentStartsWithSAP="1">
${representation(audio, input.urlFor(audio))}
</AdaptationSet>
</Period>
</MPD>
`;
}

const DASHJS_URL = "https://cdn.dashjs.org/v4.7.4/dash.all.min.js";
const DASHJS_SRI = "sha384-fl7i8WZxcPlF9b1503+Gm+izr/2hpilydj0i/DlQTIafROZ1NP4rAWjyl6p3s1ev";

/** Self-contained, iframe-embeddable HTML page that plays a same-origin MPD via dash.js. */
export function buildPlayerHtml(mpdUrl: string): string {
  const safeMpdUrl = JSON.stringify(mpdUrl).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<title>YouTube DASH Player</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; background: #000; color: #eef0f5; font: 14px/1.4 system-ui, sans-serif; overflow: hidden; }
  video { width: 100%; height: 100%; display: block; object-fit: contain; background: #000; }
  #status { position: fixed; top: 12px; left: 12px; right: 12px; max-width: 640px; margin: 0 auto; padding: 8px 12px; border-radius: 8px; background: rgba(20, 24, 32, 0.88); color: #d5dce8; text-align: center; pointer-events: none; transition: opacity .2s; }
  #status[hidden] { display: none; }
</style>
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
  if (!window.dashjs) {
    say("Failed to load dash.js from cdn.dashjs.org.");
    return;
  }
  const player = dashjs.MediaPlayer().create();
  player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => { status.hidden = true; });
  player.on(dashjs.MediaPlayer.events.ERROR, (e) => {
    const detail = [e?.error, e?.event?.message, e?.message].filter(Boolean).join(" — ");
    say("DASH error: " + (detail || "playback failed"));
  });
  player.on(dashjs.MediaPlayer.events.PLAYBACK_ERROR, (e) => {
    say("Playback error: " + (e?.error?.message || e?.message || "unknown error"));
  });
  player.initialize(video, mpdUrl, false);
  window.addEventListener("beforeunload", () => player.reset(), { once: true });
})();
</script>
</body>
</html>
`;
}
