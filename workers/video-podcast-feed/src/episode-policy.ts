import type { AudioEpisode, Episode } from "./types";

export interface ConversationPolicy {
  minimumDurationSeconds: number;
  maximumPublicationGapSeconds: number;
  minimumDurationToleranceSeconds: number;
  relativeDurationTolerance: number;
  excludedTitlePatterns: readonly RegExp[];
}

export const conversationPolicy: ConversationPolicy = {
  minimumDurationSeconds: 20 * 60,
  maximumPublicationGapSeconds: 24 * 60 * 60,
  minimumDurationToleranceSeconds: 120,
  relativeDurationTolerance: 0.1,
  excludedTitlePatterns: [
    /\bpodcast[\s-]?tipp\b/i,
    /\bbest[\s-]?of\b/i,
    /\bdas beste aus\b/i,
    /\bhighlights?\b/i,
    /\bwiederholung\b|\(wdh\.?\)/i,
  ],
};

type Conversation = Pick<Episode, "title" | "duration">;

export function isFullConversation(episode: Conversation, policy = conversationPolicy): boolean {
  return (
    episode.duration >= policy.minimumDurationSeconds &&
    !policy.excludedTitlePatterns.some((pattern) => pattern.test(episode.title))
  );
}

function titleWords(title: string) {
  return new Set(
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/ß/g, "ss")
      .match(/[a-z0-9]{3,}/g)
      ?.filter(
        (word) =>
          ![
            "spitzengesprach",
            "spiegel",
            "talk",
            "mit",
            "der",
            "die",
            "das",
            "und",
            "zur",
            "zum",
          ].includes(word),
      ) ?? [],
  );
}

function titleSimilarity(left: string, right: string) {
  const a = titleWords(left);
  const b = titleWords(right);
  const common = [...a].filter((word) => b.has(word)).length;
  return a.size + b.size ? (2 * common) / (a.size + b.size) : 0;
}

export function matchVideo(
  audio: AudioEpisode,
  videos: readonly Episode[],
  policy = conversationPolicy,
): Episode | undefined {
  if (!isFullConversation(audio, policy)) return undefined;
  const tolerance = Math.max(
    policy.minimumDurationToleranceSeconds,
    audio.duration * policy.relativeDurationTolerance,
  );
  const candidates = videos.filter(
    (video) =>
      isFullConversation(video, policy) &&
      Math.abs(video.published - audio.published) <= policy.maximumPublicationGapSeconds &&
      Math.abs(video.duration - audio.duration) <= tolerance,
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length < 2) return undefined;
  const ranked = candidates
    .map((video) => ({ video, score: titleSimilarity(audio.title, video.title) }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  const second = ranked[1];
  return best && second && best.score >= 0.5 && best.score - second.score >= 0.2
    ? best.video
    : undefined;
}
