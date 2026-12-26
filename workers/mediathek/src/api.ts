import { subtitleText } from "./subtitles";

// No configuration: the upstream is public and needs no key.
export type MediathekEnv = Record<never, never>;

const base = "https://mediathekviewweb.de/api";
const timeoutMs = 15_000;
const pageSize = 100;
/** One search reads at most this many entries, then returns next_offset to continue. */
const scanLimit = 500;
/** The upstream index serves no entries beyond this position. */
const indexLimit = 10_000;
const descriptionLength = 200;

/** Upstream fields can be empty strings or null. */
type Entry = {
  channel: string;
  topic: string;
  title: string;
  description?: string;
  timestamp: number;
  duration?: number | "" | null;
  size?: number | null;
  url_website?: string;
  url_subtitle?: string;
  url_video?: string;
  url_video_low?: string;
  url_video_hd?: string;
};

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: "not_found" | "upstream" | "validation",
    message: string,
  ) {
    super(message);
  }
}

async function request(name: string, url: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ApiError(502, "upstream", `${name} is unreachable.`);
  }
  if (!response.ok)
    throw new ApiError(502, "upstream", `${name} answered with HTTP ${response.status}.`);
  return response;
}

async function upstream<T>(path: string, body?: unknown): Promise<T> {
  const response = await request(
    "MediathekViewWeb",
    base + path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(502, "upstream", "MediathekViewWeb returned no JSON.");
  }
}

/** The film list marks variants only by a suffix in brackets. */
const variants = [
  ["audio_description", /audiodeskription|hörfassung|hörfilm|^AD$/i],
  ["sign_language", /gebärden|^(DGS|ÖGS)$/i],
  ["plain_language", /(klare|leichte|einfache)r? sprache/i],
  ["original_version", /original(version|fassung)|^(OV|OmU)$/i],
  ["subtitled", /untertitel/i],
] as const;

function variantOf({ topic, title }: Entry) {
  const labels = [...`${topic} ${title}`.matchAll(/\(([^()]*)\)/g)].map((match) => match[1]!);
  return variants.find(([, pattern]) => labels.some((label) => pattern.test(label)))?.[0];
}

/** JSON leaves out the undefined fields. */
const summary = (id: string, entry: Entry) => ({
  id,
  channel: entry.channel,
  topic: entry.topic,
  title: entry.title,
  description: entry.description || undefined,
  broadcast_at: new Date(entry.timestamp * 1000).toISOString(),
  duration_minutes: entry.duration ? Math.round(entry.duration / 60) : undefined,
  upcoming: entry.timestamp * 1000 > Date.now(),
  variant: variantOf(entry),
  has_subtitles: Boolean(entry.url_subtitle),
  website_url: entry.url_website || undefined,
});

const shorten = (text?: string) =>
  text && text.length > descriptionLength ? `${text.slice(0, descriptionLength)}…` : text;

const orders: Record<string, object> = {
  newest: { sortBy: "timestamp", sortOrder: "desc" },
  oldest: { sortBy: "timestamp", sortOrder: "asc" },
  longest: { sortBy: "duration", sortOrder: "desc" },
  shortest: { sortBy: "duration", sortOrder: "asc" },
  relevance: {},
};

/** Variants are hidden here, so offsets count upstream entries, not results. */
async function search(params: URLSearchParams) {
  const queries = [
    ["query", ["topic", "title"]],
    ["topic", ["topic"]],
    ["title", ["title"]],
    ["description", ["description"]],
  ].flatMap(([name, fields]) => {
    const query = params.get(name as string);
    return query ? [{ fields, query }] : [];
  });
  // Upstream joins equal fields with OR. The plain channel field matches prefixes (ZDF, ZDFinfo).
  for (const query of params.getAll("channels"))
    queries.push({ fields: ["channel.keyword"], query });
  const [shortest, longest] = [params.get("min_minutes"), params.get("max_minutes")];
  const search = {
    queries,
    ...orders[params.get("sort") ?? "newest"],
    future: params.get("include_upcoming") === "true",
    // Upstream excludes both bounds.
    ...(shortest && { duration_min: Number(shortest) * 60 - 1 }),
    ...(longest && { duration_max: Number(longest) * 60 + 1 }),
  };
  const includeVariants = params.get("include_variants") === "true";
  const limit = Number(params.get("limit") ?? 10);
  let position = Number(params.get("offset") ?? 0);
  const end = Math.min(position + scanLimit, indexLimit);
  const broadcasts: object[] = [];
  let total = 0;
  let hidden = 0;
  const page = (next_offset: number | null) => ({
    broadcasts,
    total,
    hidden_variants: hidden,
    next_offset,
  });
  while (position < end) {
    const size = Math.min(pageSize, end - position);
    const { result } = await upstream<{
      result: { results: (Entry & { id: string })[]; queryInfo: { totalResults: number } };
    }>("/query", { ...search, offset: position, size });
    total = result.queryInfo.totalResults;
    for (const entry of result.results) {
      const show = includeVariants || !variantOf(entry);
      // Stop in front of the first result that no longer fits: next_offset points at it.
      if (show && broadcasts.length === limit) return page(position);
      if (show)
        broadcasts.push({
          ...summary(entry.id, entry),
          description: shorten(entry.description || undefined),
        });
      else hidden++;
      position++;
    }
    if (result.results.length < size) return page(null);
  }
  return page(position < indexLimit ? position : null);
}

async function entry(id: string): Promise<Entry | undefined> {
  // One request per ID: the answer leaves out unknown IDs and names none.
  const { result } = await upstream<{ result: { results: Entry[] } }>("/entries", [id]);
  return result.results[0];
}

async function broadcasts(ids: string[]) {
  const found = await Promise.all(ids.map(async (id) => ({ id, entry: await entry(id) })));
  return {
    broadcasts: found.flatMap(({ id, entry }) =>
      entry
        ? [
            {
              ...summary(id, entry),
              video_urls: {
                low: entry.url_video_low || undefined,
                normal: entry.url_video || undefined,
                hd: entry.url_video_hd || undefined,
              },
              subtitle_url: entry.url_subtitle || undefined,
              size_mb: entry.size ? Math.round(entry.size / 1e6) : undefined,
            },
          ]
        : [],
    ),
    missing_ids: found.flatMap(({ id, entry }) => (entry ? [] : [id])),
  };
}

async function subtitles(params: URLSearchParams) {
  const broadcast = await entry(params.get("id")!);
  if (!broadcast) throw new ApiError(404, "not_found", "No broadcast has this ID.");
  if (!broadcast.url_subtitle)
    throw new ApiError(404, "not_found", "This broadcast has no subtitles.");
  const response = await request("The broadcaster's subtitle server", broadcast.url_subtitle);
  const { empty, ...text } = subtitleText(
    await response.text(),
    Number(params.get("from_minute") ?? 0),
    Number(params.get("max_characters") ?? 30_000),
  );
  if (empty) throw new ApiError(502, "upstream", "The subtitle file has no readable text.");
  return { title: broadcast.title, ...text };
}

/** Umlauts match their spelling with e, as in the upstream search. */
const fold = (text: string) =>
  text
    .toLowerCase()
    .replace(/[äöü]/g, (letter) => ({ ä: "ae", ö: "oe", ü: "ue" })[letter]!)
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "");

async function topics(params: URLSearchParams) {
  const channel = params.get("channel");
  const { topics } = await upstream<{ topics: string[] }>(
    "/topics" + (channel ? `?channel=${encodeURIComponent(channel)}` : ""),
  );
  const words = fold(params.get("query") ?? "").split(/\s+/);
  const matches = topics.filter((topic) => words.every((word) => fold(topic).includes(word)));
  return { topics: matches.slice(0, Number(params.get("limit") ?? 50)), total: matches.length };
}

const operations: Record<string, (params: URLSearchParams) => Promise<object>> = {
  "/search": search,
  "/broadcasts": (params) => broadcasts(params.getAll("ids")),
  "/subtitles": subtitles,
  "/topics": topics,
  "/channels": async () => ({
    channels: (await upstream<{ channels: string[] }>("/channels")).channels,
  }),
};

/** Outbound hook of the generated MCP server: runs the operation that openapi.yaml describes. */
export async function dispatch(
  _env: MediathekEnv,
  url: URL,
  _init: RequestInit,
): Promise<Response> {
  try {
    const operation = operations[url.href.slice(base.length).split("?")[0]!];
    if (!operation) throw new ApiError(400, "validation", "Unsupported request.");
    return Response.json(await operation(url.searchParams));
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return Response.json({ error: error.kind, message: error.message }, { status: error.status });
  }
}
