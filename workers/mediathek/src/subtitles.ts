type Cue = { seconds: number; text: string };

/** Reads 00:01:02.345, 01:02.345, 00:01:02:12 (frames) and 62.3s. */
function seconds(time: string): number {
  if (time.endsWith("s")) return Number.parseFloat(time);
  const [whole = "", ...rest] = time.split(/[.,]/);
  const parts = whole.split(":").map(Number);
  if (parts.length === 4) parts.pop();
  return parts.reduce((sum, part) => sum * 60 + part, 0) + Number(`0.${rest[0] ?? 0}`);
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, decimal, name) => {
      if (name) return entities[name] ?? (name === "nbsp" ? " " : all);
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\s+/g, " ")
    .trim();

/** The broadcasters use WebVTT (ARTE) and TTML, with and without a namespace prefix. */
function parse(source: string): Cue[] {
  const cues: Cue[] = source.trimStart().startsWith("WEBVTT")
    ? source.split(/\r?\n\s*\r?\n/).flatMap((block) => {
        const match = /^([\d:.]+) +-->.*\r?\n([\s\S]*)/m.exec(block);
        return match ? [{ seconds: seconds(match[1]!), text: plain(match[2]!) }] : [];
      })
    : [...source.matchAll(/<((?:\w+:)?p)\s([^>]*[^/>])>([\s\S]*?)<\/\1>/g)].flatMap((match) => {
        const begin = /\bbegin="([^"]+)"/.exec(match[2]!)?.[1];
        return begin ? [{ seconds: seconds(begin), text: plain(match[3]!) }] : [];
      });
  // Some files count from the studio time code 10:00:00.
  const start = (cues[0]?.seconds ?? 0) >= 36_000 ? 36_000 : 0;
  return cues
    .filter(({ text }) => text)
    .map(({ seconds, text }) => ({ seconds: seconds - start, text }));
}

/** One line per minute. Cuts only between minutes, and returns at least one. */
export function subtitleText(source: string, fromMinute: number, maxCharacters: number) {
  const minutes = new Map<number, string[]>();
  for (const cue of parse(source)) {
    const minute = Math.max(0, Math.floor(cue.seconds / 60));
    minutes.set(minute, [...(minutes.get(minute) ?? []), cue.text]);
  }
  let text = "";
  for (const [minute, cues] of [...minutes].sort(([a], [b]) => a - b)) {
    if (minute < fromMinute) continue;
    const line = `[${minute}] ${cues.join(" ")}\n`;
    if (text && text.length + line.length > maxCharacters) return { text, next_minute: minute };
    text += line;
  }
  return { text, next_minute: null, empty: minutes.size === 0 };
}
