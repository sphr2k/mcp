import { toolDefinitionMap } from "./generated/tools.js";

export type SplitwiseEnv = { SPLITWISE_SESSION_COOKIE?: string };

const origin = "https://secure.splitwise.com";
const base = "/api/v3.0";
const timeoutMs = 15_000;
const pageSize = 100;
/** One search reads at most this many expenses, then returns next_offset to continue. */
const scanLimit = 500;

/** Messages are fixed texts: they never carry response bodies, headers or secrets. */
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: "authentication" | "not_found" | "upstream" | "validation" | "configuration",
    message: string,
  ) {
    super(message);
  }
}

const expired = () =>
  new ApiError(
    401,
    "authentication",
    "Splitwise rejected the session. Renew SPLITWISE_SESSION_COOKIE from a logged-in browser.",
  );

type Session = { cookie: string; csrf?: string };

async function get(url: URL, { cookie, csrf }: Session, accept: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Cookie: `_splitwise_session=${cookie}`,
        Accept: accept,
        ...(csrf && { "X-CSRF-Token": csrf }),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ApiError(502, "upstream", "Splitwise is unreachable.");
  }
  if (response.status === 401) throw expired();
  if (response.status === 403 || response.status === 404)
    throw new ApiError(404, "not_found", "Splitwise has no such item for this account.");
  if (!response.ok && (response.status < 300 || response.status >= 400))
    throw new ApiError(502, "upstream", `Splitwise answered with HTTP ${response.status}.`);
  return response;
}

/** Reads the token from `<meta name="csrf-token" content="…">` in the application's page. */
async function extractCsrfToken(page: Response): Promise<string | undefined> {
  let token: string | undefined;
  await new HTMLRewriter()
    .on('meta[name="csrf-token"]', {
      element(element) {
        token ??= element.getAttribute("content") || undefined;
      },
    })
    .transform(page)
    .text();
  return token;
}

/**
 * The logged-out page carries a CSRF token too, so a token does not prove a valid session.
 * The API does: it answers 401 without one.
 */
async function openSession(cookie: string | undefined): Promise<Session> {
  // Cookie octets only, so the value cannot add another cookie or header.
  if (!cookie || !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(cookie))
    throw new ApiError(503, "configuration", "SPLITWISE_SESSION_COOKIE is missing or invalid.");
  let url = new URL("/", origin);
  // The page may redirect to the application, but never to another origin or the login.
  for (let hop = 0; hop < 4; hop++) {
    const response = await get(url, { cookie }, "text/html");
    if (response.status >= 300) {
      const location = response.headers.get("location") ?? "";
      const next = URL.canParse(location, url.href) ? new URL(location, url) : undefined;
      if (next?.origin !== origin)
        throw new ApiError(502, "upstream", "Splitwise redirected to an unexpected location.");
      if (/^\/(login|users\/sign_in)\b/.test(next.pathname)) throw expired();
      url = next;
      continue;
    }
    if (!response.headers.get("content-type")?.startsWith("text/html"))
      throw new ApiError(502, "validation", "Splitwise returned an unexpected page.");
    const csrf = await extractCsrfToken(response);
    if (!csrf) throw new ApiError(502, "validation", "The Splitwise page has no CSRF token.");
    return { cookie, csrf };
  }
  throw new ApiError(502, "upstream", "Splitwise redirected too often.");
}

async function api(session: Session, path: string, query = new URLSearchParams()) {
  const url = new URL(base + path, origin);
  url.search = query.toString();
  const response = await get(url, session, "application/json");
  if (response.status >= 300)
    throw new ApiError(502, "upstream", "Splitwise redirected an API request.");
  const body: unknown = await response.json().catch(() => undefined);
  if (typeof body !== "object" || body === null)
    throw new ApiError(502, "validation", "Splitwise returned no JSON object.");
  return body;
}

type Expense = {
  description?: string | null;
  details?: string | null;
  category?: { name?: string } | null;
};

const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The web application requests get_expenses?visible=true&order=date, which leaves out
 * deleted expenses. Splitwise has no text search: that filter runs here, so offsets
 * count upstream expenses, not results.
 */
async function listExpenses(session: Session, params: URLSearchParams) {
  const needle = fold(params.get("query")?.trim() ?? "");
  const limit = Number(params.get("limit") ?? 20);
  let position = Number(params.get("offset") ?? 0);
  const upstream = new URLSearchParams({ visible: "true", order: "date" });
  for (const name of ["group_id", "friend_id", "dated_after"]) {
    const value = params.get(name);
    if (value !== null) upstream.set(name, value);
  }
  const lastDay = params.get("dated_before");
  if (lastDay) {
    // Splitwise excludes the day given as dated_before.
    const next = new Date(Date.parse(lastDay) + 86_400_000);
    upstream.set("dated_before", next.toISOString().slice(0, 10));
  }
  const results: Expense[] = [];
  const end = position + scanLimit;
  while (position < end) {
    upstream.set("limit", String(pageSize));
    upstream.set("offset", String(position));
    const { expenses } = (await api(session, "/get_expenses", upstream)) as {
      expenses?: Expense[];
    };
    if (!Array.isArray(expenses))
      throw new ApiError(502, "validation", "Splitwise returned no expense list.");
    for (const item of expenses) {
      const matches = [item.description, item.details, item.category?.name].some((text) =>
        fold(text ?? "").includes(needle),
      );
      // Stop in front of the first match that no longer fits: next_offset points at it.
      if (matches && results.length === limit) return { expenses: results, next_offset: position };
      if (matches) results.push(item);
      position++;
    }
    if (expenses.length < pageSize) return { expenses: results, next_offset: null };
  }
  return { expenses: results, next_offset: position };
}

type Schema = { properties?: Record<string, Schema>; items?: Schema; allOf?: Schema[] };

/**
 * Keeps only the fields the output schema declares and that have a value. next_offset
 * stays: its null marks the end of the list. The generated server validates the result.
 */
function pick(value: unknown, schema: Schema): unknown {
  const parts = (part: Schema): Schema[] => [part, ...(part.allOf ?? []).flatMap(parts)];
  if (Array.isArray(value)) {
    const items = parts(schema).find((part) => part.items)?.items;
    return items ? value.map((item) => pick(item, items)) : value;
  }
  if (typeof value !== "object" || value === null) return value;
  const properties = Object.assign({}, ...parts(schema).map((part) => part.properties));
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      Object.hasOwn(properties, key) && (item !== null || key === "next_offset")
        ? [[key, pick(item, properties[key])]]
        : [],
    ),
  );
}

const tools = [...toolDefinitionMap.values()].map((tool) => ({
  tool,
  path: new RegExp(`^${base}${tool.pathTemplate.replace(/\{[^}]+\}/g, "-?\\d+")}$`),
}));

/** Outbound hook of the generated MCP server: only the declared GET operations pass. */
export async function dispatch(env: SplitwiseEnv, url: URL, init: RequestInit): Promise<Response> {
  try {
    const match = tools.find(({ path }) => path.test(url.pathname));
    if (url.origin !== origin || init.method !== "GET" || !match)
      throw new ApiError(400, "validation", "Unsupported Splitwise API request.");
    const session = await openSession(env.SPLITWISE_SESSION_COOKIE);
    const body =
      match.tool.name === "list_expenses"
        ? await listExpenses(session, url.searchParams)
        : await api(session, url.pathname.slice(base.length));
    return Response.json(pick(body, match.tool.outputSchema));
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return Response.json({ error: error.kind, message: error.message }, { status: error.status });
  }
}
