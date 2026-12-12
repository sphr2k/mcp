import { indexRequest, transcriptIndexBinding } from "./transcript-index.js";
import {
  historyBinding,
  historyExportBinding,
  type ExportCredentials,
  firstHistoryYear,
  archiveSnapshots,
  archiveRows,
  createHistoryExport,
  historyYear,
  publishYear,
  readHistory,
  refreshHistory,
  type HistoryRow,
} from "./history.js";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  RecordSchema,
  SyncUserPlaylistSchema,
  EpisodesResponseSchema,
  PodcastsEpisodesRequestSchema,
  type EpisodeResponse,
  BookmarkRequestSchema,
  BookmarksResponseSchema,
  StarredEpisodesResponseSchema,
  UpNextSyncRequestSchema,
  UpNextResponseSchema,
  UserPlaylistListRequestSchema,
  UserPlaylistListResponseSchema,
  SyncUpdateRequestSchema,
  SyncUserFolderSchema,
  type PodcastFolder,
  type UserPodcastResponse,
  SyncUpdateResponseSchema,
  UserPodcastListRequestSchema,
  UserPodcastListResponseSchema,
  UserPodcastResponseSchema,
} from "./generated/sync_api_pb.js";

const account = "https://api.pocketcasts.com";
const catalog = "https://podcast-api.pocketcasts.com";
const home = "973df93c-e4dc-41fb-879e-0c7b532ebb70";
const binary = "application/octet-stream";
const json = "application/json";
export type HistoryEnv = { [historyBinding]?: R2Bucket; [historyExportBinding]?: R2Bucket };
type Env = Record<string, string | undefined> &
  HistoryEnv & { [transcriptIndexBinding]?: DurableObjectNamespace };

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
    profile = JSON.parse(env.POCKET_CASTS_CREDENTIALS ?? "{}");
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
    ?.json<{ podcasts?: { uuid: string; title?: string; author?: string; slug?: string }[] }>()
    .catch(() => undefined);
  return {
    ...body,
    metadata: new Map(
      web?.podcasts?.map(({ uuid, title, author, slug }) => [uuid, { title, author, slug }]),
    ),
  };
}

export async function transcriptScope(credentials?: string) {
  const token = await login({ POCKET_CASTS_CREDENTIALS: credentials });
  const { podcasts, metadata } = await library(token, true);
  return podcasts.map(({ uuid }) => ({ uuid, title: metadata.get(uuid)?.title }));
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

type SyncRecord = MessageInitShape<typeof RecordSchema>;

async function sync(token: string, cursor: bigint, ...records: SyncRecord[]) {
  const request = create(SyncUpdateRequestSchema, {
    deviceUtcTimeMs: BigInt(Date.now()),
    lastModified: cursor,
    deviceId: "mcp-gateway-pocket-casts",
    records,
  });
  const response = await post(
    token,
    "/user/sync/update",
    toBinary(SyncUpdateRequestSchema, request),
    binary,
  );
  fromBinary(SyncUpdateResponseSchema, new Uint8Array(await response.arrayBuffer()));
}

// The official Android client maps these palette slots to filter01 through filter12.
const folderColors = [
  "red",
  "orange",
  "yellow",
  "lime",
  "light-blue",
  "purple",
  "pink",
  "gray",
  "lavender",
  "teal",
  "blue",
  "brown",
] as const;

function folderResult({
  folderUuid,
  name,
  color,
}: Pick<PodcastFolder, "folderUuid" | "name" | "color">) {
  return { folderUuid, name, color: folderColors[color] ?? null, colorId: color };
}

function folderName(input: unknown) {
  const name = typeof input === "string" ? input.trim() : "";
  if (!name || name.length > 100) throw new ApiError(400, "Invalid folder name.");
  return name;
}

function folderColorId(color: unknown): number {
  const id = folderColors.findIndex((entry) => entry === color);
  if (id < 0) throw new ApiError(400, "Invalid Pocket Casts folder color.");
  return id;
}

async function writeFolder(
  token: string,
  cursor: bigint,
  folder: MessageInitShape<typeof SyncUserFolderSchema> & {
    folderUuid: string;
    name: string;
    color: number;
  },
) {
  await sync(token, cursor, { record: { case: "folder", value: folder } });
  const confirmed = (await library(token)).folders.find(
    ({ folderUuid }) => folderUuid === folder.folderUuid,
  );
  if (!confirmed || confirmed.name !== folder.name || confirmed.color !== folder.color) {
    throw new ApiError(502, "Pocket Casts did not confirm the folder update.");
  }
  return folderResult(confirmed);
}

function podcastFolderRecord(
  podcast: Pick<UserPodcastResponse, "uuid"> & Partial<UserPodcastResponse>,
  folderUuid: string,
  subscribed = true,
): SyncRecord {
  return {
    record: {
      case: "podcast",
      value: {
        uuid: podcast.uuid,
        folderUuid,
        subscribed,
        isDeleted: !subscribed,
        autoStartFrom: podcast.autoStartFrom,
        autoSkipLast: podcast.autoSkipLast,
        episodesSortOrder: podcast.episodesSortOrder,
        sortPosition: podcast.sortPosition,
        dateAdded: podcast.dateAdded,
      },
    },
  };
}

function folderSyncRecord(
  folder: PodcastFolder,
  sortPosition = folder.sortPosition,
  isDeleted = false,
): SyncRecord {
  return {
    record: {
      case: "folder",
      value: {
        folderUuid: folder.folderUuid,
        name: folder.name,
        color: folder.color,
        sortPosition,
        podcastsSortType: folder.podcastsSortType,
        dateAdded: folder.dateAdded,
        isDeleted,
      },
    },
  };
}

type Library = Awaited<ReturnType<typeof library>>;

function homeGrid({ folders, podcasts }: Library) {
  return [
    ...folders.map((folder) => ({
      kind: "folder" as const,
      uuid: folder.folderUuid,
      value: folder,
      position: folder.sortPosition,
    })),
    ...podcasts
      .filter(({ folderUuid }) => !folderUuid || folderUuid === home)
      .map((podcast) => ({
        kind: "podcast" as const,
        uuid: podcast.uuid,
        value: podcast,
        position: podcast.sortPosition ?? 0,
      })),
  ].sort((a, b) => a.position - b.position || a.uuid.localeCompare(b.uuid));
}

async function reorderHomeGrid(token: string, cursor: bigint, current: Library, ids: string[]) {
  const grid = homeGrid(current);
  const items = new Map(grid.map((item) => [item.uuid, item]));
  const order = ids.map((uuid) => items.get(uuid));
  if (new Set(ids).size !== ids.length || order.some((item) => !item)) {
    throw new ApiError(
      400,
      "Provide unique UUIDs for folders and podcasts currently on the home grid.",
    );
  }
  const selected = new Set(ids);
  const next = [
    ...order.filter((item) => item !== undefined),
    ...grid.filter(({ uuid }) => !selected.has(uuid)),
  ];
  const records = next.flatMap((item, index) => {
    if (item.position === index) return [];
    return [
      item.kind === "folder"
        ? folderSyncRecord(item.value, index)
        : podcastFolderRecord({ ...item.value, sortPosition: index }, home),
    ];
  });
  if (records.length) {
    await sync(token, cursor, ...records);
    const confirmed = homeGrid(await library(token));
    if (
      confirmed.length !== next.length ||
      next.some((item, index) => item.uuid !== confirmed[index]?.uuid)
    ) {
      throw new ApiError(502, "Pocket Casts did not confirm the requested home grid order.");
    }
  }
  return {
    order: next.map(({ kind, uuid }, sortPosition) => ({ kind, uuid, sortPosition })),
    displaySort: "drag-and-drop",
  };
}

async function deleteFolder(
  token: string,
  cursor: bigint,
  folderUuid: string,
  folder: PodcastFolder | undefined,
  podcasts: UserPodcastResponse[],
) {
  if (folderUuid === home) throw new ApiError(400, "The Pocket Casts home grid cannot be deleted.");
  const members = podcasts.filter((podcast) => podcast.folderUuid === folderUuid);
  if (!folder && !members.length) return { folderUuid, deleted: true, movedPodcasts: 0 };

  const records = members.map((podcast) => podcastFolderRecord(podcast, home));
  if (folder) records.push(folderSyncRecord(folder, folder.sortPosition, true));
  await sync(token, cursor, ...records);

  const updated = await library(token);
  const updatedPodcasts = new Map(updated.podcasts.map((podcast) => [podcast.uuid, podcast]));
  if (
    updated.folders.some((folder) => folder.folderUuid === folderUuid) ||
    updated.podcasts.some((podcast) => podcast.folderUuid === folderUuid) ||
    members.some(({ uuid }) => {
      const updatedPodcast = updatedPodcasts.get(uuid);
      return !updatedPodcast || (updatedPodcast.folderUuid || home) !== home;
    })
  ) {
    throw new ApiError(502, "Pocket Casts did not confirm the folder deletion and podcast moves.");
  }
  return { folderUuid, deleted: true, movedPodcasts: members.length };
}

async function updateSubscription(
  token: string,
  cursor: bigint,
  podcastUuid: string,
  subscribe: boolean,
  current: Library,
) {
  const podcast = current.podcasts.find(({ uuid }) => uuid === podcastUuid);
  if (Boolean(podcast) === subscribe) return { podcastUuid, subscribed: subscribe };
  if (subscribe) {
    const matches = await upstream(catalog + "/mobile/show_notes/full/" + podcastUuid, {
      redirect: "follow",
    });
    const data = await matches.json<{ podcast?: { uuid?: string } }>();
    if (data.podcast?.uuid !== podcastUuid)
      throw new ApiError(404, "Pocket Casts podcast not found.");
  }
  const entry =
    podcast ??
    create(UserPodcastResponseSchema, {
      uuid: podcastUuid,
      dateAdded: { seconds: BigInt(Math.floor(Date.now() / 1000)) },
      sortPosition: Math.max(-1, ...homeGrid(current).map(({ position }) => position)) + 1,
    });
  await sync(token, cursor, podcastFolderRecord(entry, home, subscribe));
  if ((await library(token)).podcasts.some(({ uuid }) => uuid === podcastUuid) !== subscribe) {
    throw new ApiError(502, "Pocket Casts did not confirm the subscription change.");
  }
  return { podcastUuid, subscribed: subscribe };
}

async function update(env: Env, path: string, init: RequestInit) {
  const token = await login(env);
  if (path === "/library" && init.method === "GET") {
    const current = await library(token, true);
    const { podcasts, folders, metadata } = current;
    return {
      podcasts: podcasts.map(({ uuid, folderUuid }) => ({
        uuid,
        ...metadata.get(uuid),
        folderUuid: folderUuid && folderUuid !== home ? folderUuid : null,
      })),
      folders: folders.map(folderResult),
      homeGrid: homeGrid(current).map(({ kind, uuid, position }) => ({
        kind,
        uuid,
        sortPosition: position,
      })),
    };
  }
  const cursor = await syncCursor(token);
  const current = await library(token);
  const { folders, podcasts } = current;
  const input = JSON.parse(String(init.body ?? "{}"));
  if (path === "/home-grid/order" && init.method === "PUT") {
    return reorderHomeGrid(token, cursor, current, input.order);
  }
  const subscription = /^\/subscriptions\/([\da-f-]{36})$/i.exec(path);
  if (subscription && (init.method === "PUT" || init.method === "DELETE")) {
    return updateSubscription(
      token,
      cursor,
      subscription[1].toLowerCase(),
      init.method === "PUT",
      current,
    );
  }
  if (path === "/folders" && init.method === "POST") {
    const name = folderName(input.name);
    const color = input.color === undefined ? 0 : folderColorId(input.color);
    const existing = folders.find((folder) => folder.name === name);
    if (existing) {
      if (input.color !== undefined && existing.color !== color) {
        throw new ApiError(
          409,
          "A folder with this name already has a different color. Use edit_folder to change it.",
        );
      }
      return folderResult(existing);
    }
    return writeFolder(token, cursor, {
      folderUuid: crypto.randomUUID(),
      name,
      color,
      sortPosition: Math.max(0, ...folders.map((folder) => folder.sortPosition)) + 1,
      dateAdded: { seconds: BigInt(Math.floor(Date.now() / 1000)) },
    });
  }
  const folderMatch = /^\/folders\/([\da-f-]{36})$/i.exec(path);
  if (folderMatch && init.method === "DELETE") {
    const folderUuid = folderMatch[1].toLowerCase();
    return deleteFolder(
      token,
      cursor,
      folderUuid,
      folders.find((folder) => folder.folderUuid === folderUuid),
      podcasts,
    );
  }
  if (folderMatch && init.method === "PATCH") {
    const folder = folders.find(({ folderUuid }) => folderUuid === folderMatch[1]);
    if (!folder) throw new ApiError(404, "Pocket Casts folder not found.");
    if (input.name === undefined && input.color === undefined) {
      throw new ApiError(400, "Provide a folder name or color.");
    }
    const name = input.name === undefined ? folder.name : folderName(input.name);
    const color = input.color === undefined ? folder.color : folderColorId(input.color);
    return folder.name === name && folder.color === color
      ? folderResult(folder)
      : writeFolder(token, cursor, {
          folderUuid: folder.folderUuid,
          name,
          color,
          sortPosition: folder.sortPosition,
          podcastsSortType: folder.podcastsSortType,
          dateAdded: folder.dateAdded,
        });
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
    await sync(token, cursor, podcastFolderRecord(podcast, folderUuid));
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

function page<T>(items: T[], url: URL) {
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 100);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new ApiError(400, "Invalid page offset or limit.");
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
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
    const { items, ...pagination } = page(episodes, url);
    return {
      ...pagination,
      episodes: items.map(({ uuid, title, published, transcripts, pocket_casts_transcripts }) => ({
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

async function yearHistory(token: string, year: number): Promise<HistoryRow[]> {
  const response = await post(
    token,
    "/history/year",
    JSON.stringify({ version: "1", year, count: false }),
    json,
  );
  const data = await response.json<{ history?: { changes?: unknown[] }; count?: number }>();
  const changes = data.history?.changes;
  if (!Array.isArray(changes)) {
    if (data.count === 0) return [];
    throw new ApiError(502, "Pocket Casts returned an invalid history response.");
  }
  const entries = new Map<string, HistoryRow>();
  for (const change of changes as {
    action?: number;
    episode?: string;
    podcast?: string;
    title?: string;
    modifiedAt?: string | number;
  }[]) {
    if (change?.action !== 1) continue;
    const timestamp = change.modifiedAt;
    const time =
      typeof timestamp === "number" || (typeof timestamp === "string" && /^\d+$/.test(timestamp))
        ? Number(timestamp)
        : Date.parse(timestamp ?? "");
    if (
      typeof change.episode !== "string" ||
      typeof change.podcast !== "string" ||
      !Number.isFinite(time)
    ) {
      throw new ApiError(502, "Pocket Casts returned an invalid listening history entry.");
    }
    const modifiedAt = new Date(time).toISOString();
    entries.set(`${change.episode}/${modifiedAt}`, {
      episodeUuid: change.episode,
      podcastUuid: change.podcast,
      title: typeof change.title === "string" ? change.title : "",
      modifiedAt,
    });
  }
  return [...entries.values()].sort(
    (a, b) =>
      b.modifiedAt.localeCompare(a.modifiedAt) || a.episodeUuid.localeCompare(b.episodeUuid),
  );
}

async function enrichPlayback(token: string, rows: HistoryRow[]) {
  const key = (podcastUuid: string, episodeUuid: string) =>
    `${podcastUuid.toLowerCase()}/${episodeUuid.toLowerCase()}`;
  const pairs = [
    ...new Map(rows.map((row) => [key(row.podcastUuid, row.episodeUuid), row])).values(),
  ];
  const playback = new Map<string, EpisodeResponse>();
  // Limit both response size and the fan-out across upstream requests.
  const batchSize = 100;
  const batches = Array.from({ length: Math.ceil(pairs.length / batchSize) }, (_, index) =>
    pairs.slice(index * batchSize, (index + 1) * batchSize),
  );
  for (let index = 0; index < batches.length; index += 4) {
    await Promise.all(
      batches.slice(index, index + 4).map(async (batch) => {
        const request = create(PodcastsEpisodesRequestSchema, {
          episodeUuids: batch.map(({ episodeUuid }) => episodeUuid),
          podcastUuids: batch.map(({ podcastUuid }) => podcastUuid),
        });
        const response = await post(
          token,
          "/user/episodes",
          toBinary(PodcastsEpisodesRequestSchema, request),
          binary,
        );
        const result = fromBinary(
          EpisodesResponseSchema,
          new Uint8Array(await response.arrayBuffer()),
        );
        if (result.total > result.episodes.length)
          throw new ApiError(502, "Pocket Casts truncated the episode status response.");
        for (const episode of result.episodes)
          playback.set(key(episode.podcastUuid, episode.uuid), episode);
      }),
    );
  }
  return rows.map((row) => {
    const matching = playback.get(key(row.podcastUuid, row.episodeUuid));
    return {
      ...row,
      durationSeconds:
        matching && matching.duration > 0 ? matching.duration : (row.durationSeconds ?? null),
      // These scalar fields default to zero on the wire. A known playing status establishes a saved state.
      playedUpToSeconds:
        matching &&
        (matching.playedUpTo > 0 || matching.playingStatus > 0) &&
        matching.playedUpTo >= 0
          ? matching.playedUpTo
          : (row.playedUpToSeconds ?? null),
      playingStatus:
        matching && [1, 2, 3].includes(matching.playingStatus)
          ? matching.playingStatus
          : (row.playingStatus ?? null),
    };
  });
}

function historyBucket(env: HistoryEnv): R2Bucket {
  const bucket = env[historyBinding];
  if (!bucket) throw new ApiError(503, "Pocket Casts history storage is unavailable.");
  return bucket;
}

export async function weeklyHistory(env: Env, scheduledTime: number) {
  const bucket = historyBucket(env);
  const token = await login(env);
  await refreshHistory(bucket, new Date(scheduledTime).getUTCFullYear(), async (year) =>
    enrichPlayback(token, await yearHistory(token, year)),
  );
}

function playbackTotals(rows: HistoryRow[]) {
  let episodesWithStatus = 0;
  let episodesWithPosition = 0;
  let episodesMarkedPlayed = 0;
  let savedPositionSeconds = 0;
  for (const row of rows) {
    if (row.playingStatus != null) episodesWithStatus++;
    if (row.playingStatus === 3) episodesMarkedPlayed++;
    if (row.playedUpToSeconds != null) {
      episodesWithPosition++;
      savedPositionSeconds += row.playedUpToSeconds;
    }
  }
  return {
    episodesWithStatus,
    episodesWithPosition,
    episodesMarkedPlayed,
    savedPositionSeconds,
    markedPlayedRate: episodesWithStatus ? episodesMarkedPlayed / episodesWithStatus : null,
  };
}

async function listeningStats(env: Env, bucket: R2Bucket, url: URL, current: number) {
  const days = Number(url.searchParams.get("days") ?? 180);
  if (!Number.isInteger(days) || days < 1 || days > 3650)
    throw new ApiError(400, "Provide a listening window from 1 to 3650 days.");
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const [{ podcasts, metadata }, archive] = await Promise.all([
    login(env).then((token) => library(token, true)),
    archiveSnapshots(bucket, firstHistoryYear, current),
  ]);
  const followed = new Map(
    podcasts.map(({ uuid, folderUuid, dateAdded }) => [
      uuid.toLowerCase(),
      {
        podcastUuid: uuid,
        title: metadata.get(uuid)?.title,
        folderUuid: folderUuid && folderUuid !== home ? folderUuid : null,
        subscribedAt: dateAdded ? new Date(Number(dateAdded.seconds) * 1000).toISOString() : null,
        episodes: new Set<string>(),
        playback: new Map<string, { row: HistoryRow; syncedAt: string }>(),
        recent: new Set<string>(),
        lastListenedAt: null as string | null,
      },
    ]),
  );
  for (const snapshot of archive.snapshots) {
    for (const row of await archiveRows(bucket, snapshot)) {
      const podcast = followed.get(row.podcastUuid.toLowerCase());
      if (!podcast) continue;
      const episode = row.episodeUuid.toLowerCase();
      podcast.episodes.add(episode);
      const previous = podcast.playback.get(episode);
      if (
        (row.playingStatus != null || row.playedUpToSeconds != null) &&
        (!previous || previous.syncedAt < snapshot.syncedAt)
      )
        podcast.playback.set(episode, { row, syncedAt: snapshot.syncedAt });
      if (row.modifiedAt >= cutoff) podcast.recent.add(episode);
      if (!podcast.lastListenedAt || row.modifiedAt > podcast.lastListenedAt)
        podcast.lastListenedAt = row.modifiedAt;
    }
  }
  const ranked = [...followed.values()]
    .map(({ episodes, recent, playback, ...info }) => ({
      ...info,
      episodesInArchive: episodes.size,
      episodesInWindow: recent.size,
      playbackInArchive: playbackTotals([...playback.values()].map(({ row }) => row)),
      playbackInWindow: playbackTotals(
        [...recent].flatMap((episode) => {
          const sample = playback.get(episode);
          return sample ? [sample.row] : [];
        }),
      ),
    }))
    .sort(
      (a, b) =>
        a.episodesInWindow - b.episodesInWindow ||
        (a.lastListenedAt ?? "").localeCompare(b.lastListenedAt ?? "") ||
        a.podcastUuid.localeCompare(b.podcastUuid),
    );
  const { items, ...pagination } = page(ranked, url);
  return {
    ...pagination,
    days,
    cutoff,
    podcasts: items,
    withoutRecordedHistory: ranked.filter((podcast) => podcast.episodesInArchive === 0).length,
    inactiveWithHistory: ranked.filter(
      (podcast) => podcast.episodesInArchive > 0 && podcast.episodesInWindow === 0,
    ).length,
    archivedYears: archive.snapshots.map(({ year }) => year),
    playbackEnrichedYears: archive.snapshots
      .filter(({ playbackEnriched }) => playbackEnriched)
      .map(({ year }) => year),
    missingYears: archive.missingYears,
    snapshotTimes: archive.snapshots.map(({ year, syncedAt }) => ({ year, syncedAt })),
  };
}

async function historyRequest(env: Env, url: URL, init: RequestInit) {
  const bucket = historyBucket(env);
  const current = new Date().getUTCFullYear();
  if (url.pathname === "/history/stats" && init.method === "GET")
    return listeningStats(env, bucket, url, current);
  if (url.pathname === "/history/export" && init.method === "POST") {
    const input = JSON.parse(String(init.body ?? "{}"));
    const fromYear = historyYear(input.fromYear ?? firstHistoryYear, current);
    const toYear = historyYear(input.toYear ?? current, current);
    const format = input.format ?? "ndjson.gz";
    if (!fromYear || !toYear || fromYear > toYear || !["ndjson", "ndjson.gz"].includes(format))
      throw new ApiError(400, "Invalid archive date range or format.");
    const podcastUuid =
      input.podcastUuid === undefined ? undefined : uuidList([input.podcastUuid], 1)[0];
    const exports = env[historyExportBinding];
    const exportBucketName = env.HISTORY_EXPORT_BUCKET_NAME;
    let credentials: Partial<ExportCredentials> = {};
    try {
      credentials = JSON.parse(env.POCKET_CASTS_EXPORT_SIGNER ?? "{}") ?? {};
    } catch {
      throw new ApiError(503, "Pocket Casts export signing is unavailable.");
    }
    const { accountId, accessKeyId, secretAccessKey } = credentials;
    if (
      !exports ||
      typeof exportBucketName !== "string" ||
      !/^[a-z0-9][a-z0-9-]*$/.test(exportBucketName) ||
      typeof accountId !== "string" ||
      !/^[a-f0-9]{32}$/.test(accountId) ||
      typeof accessKeyId !== "string" ||
      !accessKeyId ||
      typeof secretAccessKey !== "string" ||
      !secretAccessKey
    )
      throw new ApiError(503, "Pocket Casts export signing is unavailable.");
    const { snapshots, missingYears } = await archiveSnapshots(bucket, fromYear, toYear);
    if (missingYears.length)
      throw new ApiError(409, `Missing archive snapshots for ${missingYears.join(", ")}.`);
    try {
      return await createHistoryExport(
        bucket,
        exports,
        exportBucketName,
        { accountId, accessKeyId, secretAccessKey },
        snapshots,
        podcastUuid,
        format === "ndjson.gz",
      );
    } catch (error) {
      if (error instanceof RangeError && error.message === "Export exceeds the size limit.")
        throw new ApiError(413, "Export is too large. Select fewer years or a single podcast.");
      throw error;
    }
  }
  if (url.pathname === "/history/refresh" && init.method === "POST") {
    const input = JSON.parse(String(init.body ?? "{}"));
    const year = historyYear(input.year ?? current, current);
    if (!year) throw new ApiError(400, "Invalid history year.");
    const token = await login(env);
    return publishYear(bucket, year, async (year) => {
      if (!input.playbackOnly) return enrichPlayback(token, await yearHistory(token, year));
      const {
        snapshots: [snapshot],
      } = await archiveSnapshots(bucket, year, year);
      if (!snapshot) throw new ApiError(404, "No history snapshot available for this year.");
      return enrichPlayback(token, await archiveRows(bucket, snapshot));
    });
  }
  if (url.pathname !== "/history" || init.method !== "GET")
    throw new ApiError(404, "Unknown operation.");
  const year = historyYear(Number(url.searchParams.get("year") ?? current), current);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 50);
  if (
    !year ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new ApiError(400, "Invalid history query.");
  }
  const result = await readHistory(
    bucket,
    year,
    offset,
    limit,
    url.searchParams.get("podcastUuid") ?? undefined,
  );
  if (!result) throw new ApiError(404, "No history snapshot available for this year.");
  return result;
}

type AccountEpisode = {
  uuid?: string;
  podcastUuid?: string;
  title?: string;
  url?: string;
  published?: string;
  slug?: string;
  podcastSlug?: string;
  playingStatus?: number;
  isArchived?: boolean;
  isDeleted?: boolean;
};

async function accountEpisode(token: string, uuid: string) {
  const response = await post(token, "/user/episode", JSON.stringify({ uuid }), json);
  const episode = await response.json<AccountEpisode>();
  if (episode.uuid !== uuid || !episode.podcastUuid)
    throw new ApiError(404, "Pocket Casts episode not found.");
  return { ...episode, uuid, podcastUuid: episode.podcastUuid };
}

async function patchEpisode(
  token: string,
  uuid: string,
  input: { played?: boolean; archived?: boolean; starred?: boolean },
) {
  const original = await accountEpisode(token, uuid);
  const modified = BigInt(Date.now());
  const status = input.played === undefined ? undefined : input.played ? 3 : 1;
  const { archived, starred } = input;
  const originalStarred = starred === undefined ? undefined : await isStarred(token, uuid);
  const originalArchived = original.isArchived ?? original.isDeleted ?? false;
  if (
    (status === undefined || original.playingStatus === status) &&
    (archived === undefined || originalArchived === archived) &&
    originalStarred === starred
  ) {
    return {
      episodeUuid: uuid,
      podcastUuid: original.podcastUuid,
      played: original.playingStatus === 3,
      archived: originalArchived,
      starred: originalStarred,
    };
  }
  const cursor = await syncCursor(token);
  await sync(token, cursor, {
    record: {
      case: "episode",
      value: {
        uuid,
        podcastUuid: original.podcastUuid,
        playingStatus: status,
        playingStatusModified: status === undefined ? undefined : modified,
        starred,
        starredModified: starred === undefined ? undefined : modified,
        isDeleted: archived,
        isDeletedModified: archived === undefined ? undefined : modified,
      },
    },
  });
  const result = await accountEpisode(token, uuid);
  const isArchived = result.isArchived ?? result.isDeleted ?? false;
  const confirmedStarred = starred === undefined ? undefined : await isStarred(token, uuid);
  if (
    (status !== undefined && result.playingStatus !== status) ||
    (archived !== undefined && isArchived !== archived) ||
    confirmedStarred !== starred
  ) {
    throw new ApiError(502, "Pocket Casts did not confirm the episode status change.");
  }
  return {
    episodeUuid: uuid,
    podcastUuid: result.podcastUuid,
    played: result.playingStatus === 3,
    archived: isArchived,
    starred: confirmedStarred,
  };
}

const deviceId = "mcp-gateway-pocket-casts";

async function queueSync(
  token: string,
  change?: MessageInitShape<typeof UpNextSyncRequestSchema>["upNext"],
) {
  const request = create(UpNextSyncRequestSchema, {
    deviceTime: BigInt(Date.now()),
    version: "2",
    model: "mobile",
    deviceId,
    upNext: change ?? { serverModified: 0n },
  });
  const result = await post(
    token,
    "/up_next/sync",
    toBinary(UpNextSyncRequestSchema, request),
    binary,
  );
  return fromBinary(UpNextResponseSchema, new Uint8Array(await result.arrayBuffer()));
}

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function uuidList(value: unknown, maximum: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    !value.every((id) => typeof id === "string" && uuidPattern.test(id))
  )
    throw new ApiError(400, "Provide a valid list of episode UUIDs.");
  const ids = value.map((id: string) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new ApiError(400, "Episode UUIDs must be unique.");
  return ids;
}

async function reorderQueue(token: string, order: string[]) {
  const { episodes, serverModified } = await queueSync(token);
  const [playing, ...queued] = episodes;
  // Mobile sync reserves the first position for the player, ahead of the actual queue.
  const playingId = playing?.uuid.toLowerCase();
  const requested =
    order.length === episodes.length && order[0] === playingId ? order.slice(1) : order;
  const current = new Map(queued.map((episode) => [episode.uuid.toLowerCase(), episode]));
  if (requested.length !== queued.length || requested.some((uuid) => !current.has(uuid)))
    throw new ApiError(
      409,
      "Provide every queued episode exactly once and keep the player episode first if included.",
    );
  if (!requested.some((uuid, index) => uuid !== queued[index].uuid.toLowerCase()))
    return { episodes: await upNext(token) };
  if (serverModified <= 0n) throw new ApiError(502, "Pocket Casts did not provide a queue cursor.");
  const sorted = [playing, ...requested.map((uuid) => current.get(uuid)!)].map(
    ({ uuid, title, url, podcast, published }) => ({ uuid, title, url, podcast, published }),
  );
  await queueSync(token, {
    serverModified,
    // Android uses the replace action to send an explicitly ordered queue.
    changes: [{ action: 5, modified: BigInt(Date.now()), episodes: sorted }],
  });
  const confirmed = await queueSync(token);
  if (
    sorted.length !== confirmed.episodes.length ||
    sorted.some(
      ({ uuid }, index) => uuid.toLowerCase() !== confirmed.episodes[index].uuid.toLowerCase(),
    )
  )
    throw new ApiError(502, "Pocket Casts did not confirm the requested Up Next order.");
  return { episodes: await upNext(token) };
}

async function starredEpisodes(token: string) {
  const response = await post(token, "/starred/list", new Uint8Array(), binary);
  return fromBinary(StarredEpisodesResponseSchema, new Uint8Array(await response.arrayBuffer()))
    .episodes;
}

async function isStarred(token: string, uuid: string) {
  return (await starredEpisodes(token)).some((episode) => episode.uuid.toLowerCase() === uuid);
}

async function bookmarks(token: string) {
  const request = toBinary(BookmarkRequestSchema, create(BookmarkRequestSchema));
  const result = await post(token, "/user/bookmark/list", request, binary);
  return fromBinary(BookmarksResponseSchema, new Uint8Array(await result.arrayBuffer())).bookmarks;
}

function titleInput(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200)
    throw new ApiError(400, "Provide a title between 1 and 200 characters.");
  return value.trim();
}

function bookmarkView(bookmark: Awaited<ReturnType<typeof bookmarks>>[number]) {
  const { bookmarkUuid, podcastUuid, episodeUuid, time, title } = bookmark;
  return { bookmarkUuid, podcastUuid, episodeUuid, time, title };
}

async function bookmarkRequest(token: string, url: URL, init: RequestInit) {
  const current = await bookmarks(token);
  if (init.method === "GET" && url.pathname === "/bookmarks") {
    const episodeUuid = url.searchParams.get("episodeUuid");
    const { items, ...pagination } = page(
      current.filter(
        (b) => !episodeUuid || b.episodeUuid.toLowerCase() === episodeUuid.toLowerCase(),
      ),
      url,
    );
    return { ...pagination, bookmarks: items.map(bookmarkView) };
  }
  const input = JSON.parse(String(init.body ?? "{}"));
  const now = new Date();
  const modified = BigInt(now.getTime());
  const id = url.pathname.split("/")[2]?.toLowerCase();
  const original = current.find((b) => b.bookmarkUuid.toLowerCase() === id);
  const deleting = init.method === "DELETE";
  let value: MessageInitShape<typeof import("./generated/sync_api_pb.js").SyncUserBookmarkSchema>;
  if (init.method === "POST" && url.pathname === "/bookmarks") {
    const episodeUuid = uuidList([input.episodeUuid], 1)[0];
    const time = input.time;
    const title = titleInput(input.title);
    if (!Number.isInteger(time) || time < 0 || time > 2147483647)
      throw new ApiError(400, "Provide a valid bookmark time in seconds.");
    const existing = current.find(
      (b) => b.episodeUuid.toLowerCase() === episodeUuid && b.time === time && b.title === title,
    );
    if (existing) return bookmarkView(existing);
    const episode = await accountEpisode(token, episodeUuid);
    value = {
      bookmarkUuid: crypto.randomUUID(),
      episodeUuid,
      podcastUuid: episode.podcastUuid,
      createdAt: timestampFromDate(now),
      time,
      title,
      titleModified: modified,
      isDeleted: false,
      isDeletedModified: modified,
    };
  } else {
    if (!id || !uuidPattern.test(id) || (!deleting && init.method !== "PATCH"))
      throw new ApiError(404, "Unknown bookmark operation.");
    if (!original) {
      if (deleting) return { bookmarkUuid: id, deleted: true };
      throw new ApiError(404, "Bookmark not found.");
    }
    const { bookmarkUuid, episodeUuid, podcastUuid, createdAt, time } = original;
    value = { bookmarkUuid, episodeUuid, podcastUuid, createdAt, time };
    if (deleting) Object.assign(value, { isDeleted: true, isDeletedModified: modified });
    else Object.assign(value, { title: titleInput(input.title), titleModified: modified });
    if (!deleting && original.title === value.title) return bookmarkView(original);
  }
  await sync(token, await syncCursor(token), { record: { case: "bookmark", value } });
  const confirmed = (await bookmarks(token)).find(
    (b) => b.bookmarkUuid.toLowerCase() === value.bookmarkUuid?.toLowerCase(),
  );
  if (deleting && !confirmed) return { bookmarkUuid: id, deleted: true };
  if (!deleting && confirmed && confirmed.title === value.title && confirmed.time === value.time)
    return bookmarkView(confirmed);
  throw new ApiError(502, "Pocket Casts did not confirm the bookmark change.");
}

async function playlists(token: string) {
  const request = create(UserPlaylistListRequestSchema, { m: "mobile", v: "2" });
  const result = await post(
    token,
    "/user/playlist/list",
    toBinary(UserPlaylistListRequestSchema, request),
    binary,
  );
  return fromBinary(
    UserPlaylistListResponseSchema,
    new Uint8Array(await result.arrayBuffer()),
  ).playlists.filter((playlist) => !playlist.isDeleted);
}

type Playlist = Awaited<ReturnType<typeof playlists>>[number];

function playlistId(playlist: Playlist) {
  return playlist.originalUuid || playlist.uuid;
}

type PlaylistRecord = MessageInitShape<typeof SyncUserPlaylistSchema>;
type SmartRules = {
  allPodcasts?: boolean;
  podcastUuids?: string[];
  releaseDays?: number;
  unplayed?: boolean;
  partiallyPlayed?: boolean;
  finished?: boolean;
  starred?: boolean;
  showArchived?: boolean;
};
type PlaylistInput = {
  title?: string;
  episodeUuids?: string[];
  folderUuid?: string;
  smartRules?: SmartRules;
};

function playlistPodcasts(value?: string) {
  return (value ?? "")
    .split(",")
    .filter(Boolean)
    .map((id) => id.toLowerCase())
    .sort();
}

async function folderPlaylistId(folderUuid: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode("mcp-gateway:folder-smart-playlist:" + folderUuid.toLowerCase()),
    ),
  );
  digest[6] = (digest[6] & 15) | 128;
  digest[8] = (digest[8] & 63) | 128;
  const hex = [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function folderMembers(library: Library, folderUuid: string) {
  return library.podcasts
    .filter(({ folderUuid: id }) => id?.toLowerCase() === folderUuid)
    .map(({ uuid }) => uuid.toLowerCase())
    .sort();
}

function smartPlaylistRecord(
  uuid: string,
  title: string,
  original: Playlist | undefined,
  rules: SmartRules,
  position?: number,
): PlaylistRecord {
  const ids =
    rules.podcastUuids === undefined ? undefined : uuidList(rules.podcastUuids, 2000).sort();
  if (ids?.length === 0 || (rules.allPodcasts === false && !ids && !original?.podcastUuids))
    throw new ApiError(400, "A restricted Smart Playlist requires at least one podcast.");
  if (rules.allPodcasts && ids)
    throw new ApiError(400, "Choose all podcasts or specify individual podcast UUIDs.");
  const days = rules.releaseDays;
  if (days !== undefined && ![0, 1, 3, 7, 14, 31].includes(days))
    throw new ApiError(400, "Unsupported release date window.");
  return {
    uuid,
    originalUuid: uuid,
    title,
    manual: false,
    isDeleted: false,
    sortPosition: original?.sortPosition ?? position,
    sortType: original?.sortType ?? 0,
    iconId: original?.iconId ?? 0,
    allPodcasts: rules.allPodcasts ?? (ids ? false : (original?.allPodcasts ?? true)),
    podcastUuids: rules.allPodcasts ? "" : (ids?.join(",") ?? original?.podcastUuids ?? ""),
    audioVideo: original?.audioVideo ?? 0,
    downloaded: original?.downloaded ?? true,
    notDownloaded: original?.notDownloaded ?? true,
    unplayed: rules.unplayed ?? original?.unplayed ?? true,
    partiallyPlayed: rules.partiallyPlayed ?? original?.partiallyPlayed ?? false,
    finished: rules.finished ?? original?.finished ?? false,
    starred: rules.starred ?? original?.starred ?? false,
    showArchived: rules.showArchived ?? original?.showArchived ?? false,
    filterHours: days === undefined ? (original?.filterHours ?? 0) : days * 24,
    filterDuration: original?.filterDuration ?? false,
    longerThan: original?.longerThan,
    shorterThan: original?.shorterThan,
  };
}

function confirmsSmartPlaylist(actual: Playlist, expected: PlaylistRecord) {
  return (
    !actual.manual &&
    actual.title === expected.title &&
    playlistPodcasts(actual.podcastUuids).join(",") === (expected.podcastUuids ?? "") &&
    (actual.allPodcasts ?? true) === expected.allPodcasts &&
    (actual.filterHours ?? 0) === expected.filterHours &&
    Boolean(actual.unplayed) === expected.unplayed &&
    Boolean(actual.partiallyPlayed) === expected.partiallyPlayed &&
    Boolean(actual.finished) === expected.finished &&
    Boolean(actual.starred) === expected.starred &&
    Boolean(actual.showArchived) === expected.showArchived
  );
}

async function writeSmartPlaylists(token: string, records: PlaylistRecord[]) {
  if (!records.length) return [];
  await sync(
    token,
    await syncCursor(token),
    ...records.map((value): SyncRecord => ({ record: { case: "playlist", value } })),
  );
  const current = new Map(
    (await playlists(token)).map((item) => [playlistId(item).toLowerCase(), item]),
  );
  return records.map((record) => {
    const confirmed = current.get(record.uuid!.toLowerCase());
    if (!confirmed || !confirmsSmartPlaylist(confirmed, record))
      throw new ApiError(502, "Pocket Casts did not confirm the Smart Playlist update.");
    return confirmed;
  });
}

export async function syncFolderPlaylists(credentials?: string) {
  const token = await login({ POCKET_CASTS_CREDENTIALS: credentials });
  const [collection, current] = await Promise.all([library(token), playlists(token)]);
  const managed = new Map(
    current.filter((p) => !p.manual).map((p) => [playlistId(p).toLowerCase(), p]),
  );
  const updates: PlaylistRecord[] = [];
  for (const folder of collection.folders) {
    const id = await folderPlaylistId(folder.folderUuid);
    const original = managed.get(id);
    if (!original) continue;
    const podcastUuids = folderMembers(collection, folder.folderUuid.toLowerCase());
    if (
      podcastUuids.length &&
      (original.allPodcasts ||
        playlistPodcasts(original.podcastUuids).join(",") !== podcastUuids.join(","))
    )
      updates.push(smartPlaylistRecord(id, original.title, original, { podcastUuids }));
  }
  await writeSmartPlaylists(token, updates);
}

async function smartPlaylistRequest(
  token: string,
  input: PlaylistInput,
  current: Playlist[],
  original?: Playlist,
) {
  if (input.episodeUuids !== undefined)
    throw new ApiError(400, "Smart Playlists use rules instead of episode UUIDs.");
  let target = original;
  let folderTitle: string | undefined;
  let id = original ? playlistId(original) : crypto.randomUUID();
  let rules = { ...input.smartRules };
  if (input.folderUuid !== undefined) {
    if (original) throw new ApiError(400, "Set the folder when creating the Smart Playlist.");
    if (!uuidPattern.test(input.folderUuid)) throw new ApiError(400, "Invalid folder UUID.");
    const folderUuid = input.folderUuid.toLowerCase();
    const collection = await library(token);
    const folder = collection.folders.find((item) => item.folderUuid?.toLowerCase() === folderUuid);
    if (!folder) throw new ApiError(404, "Folder not found.");
    const podcastUuids = folderMembers(collection, folderUuid);
    if (!podcastUuids.length) throw new ApiError(409, "The folder is empty.");
    if (rules.podcastUuids !== undefined || rules.allPodcasts !== undefined)
      throw new ApiError(400, "The folder determines which podcasts to include.");
    id = await folderPlaylistId(folderUuid);
    target = current.find((item) => playlistId(item).toLowerCase() === id);
    if (target?.manual) throw new ApiError(409, "The folder playlist ID is already in use.");
    folderTitle = folder.name + " · Neu";
    rules = { releaseDays: target ? undefined : 14, ...rules, podcastUuids };
  } else if (original && (rules.podcastUuids !== undefined || rules.allPodcasts !== undefined)) {
    const collection = await library(token);
    const ids = await Promise.all(
      collection.folders.map(({ folderUuid }) => folderPlaylistId(folderUuid)),
    );
    if (ids.includes(id.toLowerCase()))
      throw new ApiError(409, "Change podcast membership in the linked folder.");
  }
  const title = titleInput(input.title ?? target?.title ?? folderTitle);
  const position = Math.max(0, ...current.map((item) => item.sortPosition ?? 0)) + 1;
  const record = smartPlaylistRecord(id, title, target, rules, position);
  if (target && confirmsSmartPlaylist(target, record)) return playlistView(target);
  const [updated] = await writeSmartPlaylists(token, [record]);
  return playlistView(updated);
}

function playlistView(playlist: Playlist) {
  const { title, manual, sortPosition, episodeOrder } = playlist;
  return {
    playlistUuid: playlistId(playlist),
    title,
    manual: Boolean(manual),
    sortPosition,
    episodeUuids: episodeOrder,
    ...(manual
      ? {}
      : {
          smartRules: {
            allPodcasts: playlist.allPodcasts ?? true,
            podcastUuids: playlistPodcasts(playlist.podcastUuids),
            releaseDays: (playlist.filterHours ?? 0) / 24,
            unplayed: Boolean(playlist.unplayed),
            partiallyPlayed: Boolean(playlist.partiallyPlayed),
            finished: Boolean(playlist.finished),
            starred: Boolean(playlist.starred),
            showArchived: Boolean(playlist.showArchived),
          },
        }),
  };
}

async function playlistRequest(token: string, url: URL, init: RequestInit) {
  const current = await playlists(token);
  const collection = url.pathname === "/playlists";
  if (collection && init.method === "GET") {
    const { items, ...pagination } = page(current, url);
    return { ...pagination, playlists: items.map(playlistView) };
  }
  const creating = collection && init.method === "POST";
  const deleting = !collection && init.method === "DELETE";
  const id = url.pathname.split("/")[2]?.toLowerCase();
  if (
    !creating &&
    (!id || !uuidPattern.test(id) || !["GET", "PATCH", "DELETE"].includes(String(init.method)))
  )
    throw new ApiError(404, "Unknown playlist operation.");
  const original = current.find((playlist) => playlistId(playlist).toLowerCase() === id);
  if (!creating && !original) {
    if (deleting) return { playlistUuid: id, deleted: true };
    throw new ApiError(404, "Playlist not found.");
  }
  if (original && init.method === "GET") return playlistView(original);
  const input = JSON.parse(String(init.body ?? "{}")) as PlaylistInput;
  if (original && !original.manual && deleting) {
    const uuid = playlistId(original);
    const value = { ...smartPlaylistRecord(uuid, original.title, original, {}), isDeleted: true };
    await sync(token, await syncCursor(token), { record: { case: "playlist", value } });
    if (
      (await playlists(token)).some((item) => playlistId(item).toLowerCase() === uuid.toLowerCase())
    )
      throw new ApiError(502, "Pocket Casts did not confirm the Smart Playlist deletion.");
    return { playlistUuid: uuid, deleted: true };
  }
  if (original?.manual && input.smartRules !== undefined)
    throw new ApiError(400, "Create a Smart Playlist to use rules.");
  if (
    (original && !original.manual) ||
    (creating && (input.smartRules !== undefined || input.folderUuid !== undefined))
  )
    return smartPlaylistRequest(token, input, current, original);
  const uuid = original ? playlistId(original) : crypto.randomUUID();
  const title = creating || input.title !== undefined ? titleInput(input.title) : original!.title;
  const previous = original?.episodeOrder ?? [];
  const order = input.episodeUuids === undefined ? previous : uuidList(input.episodeUuids, 1000);
  const newIds = order.filter(
    (episodeUuid) => !previous.some((id) => id.toLowerCase() === episodeUuid),
  );
  if (newIds.length > 40) throw new ApiError(400, "Add at most 40 new episodes per request.");
  const episodes = [];
  for (let index = 0; index < newIds.length; index += 5) {
    const batch = await Promise.all(
      newIds.slice(index, index + 5).map((id) => accountEpisode(token, id)),
    );
    for (const episode of batch) {
      const published = new Date(episode.published ?? "");
      if (!Number.isFinite(published.getTime()) || !episode.title)
        throw new ApiError(
          502,
          "Pocket Casts did not provide the fields needed for a playlist episode.",
        );
      episodes.push({
        episode: episode.uuid,
        podcast: episode.podcastUuid,
        title: episode.title,
        url: episode.url,
        added: BigInt(Date.now()),
        published: timestampFromDate(published),
        podcastSlug: episode.podcastSlug,
        episodeSlug: episode.slug,
      });
    }
  }
  const orderChanged =
    order.length !== previous.length || order.some((item, index) => item !== previous[index]);
  if (
    original &&
    !deleting &&
    !orderChanged &&
    title === original.title &&
    (input.episodeUuids === undefined || original.sortType === 4)
  )
    return playlistView(original);
  // Like Android, send the complete order and metadata for newly added episodes.
  const value = {
    uuid,
    originalUuid: uuid,
    title,
    manual: true,
    isDeleted: deleting,
    episodeOrder: deleting ? previous : order,
    episodes,
    sortType: creating || input.episodeUuids !== undefined ? 4 : original?.sortType,
    sortPosition:
      original?.sortPosition ?? Math.max(0, ...current.map((item) => item.sortPosition ?? 0)) + 1,
    iconId: original?.iconId,
    showArchived: original?.showArchived,
    allPodcasts: original?.allPodcasts,
    podcastUuids: original?.podcastUuids,
    audioVideo: original?.audioVideo,
    notDownloaded: original?.notDownloaded,
    downloaded: original?.downloaded,
    finished: original?.finished,
    partiallyPlayed: original?.partiallyPlayed,
    unplayed: original?.unplayed,
    starred: original?.starred,
    filterHours: original?.filterHours,
    filterDuration: original?.filterDuration,
    longerThan: original?.longerThan,
    shorterThan: original?.shorterThan,
  };
  await sync(token, await syncCursor(token), { record: { case: "playlist", value } });
  const confirmed = (await playlists(token)).find(
    (p) => playlistId(p).toLowerCase() === uuid.toLowerCase(),
  );
  if (deleting && !confirmed) return { playlistUuid: uuid, deleted: true };
  if (
    !deleting &&
    confirmed?.manual &&
    confirmed.title === title &&
    confirmed.episodeOrder.length === order.length &&
    confirmed.episodeOrder.every(
      (item, index) => item.toLowerCase() === order[index].toLowerCase(),
    ) &&
    (input.episodeUuids === undefined || confirmed.sortType === 4)
  )
    return playlistView(confirmed);
  throw new ApiError(502, "Pocket Casts did not confirm the playlist change.");
}

type QueueEpisode = { uuid: string; podcast?: string; title?: string; published?: string };

async function upNext(token: string): Promise<QueueEpisode[]> {
  const response = await post(
    token,
    "/up_next/list",
    JSON.stringify({ model: "webplayer", version: 2 }),
    json,
  );
  const data = await response.json<{
    episodes?: QueueEpisode[] | Record<string, QueueEpisode>;
    order?: string[];
  }>();
  const { episodes, order } = data;
  if (Array.isArray(episodes)) {
    return episodes.map(({ uuid, podcast, title, published }) => ({
      uuid,
      podcast,
      title,
      published,
    }));
  }
  if (Array.isArray(order)) {
    return order.map((uuid) => {
      const match = episodes?.[uuid];
      return { uuid, podcast: match?.podcast, title: match?.title, published: match?.published };
    });
  }
  throw new ApiError(502, "Pocket Casts returned an invalid Up Next queue.");
}

async function queueRequest(token: string, url: URL, init: RequestInit) {
  if (url.pathname === "/up-next" && init.method === "PUT")
    return reorderQueue(token, uuidList(JSON.parse(String(init.body ?? "{}")).order, 1000));
  if (url.pathname === "/up-next" && init.method === "GET")
    return { episodes: await upNext(token) };
  const id = /^\/up-next\/([\da-f-]{36})$/i.exec(url.pathname)?.[1]?.toLowerCase();
  if (!id) throw new ApiError(404, "Unknown Up Next operation.");
  if (init.method === "DELETE") {
    const queue = await upNext(token);
    if (!queue.some(({ uuid }) => uuid === id)) return { episodes: queue };
    await post(token, "/up_next/remove", JSON.stringify({ version: 2, uuids: [id] }), json);
  } else if (init.method === "PUT") {
    const input = JSON.parse(String(init.body ?? "{}"));
    const episode = await accountEpisode(token, id);
    if (!episode.title || !episode.url || !episode.published)
      throw new ApiError(
        502,
        "Pocket Casts did not provide the fields needed to queue this episode.",
      );
    const path = input.position === "last" ? "/up_next/play_last" : "/up_next/play_next";
    await post(
      token,
      path,
      JSON.stringify({
        version: 2,
        episode: {
          uuid: id,
          title: episode.title,
          url: episode.url,
          published: episode.published,
          podcast: episode.podcastUuid,
        },
      }),
      json,
    );
  } else {
    throw new ApiError(404, "Unknown Up Next operation.");
  }
  const episodes = await upNext(token);
  if (episodes.some(({ uuid }) => uuid === id) !== (init.method === "PUT")) {
    throw new ApiError(502, "Pocket Casts did not confirm the Up Next change.");
  }
  return { episodes };
}

async function searchPodcasts(term: string) {
  const response = await upstream(catalog + "/discover/search", {
    method: "POST",
    headers: { "content-type": json },
    body: JSON.stringify({ term }),
  });
  const matches =
    await response.json<{ uuid: string; title: string; author?: string; slug?: string }[]>();
  return {
    podcasts: matches
      .slice(0, 40)
      .map(({ uuid, title, author, slug }) => ({ uuid, title, author, slug })),
  };
}

export async function dispatch(env: Env, url: URL, init: RequestInit): Promise<Response> {
  try {
    if (url.origin !== "https://pocket-casts.invalid")
      throw new ApiError(400, "Invalid API origin.");
    if (
      init.method === "GET" &&
      ["/transcripts/search", "/transcripts/status"].includes(url.pathname)
    ) {
      const index = env[transcriptIndexBinding];
      if (!index) throw new ApiError(503, "Transcript index is unavailable.");
      return indexRequest(index, url.pathname.slice("/transcripts".length) + url.search);
    }
    if (url.pathname === "/search" && init.method === "GET") {
      const term = url.searchParams.get("term")?.trim();
      if (!term) throw new ApiError(400, "Provide a podcast search term.");
      return Response.json(await searchPodcasts(term));
    }
    if (url.pathname === "/starred" && init.method === "GET") {
      const episodes = await starredEpisodes(await login(env));
      const { items, ...pagination } = page(episodes, url);
      return Response.json({
        ...pagination,
        episodes: items.map(({ uuid, podcastUuid, isDeleted }) => ({
          uuid,
          podcastUuid,
          archived: isDeleted,
        })),
      });
    }
    if (url.pathname === "/bookmarks" || url.pathname.startsWith("/bookmarks/"))
      return Response.json(await bookmarkRequest(await login(env), url, init));
    if (url.pathname === "/playlists" || url.pathname.startsWith("/playlists/"))
      return Response.json(await playlistRequest(await login(env), url, init));
    if (url.pathname === "/up-next" || url.pathname.startsWith("/up-next/")) {
      return Response.json(await queueRequest(await login(env), url, init));
    }
    const episodeStatus = /^\/episodes\/([\da-f-]{36})\/status$/i.exec(url.pathname);
    if (episodeStatus && init.method === "PATCH") {
      return Response.json(
        await patchEpisode(
          await login(env),
          episodeStatus[1].toLowerCase(),
          JSON.parse(String(init.body ?? "{}")),
        ),
      );
    }
    if (url.pathname.startsWith("/history"))
      return Response.json(await historyRequest(env, url, init));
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
