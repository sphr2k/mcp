import config from "../config.json";
import { renderRss } from "./rss";
import { discoverVideos, loadAudioFeed, loadEpisode } from "./sources";
import type { Env, FeedState } from "./types";

const KEY = "feed";
const BATCH_SIZE = 20;
const DAY = 24 * 60 * 60 * 1000;

async function readState(env: Env): Promise<FeedState> {
  const json = await env.FEED_STATE.get(KEY);
  const saved = json ? (JSON.parse(json) as Partial<FeedState>) : {};
  return {
    episodes: saved.episodes ?? {},
    audioEpisodes: saved.audioEpisodes ?? {},
    index: saved.index ?? {},
    metadata: saved.metadata ?? null,
    indexUpdatedAt: saved.indexUpdatedAt ?? "",
    metadataUpdatedAt: saved.metadataUpdatedAt ?? "",
    audioUpdatedAt: saved.audioUpdatedAt ?? "",
    updatedAt: saved.updatedAt ?? "",
  };
}

async function refresh(env: Env) {
  const state = await readState(env);
  const now = Date.now();
  let changed = false;

  if (!state.indexUpdatedAt || now - Date.parse(state.indexUpdatedAt) >= DAY) {
    state.index = { ...state.index, ...(await discoverVideos()) };
    state.indexUpdatedAt = new Date(now).toISOString();
    changed = true;
  }

  const missing = Object.entries(state.index)
    .filter(([id]) => !state.episodes[id])
    .slice(0, BATCH_SIZE);
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: Math.min(5, missing.length) }, async () => {
      while (next < missing.length) {
        const entry = missing[next++];
        if (!entry) break;
        try {
          state.episodes[entry[0]] = await loadEpisode(...entry);
          changed = true;
        } catch (error) {
          failed++;
          console.error(`Video ${entry[0]}: ${String(error).replace(/https?:\/\/\S+/g, "[URL]")}`);
        }
      }
    }),
  );

  if (!state.audioUpdatedAt || now - Date.parse(state.audioUpdatedAt) >= DAY) {
    try {
      const audio = await loadAudioFeed();
      state.metadata = audio.metadata;
      state.audioEpisodes = audio.episodes;
      state.metadataUpdatedAt = new Date(now).toISOString();
      state.audioUpdatedAt = state.metadataUpdatedAt;
      changed = true;
    } catch (error) {
      if (!Object.keys(state.audioEpisodes).length) throw error;
      console.warn("Audio feed refresh failed; keeping cached episodes");
    }
  }

  if (changed) {
    state.updatedAt = new Date().toISOString();
    await env.FEED_STATE.put(KEY, JSON.stringify(state));
  }
  return {
    episodes: Object.keys(state.episodes).length,
    audioEpisodes: Object.keys(state.audioEpisodes).length,
    discovered: Object.keys(state.index).length,
    failed,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/refresh" && request.method === "POST") {
      if (
        !env.REFRESH_TOKEN ||
        request.headers.get("Authorization") !== `Bearer ${env.REFRESH_TOKEN}`
      ) {
        return new Response("Unauthorized", { status: 401 });
      }
      return Response.json(await refresh(env));
    }
    if (path !== config.feed.path || request.method !== "GET")
      return new Response("Not found", { status: 404 });
    const state = await readState(env);
    if (
      !state.metadata ||
      !Object.keys(state.episodes).length ||
      !Object.keys(state.audioEpisodes).length
    ) {
      return new Response("Feed is initializing", {
        status: 503,
        headers: { "Retry-After": "600" },
      });
    }
    return new Response(renderRss(state), {
      headers: {
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await refresh(env);
  },
};
