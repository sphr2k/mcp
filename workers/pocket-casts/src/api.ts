import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  RecordSchema,
  SyncUpdateRequestSchema,
  SyncUpdateResponseSchema,
  UserPodcastListRequestSchema,
  UserPodcastListResponseSchema,
} from "./generated/sync_api_pb.js";

const account = "https://api.pocketcasts.com";
const catalog = "https://podcast-api.pocketcasts.com";
const home = "973df93c-e4dc-41fb-879e-0c7b532ebb70";
const binary = "application/octet-stream";
const json = "application/json";
type Env = Record<string, string | undefined>;

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function upstream(url: string | URL, init: RequestInit = {}) {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(12000),
    ...init,
  });
  if (!response.ok)
    throw new ApiError(502, `Pocket Casts upstream returned HTTP ${response.status}.`);
  return response;
}

async function login(env: Env) {
  let profile: { username?: string; email?: string; password?: string } | undefined;
  try {
    profile = JSON.parse(env.POCKETS_CAST_CREDENTIALS ?? "{}");
  } catch {
    throw new ApiError(503, "Pocket Casts credentials are unavailable.");
  }
  const email = profile?.username || profile?.email;
  if (
    typeof email !== "string" ||
    !email ||
    typeof profile?.password !== "string" ||
    !profile.password
  ) {
    throw new ApiError(503, "Pocket Casts credentials are unavailable.");
  }
  const response = await upstream(account + "/user/login_pocket_casts", {
    method: "POST",
    headers: { "content-type": json },
    body: JSON.stringify({ email, password: profile.password, scope: "mobile" }),
  });
  const result = await response.json<{ accessToken?: string }>();
  if (!result.accessToken) throw new ApiError(502, "Pocket Casts did not return an access token.");
  return result.accessToken;
}

async function post(token: string, path: string, body: string | Uint8Array, contentType: string) {
  return upstream(account + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType, accept: contentType },
    body,
  });
}

async function library(token: string, withTitles = false) {
  const request = create(UserPodcastListRequestSchema, { m: "mobile" });
  const [response, metadata] = await Promise.all([
    post(token, "/user/podcast/list", toBinary(UserPodcastListRequestSchema, request), binary),
    withTitles ? post(token, "/user/podcast/list", "", json).catch(() => undefined) : undefined,
  ]);
  const body = fromBinary(
    UserPodcastListResponseSchema,
    new Uint8Array(await response.arrayBuffer()),
  );
  const web = await metadata
    ?.json<{ podcasts?: { uuid: string; title?: string }[] }>()
    .catch(() => undefined);
  return { ...body, titles: new Map(web?.podcasts?.map(({ uuid, title }) => [uuid, title])) };
}

async function syncCursor(token: string) {
  const response = await post(
    token,
    "/user/last_sync_at",
    JSON.stringify({ m: "mobile", v: 2 }),
    json,
  );
  const { lastSyncAt } = await response.json<{ lastSyncAt?: string | null }>();
  if (lastSyncAt === null || lastSyncAt === "") return 0n;
  const time = Date.parse(lastSyncAt ?? "");
  if (!Number.isFinite(time))
    throw new ApiError(502, "Pocket Casts did not return a usable sync cursor.");
  return BigInt(time);
}

async function sync(token: string, cursor: bigint, record: MessageInitShape<typeof RecordSchema>) {
  const request = create(SyncUpdateRequestSchema, {
    deviceUtcTimeMs: BigInt(Date.now()),
    lastModified: cursor,
    deviceId: "mcp-gateway-pocket-casts",
    records: [record],
  });
  const response = await post(
    token,
    "/user/sync/update",
    toBinary(SyncUpdateRequestSchema, request),
    binary,
  );
  fromBinary(SyncUpdateResponseSchema, new Uint8Array(await response.arrayBuffer()));
}

async function update(env: Env, path: string, init: RequestInit) {
  const token = await login(env);
  if (path === "/library" && init.method === "GET") {
    const { podcasts, folders, titles } = await library(token, true);
    return {
      podcasts: podcasts.map(({ uuid, folderUuid }) => ({
        uuid,
        title: titles.get(uuid),
        folderUuid: folderUuid && folderUuid !== home ? folderUuid : null,
      })),
      folders: folders.map(({ folderUuid, name }) => ({ folderUuid, name })),
    };
  }
  const cursor = await syncCursor(token);
  const { folders, podcasts } = await library(token);
  const input = JSON.parse(String(init.body ?? "{}"));
  if (path === "/folders" && init.method === "POST") {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 100) throw new ApiError(400, "Invalid folder name.");
    const existing = folders.find((folder) => folder.name === name);
    if (existing) return { folderUuid: existing.folderUuid, name };
    const folderUuid = crypto.randomUUID();
    await sync(token, cursor, {
      record: {
        case: "folder",
        value: {
          folderUuid,
          name,
          sortPosition: Math.max(0, ...folders.map((folder) => folder.sortPosition)) + 1,
          dateAdded: { seconds: BigInt(Math.floor(Date.now() / 1000)) },
        },
      },
    });
    if (!(await library(token)).folders.some((folder) => folder.folderUuid === folderUuid)) {
      throw new ApiError(502, "Pocket Casts did not confirm the new folder.");
    }
    return { folderUuid, name };
  }
  const match = /^\/podcasts\/([\da-f-]{36})\/folder$/i.exec(path);
  if (!match || init.method !== "PUT") throw new ApiError(404, "Unknown operation.");
  const uuid = match[1];
  const folderUuid = input.folderUuid === null ? home : input.folderUuid;
  if (folderUuid !== home && !folders.some((folder) => folder.folderUuid === folderUuid)) {
    throw new ApiError(404, "Pocket Casts folder not found.");
  }
  const podcast = podcasts.find((podcast) => podcast.uuid === uuid);
  if (!podcast) throw new ApiError(404, "Subscribed podcast not found.");
  if ((podcast.folderUuid || home) !== folderUuid) {
    await sync(token, cursor, {
      record: {
        case: "podcast",
        value: {
          uuid,
          folderUuid,
          subscribed: true,
          isDeleted: false,
          autoStartFrom: podcast.autoStartFrom,
          autoSkipLast: podcast.autoSkipLast,
          episodesSortOrder: podcast.episodesSortOrder,
          sortPosition: podcast.sortPosition,
          dateAdded: podcast.dateAdded,
        },
      },
    });
    const updated = (await library(token)).podcasts.find((podcast) => podcast.uuid === uuid);
    if (!updated || (updated.folderUuid || home) !== folderUuid) {
      throw new ApiError(502, "Pocket Casts did not confirm the podcast move.");
    }
  }
  return { podcastUuid: uuid, folderUuid: folderUuid === home ? null : folderUuid };
}

type Transcript = { url: string; type: string };
type Episode = {
  uuid: string;
  title: string;
  published?: string;
  transcripts?: Transcript[];
  pocket_casts_transcripts?: Transcript[];
};

async function transcriptPage(link: Transcript, offset: number) {
  const target = new URL(link.url);
  if (
    target.protocol !== "https:" ||
    target.port ||
    !/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/i.test(target.hostname) ||
    /\.(?:localhost|local|internal|test|invalid)$/i.test(target.hostname) ||
    target.username ||
    target.password ||
    !["text/vtt", "application/srt", "text/plain", "application/json"].includes(link.type)
  )
    return;
  const transcript = await fetch(target, {
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
  if (!transcript.ok || !transcript.body) return;
  const reader = transcript.body.pipeThrough(new TextDecoderStream()).getReader();
  const end = offset + 12000;
  let text = "";
  try {
    while (text.length <= end) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { text: text.slice(offset, end), nextOffset: text.length > end ? end : null };
}

async function readEpisodes(url: URL) {
  const match = /^\/podcasts\/([\da-f-]{36})\/episodes(?:\/([\da-f-]{36})\/transcript)?$/i.exec(
    url.pathname,
  );
  if (!match) throw new ApiError(404, "Unknown operation.");
  const [, podcastUuid, episodeUuid] = match;
  const response = await upstream(`${catalog}/mobile/show_notes/full/${podcastUuid}`, {
    redirect: "follow",
  });
  const metadata = await response.json<{ podcast: { episodes: Episode[] } }>();
  const { episodes } = metadata.podcast;
  if (!episodeUuid) {
    return {
      episodes: episodes
        .slice(0, 100)
        .map(({ uuid, title, published, transcripts, pocket_casts_transcripts }) => ({
          uuid,
          title,
          published,
          hasTranscript: Boolean(transcripts?.length || pocket_casts_transcripts?.length),
        })),
    };
  }
  const episode = episodes.find(({ uuid }) => uuid === episodeUuid);
  if (!episode) throw new ApiError(404, "Episode not found.");
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2_000_000)
    throw new ApiError(400, "Invalid transcript offset.");
  for (const [source, links] of [
    ["publisher", episode.transcripts],
    ["pocket_casts", episode.pocket_casts_transcripts],
  ] as const) {
    for (const link of links ?? []) {
      const page = await transcriptPage(link, offset).catch(() => undefined);
      if (page) return { title: episode.title, source, type: link.type, ...page };
    }
  }
  throw new ApiError(404, "Transcript unavailable.");
}

export async function dispatch(env: Env, url: URL, init: RequestInit): Promise<Response> {
  try {
    if (url.origin !== "https://pocket-casts.invalid")
      throw new ApiError(400, "Invalid API origin.");
    return Response.json(
      url.pathname.includes("/episodes") && init.method === "GET"
        ? await readEpisodes(url)
        : await update(env, url.pathname, init),
    );
  } catch (error) {
    return Response.json(
      { error: error instanceof ApiError ? error.message : "The Pocket Casts request failed." },
      { status: error instanceof ApiError ? error.status : 502 },
    );
  }
}
