import config from "../config.json";
import { XMLParser } from "fast-xml-parser";
import type { AudioEpisode, Episode, PodcastMetadata } from "./types";

async function text(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.text();
}

type SitemapVideo = {
  "video:title": string;
  "video:content_loc": string;
  "video:duration": number;
};
type SitemapEntry = { loc: string; "video:video"?: SitemapVideo | SitemapVideo[] };

const sitemapParser = new XMLParser({ parseTagValue: true });

export async function discoverVideos(now = new Date()) {
  const months = [0, 1].map(
    (offset) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)),
  );
  const documents = await Promise.all(
    months.map((month) =>
      text(
        new URL(
          `sitemap-${month.getUTCFullYear()}-${month.getUTCMonth() + 1}.xml`,
          config.feed.videoSitemap,
        ).href,
      ),
    ),
  );
  const videos = new Map<string, string>();
  for (const xml of documents) {
    const entries = (
      sitemapParser.parse(xml) as { urlset?: { url?: SitemapEntry | SitemapEntry[] } }
    ).urlset?.url;
    if (!entries) throw new Error("SPIEGEL video sitemap has no entries");
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      for (const video of Array.isArray(entry["video:video"])
        ? entry["video:video"]
        : [entry["video:video"]]) {
        if (!video || video["video:duration"] < 20 * 60) continue;
        if (!/spitzengespr[aä]ch/i.test(`${video["video:title"]} ${entry.loc}`)) continue;
        const id = /^https:\/\/cdn\.jwplayer\.com\/manifests\/([A-Za-z0-9]{8})\.m3u8$/.exec(
          video["video:content_loc"],
        )?.[1];
        if (id) videos.set(id, entry.loc);
      }
    }
  }
  return Object.fromEntries(videos);
}

export async function loadEpisode(id: string, article: string): Promise<Episode> {
  const response = await fetch(`https://cdn.jwplayer.com/v2/media/${id}`);
  if (!response.ok) throw new Error(`JW Player HTTP ${response.status}`);
  const media = (await response.json()) as {
    playlist?: Array<{
      title: string;
      description?: string;
      pubdate?: number;
      duration?: number;
      sources: Array<{ file: string; type: string; height?: number; filesize?: number }>;
    }>;
  };
  const video = media.playlist?.[0];
  if (!video) throw new Error("JW Player returned no video");
  const sources = video.sources
    .filter(
      (source) => source.type === "video/mp4" && source.file && source.height && source.filesize,
    )
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  const source =
    sources.find((entry) => entry.height! <= config.feed.spiegelMaxHeight) ?? sources.at(-1);
  if (!source) throw new Error("No MP4 source with a known size");
  return {
    id,
    article,
    title: video.title,
    description: video.description ?? "",
    published: Number(video.pubdate) || 0,
    duration: Number(video.duration) || 0,
    media: source.file,
    size: source.filesize!,
  };
}

type XmlItem = {
  title: string;
  description?: string;
  pubDate: string;
  link: string;
  guid: { "#text": string } | string;
  "itunes:duration"?: string;
  "itunes:image"?: { "@_href": string };
};

type XmlChannel = {
  link: string;
  language: string;
  copyright: string;
  "itunes:summary": string;
  "itunes:author": string;
  "itunes:explicit": string;
  "itunes:image": { "@_href": string };
  "itunes:category": { "@_text": string; "itunes:category"?: { "@_text": string } };
  "atom:link"?: Array<{ "@_rel": string; "@_href": string }>;
  item: XmlItem[] | XmlItem;
};

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
});

function parseChannel(xml: string): XmlChannel {
  const channel = (parser.parse(xml) as { rss?: { channel?: XmlChannel } }).rss?.channel;
  if (!channel) throw new Error("Official podcast RSS has no channel");
  return channel;
}

function durationSeconds(value: string | undefined): number {
  if (!value) return 0;
  const parts = value.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

export async function loadAudioFeed(): Promise<{
  metadata: PodcastMetadata;
  episodes: Record<string, AudioEpisode>;
}> {
  const first = parseChannel(await text(config.feed.audioFeed));
  const lastPageUrl = first["atom:link"]?.find((link) => link["@_rel"] === "last")?.["@_href"];
  const pageCount = Math.min(
    20,
    Number(new URL(lastPageUrl ?? config.feed.audioFeed).searchParams.get("page") ?? 1),
  );
  const channels = [first];
  for (let page = 2; page <= pageCount; page++) {
    const url = new URL(config.feed.audioFeed);
    url.searchParams.set("page", String(page));
    channels.push(parseChannel(await text(url.href)));
  }

  const metadata: PodcastMetadata = {
    description: first["itunes:summary"],
    link: first.link,
    author: first["itunes:author"],
    copyright: first.copyright,
    language: first.language,
    image: first["itunes:image"]?.["@_href"],
    category: first["itunes:category"]?.["@_text"],
    subcategory: first["itunes:category"]?.["itunes:category"]?.["@_text"] ?? "",
    explicit: first["itunes:explicit"],
  };
  if (!metadata.description || !metadata.link || !metadata.image)
    throw new Error("Official podcast metadata is incomplete");

  const episodes: Record<string, AudioEpisode> = {};
  for (const channel of channels) {
    for (const item of Array.isArray(channel.item) ? channel.item : [channel.item]) {
      const guid = typeof item.guid === "string" ? item.guid : item.guid?.["#text"];
      const published = Date.parse(item.pubDate) / 1000;
      if (!guid || !item.title || !Number.isFinite(published)) continue;
      episodes[guid] = {
        guid,
        title: item.title,
        description: item.description ?? "",
        published,
        duration: durationSeconds(item["itunes:duration"]),
        link: item.link,
        image: item["itunes:image"]?.["@_href"],
      };
    }
  }
  return { metadata, episodes };
}
