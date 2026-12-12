export type Podcast = { uuid: string; title?: string };
type Link = { url: string; type: string };
type CatalogEpisode = {
  uuid: string;
  title: string;
  published?: string;
  transcripts?: Link[];
  pocket_casts_transcripts?: Link[];
};
type Passage = { startSeconds: number | null; endSeconds: number | null; text: string };
export type TranscriptDocument = {
  podcastUuid: string;
  podcastTitle: string;
  episodeUuid: string;
  episodeTitle: string;
  published: string;
  source: string;
  mediaType: string;
  original: string;
  passages: Passage[];
};

const formats = new Set([
  "text/vtt",
  "text/srt",
  "application/srt",
  "application/x-subrip",
  "text/plain",
  "text/html",
  "application/json",
]);

export function transcriptUrl(link: Link) {
  try {
    const target = new URL(link.url);
    return target.protocol === "https:" &&
      !target.port &&
      !target.username &&
      !target.password &&
      /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/i.test(target.hostname) &&
      !/\.(?:localhost|local|internal|test|invalid)$/i.test(target.hostname) &&
      formats.has(link.type)
      ? target
      : undefined;
  } catch {
    return undefined;
  }
}

export function episodeLinks(episode: CatalogEpisode) {
  return [...(episode.transcripts ?? []), ...(episode.pocket_casts_transcripts ?? [])].sort(
    (a, b) =>
      Number(a.type.startsWith("text/") && !["text/vtt", "text/srt"].includes(a.type)) -
      Number(b.type.startsWith("text/") && !["text/vtt", "text/srt"].includes(b.type)),
  );
}

export async function transcriptCatalog(podcast: Podcast) {
  for (const host of ["podcast-api.pocketcasts.com", "cache.pocketcasts.com"]) {
    // Public, unauthenticated catalog: following redirects is allowed here and sends no credentials.
    const response = await fetch(`https://${host}/mobile/show_notes/full/${podcast.uuid}`, {
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    }).catch(() => undefined);
    if (!response?.ok) continue;
    const json = await response
      .json<{ podcast?: { episodes?: CatalogEpisode[] } }>()
      .catch(() => undefined);
    if (Array.isArray(json?.podcast?.episodes)) return json.podcast.episodes;
  }
  throw new Error("Pocket Casts catalog unavailable.");
}

const timecode = (value: string) =>
  value.split(":").reduce((seconds, field) => 60 * seconds + Number(field.replace(",", ".")), 0);

function clean(text: string) {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(
      /&(amp|quot|apos|lt|gt|nbsp);/g,
      (_, entity) =>
        ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " })[entity as "amp"],
    )
    .replace(/\s+/g, " ")
    .trim();
}

function splitText(text: string) {
  const passages: Passage[] = [];
  let buffer = "";
  for (const word of text.split(/\s+/)) {
    if (buffer.length >= 1100) {
      passages.push({ startSeconds: null, endSeconds: null, text: buffer });
      buffer = "";
    }
    buffer += (buffer ? " " : "") + word;
  }
  if (buffer) passages.push({ startSeconds: null, endSeconds: null, text: buffer });
  return passages;
}

export function transcriptPassages(original: string, type: string) {
  const cues: Passage[] = [];
  if (type === "text/plain" || type === "text/html")
    return splitText(clean(original.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")));
  if (type === "application/json") {
    const data = JSON.parse(original);
    const segments = data.segments ?? data.utterances ?? data.cues;
    if (!Array.isArray(segments)) return [];
    for (const entry of segments) {
      const startSeconds = entry.startTime ?? entry.start;
      const endSeconds = entry.endTime ?? entry.end;
      const text = entry.body ?? entry.text;
      if (typeof text === "string")
        cues.push({
          startSeconds: typeof startSeconds === "number" ? startSeconds : null,
          endSeconds: typeof endSeconds === "number" ? endSeconds : null,
          text: clean(text),
        });
    }
  } else {
    for (const block of original.replaceAll("\r", "").split(/\n\s*\n/)) {
      const lines = block.split("\n");
      const index = lines.findIndex((line) => /\d --> \d/.test(line));
      if (index < 0) continue;
      const [start, end] = lines[index].split(/\s+-->\s+/);
      const startSeconds = timecode(start);
      const endSeconds = timecode(end.split(/\s/)[0]);
      const text = clean(lines.slice(index + 1).join(" "));
      if (Number.isFinite(startSeconds) && Number.isFinite(endSeconds) && text)
        cues.push({ startSeconds, endSeconds, text });
    }
  }
  const passages: Passage[] = [];
  for (const cue of cues) {
    if (!cue.text) continue;
    const previous = passages.at(-1);
    if (
      previous &&
      previous.startSeconds !== null &&
      cue.endSeconds !== null &&
      cue.endSeconds - previous.startSeconds <= 35 &&
      previous.text.length < 1100
    ) {
      previous.endSeconds = cue.endSeconds;
      previous.text += " " + cue.text;
    } else passages.push(cue);
  }
  return passages;
}

export async function downloadTranscript(podcast: Podcast, episode: CatalogEpisode) {
  for (const link of episodeLinks(episode)) {
    const target = transcriptUrl(link);
    if (!target) continue;
    try {
      const response = await fetch(target, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok || !response.body) continue;
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let original = "";
      try {
        while (original.length <= 1_000_000) {
          const chunk = await reader.read();
          if (chunk.done) break;
          original += chunk.value;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (!original || original.length > 1_000_000) continue;
      const passages = transcriptPassages(original, link.type);
      if (!passages.length) continue;
      return {
        podcastUuid: podcast.uuid,
        podcastTitle: podcast.title ?? "",
        episodeUuid: episode.uuid,
        episodeTitle: episode.title,
        published: episode.published ?? "",
        source: link.url,
        mediaType: link.type,
        original,
        passages,
      } satisfies TranscriptDocument;
    } catch {
      // The next representation may still be available.
    }
  }
  return undefined;
}
