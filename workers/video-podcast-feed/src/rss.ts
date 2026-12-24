import config from "../config.json";
import { isFullConversation, matchVideo } from "./episode-policy";
import type { AudioEpisode, FeedState } from "./types";

function xml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderRss(state: FeedState) {
  const meta = state.metadata;
  if (!meta) throw new Error("Podcast metadata is missing");
  const title = xml(config.feed.title);
  const description = xml(`${meta.description} Video-Ausgabe.`);
  const videos = Object.values(state.episodes).filter((episode) => isFullConversation(episode));
  const audioByVideo = new Map<string, AudioEpisode>();
  for (const audio of Object.values(state.audioEpisodes).sort(
    (a, b) => b.published - a.published,
  )) {
    const video = matchVideo(
      audio,
      videos.filter((item) => !audioByVideo.has(item.id)),
    );
    if (video) audioByVideo.set(video.id, audio);
  }
  const episodes = videos
    .sort(
      (a, b) =>
        (audioByVideo.get(b.id)?.published ?? b.published) -
        (audioByVideo.get(a.id)?.published ?? a.published),
    )
    .map((video) => {
      const audio = audioByVideo.get(video.id);
      const guid = audio?.guid ?? `spiegel-${video.id}`;
      const published = audio?.published ?? video.published;
      const itemImage = audio?.image ? `<itunes:image href="${xml(audio.image)}"/>` : "";
      return `<item><guid isPermaLink="false">${xml(guid)}</guid><title>${xml(audio?.title ?? video.title)}</title><link>${xml(audio?.link ?? video.article)}</link><description>${xml(audio?.description ?? video.description)}</description><pubDate>${new Date(published * 1000).toUTCString()}</pubDate><itunes:duration>${video.duration}</itunes:duration>${itemImage}<enclosure url="${xml(video.media)}" length="${video.size}" type="video/mp4"/></item>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>${title}</title><link>${xml(meta.link)}</link><description>${description}</description><language>${xml(meta.language)}</language><copyright>${xml(meta.copyright)}</copyright><itunes:author>${xml(meta.author)}</itunes:author><itunes:summary>${description}</itunes:summary><itunes:type>episodic</itunes:type><itunes:explicit>${xml(meta.explicit)}</itunes:explicit><itunes:category text="${xml(meta.category)}"><itunes:category text="${xml(meta.subcategory)}"/></itunes:category><itunes:image href="${xml(meta.image)}"/><image><url>${xml(meta.image)}</url><title>${title}</title><link>${xml(meta.link)}</link></image><lastBuildDate>${new Date(state.updatedAt).toUTCString()}</lastBuildDate>${episodes}</channel></rss>`;
}
