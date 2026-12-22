import { expect, test } from "bun:test";
import worker from "./src/index";
import type { AudioEpisode, Env, Episode, FeedState } from "./src/types";

const HOUR = 60 * 60;
const video: Episode = {
  id: "abcd1234",
  article: "https://example.invalid/video",
  title: "Talk mit Gast & Co",
  description: "Video",
  published: 1_700_000_000,
  duration: HOUR,
  media: "https://example.invalid/video.mp4",
  size: 42,
};
const audio: AudioEpisode = {
  guid: "audio-1",
  title: "Gast & Co im Gespräch",
  description: "Audio",
  published: video.published + HOUR,
  duration: HOUR + 60,
  link: "https://example.invalid/audio",
};
const state: FeedState = {
  episodes: { [video.id]: video, short: { ...video, id: "short", duration: 60 } },
  audioEpisodes: { [audio.guid]: audio },
  index: {},
  metadata: {
    description: "Beschreibung",
    link: "https://example.invalid",
    author: "Autor",
    copyright: "Copyright",
    language: "de",
    image: "https://example.invalid/cover.jpg",
    category: "News",
    subcategory: "Politics",
    explicit: "false",
  },
  indexUpdatedAt: "",
  metadataUpdatedAt: "",
  audioUpdatedAt: "",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function env(saved: FeedState | null): Env {
  return {
    REFRESH_TOKEN: "fixture",
    FEED_STATE: {
      get: () => Promise.resolve(saved && JSON.stringify(saved)),
      put: () => Promise.resolve(),
    },
  };
}
const get = (path: string, saved: FeedState | null = state, init?: RequestInit) =>
  worker.fetch(new Request(`https://feed.invalid${path}`, init), env(saved));

test("serves full conversations with the matching audio metadata", async () => {
  const response = await get("/spitzengespraech-video.xml");
  expect(response.headers.get("Content-Type")).toContain("application/rss+xml");
  const body = await response.text();
  expect(body.match(/<item>/g)).toHaveLength(1);
  expect(body).toContain('<guid isPermaLink="false">audio-1</guid>');
  expect(body).toContain("<title>Gast &amp; Co im Gespräch</title>");
  expect(body).toContain('<enclosure url="https://example.invalid/video.mp4" length="42"');
});

test("reports an empty cache as temporary", async () => {
  expect((await get("/spitzengespraech-video.xml", null)).status).toBe(503);
});

test("refresh needs the token", async () => {
  expect((await get("/refresh", state, { method: "POST" })).status).toBe(401);
  expect((await get("/refresh")).status).toBe(404);
});
