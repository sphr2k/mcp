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
