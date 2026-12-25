import { afterEach, expect, spyOn, test } from "bun:test";
import worker from "./index";
import { SplitwiseClient, extractCsrfToken } from "./splitwise";

const session = "fixture-session%2Bvalue--0";
const csrf = "fixture-csrf-token";
const page = `<html><head><meta name="csrf-param" content="authenticity_token" /><meta name="csrf-token" content="${csrf}" /></head></html>`;
const html = (body = page) => new Response(body, { headers: { "content-type": "text/html" } });

const expense = (id: number, extra: object = {}) => ({
  id,
  group_id: 7,
  description: `Expense ${id}`,
  cost: "10.0",
  currency_code: "EUR",
  date: "2026-01-02T00:00:00Z",
  users: [{ user_id: 1, paid_share: "10.0", owed_share: "5.0", net_balance: "5.0" }],
  ...extra,
});

let mock: ReturnType<typeof spyOn> | undefined;
afterEach(() => mock?.mockRestore());
function upstream(api: (url: URL) => Response, home: (url: URL) => Response = () => html()) {
  const calls: { url: URL; init: RequestInit }[] = [];
  mock = spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    return url.pathname.startsWith("/api/") ? api(url) : home(url);
  }) as never);
  return calls;
}
const list = (all: object[]) => (url: URL) => {
  const offset = Number(url.searchParams.get("offset"));
  return Response.json({
    expenses: all.slice(offset, offset + Number(url.searchParams.get("limit"))),
  });
};

async function rpc(method: string, params: object, env: object = {}) {
  const response = await worker.fetch(
    new Request("https://fixture.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { SPLITWISE_SESSION_COOKIE: session, ...env },
    { access: {} } as never,
  );
  return { status: response.status, text: await response.text() };
}

test("reads the CSRF token from the meta element", async () => {
  expect(await extractCsrfToken(html())).toBe(csrf);
  expect(await extractCsrfToken(html("<html></html>"))).toBeUndefined();
});

test("sends session and CSRF token to the pinned origin and loads the token once", async () => {
  const calls = upstream(() => Response.json({ user: { id: 1, first_name: "Ada" } }));
  const client = new SplitwiseClient(session);
  await client.currentUser();
  await client.currentUser();
  expect(calls.map(({ url }) => url.href)).toEqual([
    "https://secure.splitwise.com/",
    "https://secure.splitwise.com/api/v3.0/get_current_user",
    "https://secure.splitwise.com/api/v3.0/get_current_user",
  ]);
  expect(calls[1]!.init.headers).toEqual({
    Cookie: `_splitwise_session=${session}`,
    Accept: "application/json",
    "X-CSRF-Token": csrf,
  });
  expect(calls.every(({ init }) => init.redirect === "manual" && !init.method)).toBe(true);
});

test("follows a same-origin redirect but refuses login and other origins", async () => {
  const user = () => Response.json({ user: { id: 1 } });
  const to = (location: string) => (url: URL) =>
    url.pathname === "/" ? new Response(null, { status: 302, headers: { location } }) : html();
  upstream(user, to("/dashboard"));
  expect(await new SplitwiseClient(session).currentUser()).toEqual({ id: 1 });
  upstream(user, to("/login"));
  expect(new SplitwiseClient(session).currentUser()).rejects.toMatchObject({
    kind: "authentication",
  });
  const calls = upstream(user, to("https://evil.example/"));
  await expect(new SplitwiseClient(session).currentUser()).rejects.toMatchObject({
    kind: "upstream",
  });
  expect(calls).toHaveLength(1);
});

test.each([
  ["authentication", () => Response.json({ error: "not logged in" }, { status: 401 })],
  ["not_found", () => Response.json({ errors: {} }, { status: 404 })],
  ["upstream", () => new Response("", { status: 502 })],
  ["validation", () => html()],
  ["validation", () => Response.json({ user: { id: "1" } })],
])("reports %s errors", async (kind, api) => {
  upstream(api);
  await expect(new SplitwiseClient(session).currentUser()).rejects.toMatchObject({ kind });
});

test("pages through matches without losing or repeating any", async () => {
  const all = Array.from({ length: 230 }, (_, i) =>
    expense(i, i % 50 === 0 ? { description: "Café" } : i === 51 ? { deleted_at: "x" } : {}),
  );
  const calls = upstream(list(all));
  const client = new SplitwiseClient(session);
  const search = { query: "CAFE", group_id: 7, dated_after: "2026-01-01", limit: 2 };
  const seen: number[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const result = await client.expenses({ ...search, offset });
    seen.push(...result.expenses.map(({ id }) => id));
    offset = result.next_offset;
  }
  expect(seen).toEqual([0, 50, 100, 150, 200]);
  expect(calls[1]!.url.search).toBe("?group_id=7&dated_after=2026-01-01&limit=100&offset=0");
  const deleted = await client.expenses({ query: "expense 51", limit: 5, offset: 0 });
  expect(deleted).toEqual({ expenses: [], next_offset: null });
});

test("one search reads at most 500 expenses", async () => {
  const calls = upstream(list(Array.from({ length: 900 }, (_, i) => expense(i))));
  const result = await new SplitwiseClient(session).expenses({
    query: "no match",
    limit: 5,
    offset: 0,
  });
  expect(result).toEqual({ expenses: [], next_offset: 500 });
  expect(calls).toHaveLength(6);
});

test("the MCP server lists only read-only tools", async () => {
  const { text } = await rpc("tools/list", {});
  const names = [...text.matchAll(/"name":"([a-z_]+)"/g)].map(([, name]) => name);
  expect(names.sort()).toEqual([
    "get_current_user",
    "get_expense",
    "get_group",
    "list_expenses",
    "list_friends",
    "list_groups",
  ]);
  expect(text.match(/"readOnlyHint":true/g)).toHaveLength(6);
});

test("tool results and errors contain no secrets and no undeclared fields", async () => {
  upstream(() =>
    Response.json({ group: { id: 7, name: "Trip", invite_link: "https://invite.example" } }),
  );
  const good = await rpc("tools/call", { name: "get_group", arguments: { group_id: 7 } });
  expect(good.text).toContain("Trip");
  expect(good.text).not.toContain("invite.example");
  mock!.mockRestore();
  upstream(() => Response.json({ error: `${session} ${csrf}` }, { status: 500 }));
  const bad = await rpc("tools/call", { name: "list_groups", arguments: {} });
  expect(bad.text).toContain('"isError":true');
  for (const { text } of [good, bad]) {
    expect(text).not.toContain(session);
    expect(text).not.toContain(csrf);
  }
});

test.each([undefined, "", "a; other=b", "a\r\nX: y"])(
  "refuses the session value %j without calling Splitwise",
  async (value) => {
    const calls = upstream(() => Response.json({}));
    const result = await rpc("tools/list", {}, { SPLITWISE_SESSION_COOKIE: value });
    expect(result.status).toBe(503);
    expect(calls).toHaveLength(0);
  },
);
