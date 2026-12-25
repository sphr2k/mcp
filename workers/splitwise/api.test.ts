import { afterEach, expect, spyOn, test } from "bun:test";
import worker from "./src/index";

const session = "fixture-session%2Bvalue--0";
const csrf = "fixture-csrf-token";
const html = (body = `<head><meta name="csrf-token" content="${csrf}" /></head>`) =>
  new Response(body, { headers: { "content-type": "text/html" } });
const expense = (id: number, extra: object = {}) => ({
  id,
  description: `Expense ${id}`,
  cost: "10.0",
  currency_code: "EUR",
  date: "2026-01-02T00:00:00Z",
  repeat_interval: null,
  created_by: null,
  ...extra,
});

let mock: ReturnType<typeof spyOn> | undefined;
afterEach(() => mock?.mockRestore());
function upstream(api: (url: URL) => Response, home: (url: URL) => Response = () => html()) {
  mock?.mockRestore();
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
  return Response.json({ expenses: all.slice(offset, offset + 100) });
};

async function rpc(method: string, params: object, env = { SPLITWISE_SESSION_COOKIE: session }) {
  const response = await worker.fetch(
    new Request("https://fixture.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    { access: {} },
  );
  const text = await response.text();
  expect(text).not.toContain(session);
  expect(text).not.toContain(csrf);
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!;
  return JSON.parse(data.replace(/^data:/, "")).result;
}
const call = (name: string, args: object = {}, env?: { SPLITWISE_SESSION_COOKIE: string }) =>
  rpc("tools/call", { name, arguments: args }, env);

test("offers only the six read-only tools", async () => {
  const { tools } = await rpc("tools/list", {});
  expect(tools.map(({ name }: { name: string }) => name).sort()).toEqual([
    "get_current_user",
    "get_expense",
    "get_group",
    "list_expenses",
    "list_friends",
    "list_groups",
  ]);
  for (const { annotations } of tools) expect(annotations.readOnlyHint).toBe(true);
});

test("sends session and page token to the pinned origin and drops undeclared fields", async () => {
  const calls = upstream(() =>
    Response.json({
      group: {
        id: 7,
        name: "Trip",
        invite_link: "x",
        members: [{ id: 1, picture: {}, balance: [] }],
      },
    }),
  );
  const { structuredContent } = await call("get_group", { id: 7 });
  expect(structuredContent).toEqual({
    group: { id: 7, name: "Trip", members: [{ id: 1, balance: [] }] },
  });
  expect(calls.map(({ url }) => url.href)).toEqual([
    "https://secure.splitwise.com/",
    "https://secure.splitwise.com/api/v3.0/get_group/7",
  ]);
  expect(calls[1]!.init.headers).toEqual({
    Cookie: `_splitwise_session=${session}`,
    Accept: "application/json",
    "X-CSRF-Token": csrf,
  });
  expect(calls.every(({ init }) => init.redirect === "manual" && !init.method)).toBe(true);
});

const user = () => Response.json({ user: { id: 1 } });
const redirect = (location: string) => (url: URL) =>
  url.pathname === "/" ? new Response(null, { status: 302, headers: { location } }) : html();

test("follows a redirect within the origin", async () => {
  upstream(user, redirect("/dashboard"));
  expect((await call("get_current_user")).structuredContent).toEqual({ user: { id: 1 } });
});

test.each<[string, (url: URL) => Response, ((url: URL) => Response) | null]>([
  ["authentication", user, redirect("/login")],
  ["upstream", user, redirect("https://evil.example/")],
  ["validation", user, () => html("<head></head>")],
  ["authentication", () => Response.json({ error: "not logged in" }, { status: 401 }), null],
  ["not_found", () => Response.json({}, { status: 403 }), null],
  ["upstream", () => Response.json({ error: `${session} ${csrf}` }, { status: 500 }), null],
  ["validation", () => html(), null],
  ["does not match its output schema", () => Response.json({}), null],
  ["does not match its output schema", () => Response.json({ user: { id: "1" } }), null],
])("reports %s errors", async (kind, api, home) => {
  const calls = upstream(api, home ?? undefined);
  const result = await call("get_current_user");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(kind);
  expect(calls.every(({ url }) => url.origin === "https://secure.splitwise.com")).toBe(true);
});

test.each(["", "a; other=b", "a\r\nX: y"])("refuses the session value %j", async (value) => {
  const calls = upstream(user);
  const result = await call("get_current_user", {}, { SPLITWISE_SESSION_COOKIE: value });
  expect(result.content[0].text).toContain("configuration");
  expect(calls).toHaveLength(0);
});

test("returns expenses without empty or derived fields", async () => {
  const person = { id: 1, first_name: "Ada", last_name: null };
  const share = { paid_share: "10.0", owed_share: "5.0" };
  upstream(
    list([
      expense(1, {
        group_id: null,
        updated_at: "2026-01-02T00:00:00Z",
        repayments: [{ from: 2, to: 1, amount: "5.0" }],
        users: [{ user: person, user_id: 1, net_balance: "5.0", ...share }],
      }),
    ]),
  );
  const { structuredContent, content } = await call("list_expenses");
  const { repeat_interval: _, created_by: __, ...rest } = expense(1);
  const expected = {
    expenses: [{ ...rest, users: [{ user: { id: 1, first_name: "Ada" }, ...share }] }],
    next_offset: null,
  };
  expect(structuredContent).toEqual(expected);
  expect(content[0].text).toBe(JSON.stringify(structuredContent));
});

test("pages through matches without losing or repeating any", async () => {
  const calls = upstream(
    list(
      Array.from({ length: 230 }, (_, i) =>
        expense(i, i % 50 === 0 ? { category: { id: 1, name: "Café" } } : {}),
      ),
    ),
  );
  const search = {
    query: "CAFE",
    group_id: 7,
    dated_after: "2026-01-01",
    dated_before: "2026-12-31",
    limit: 2,
  };
  const seen: number[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const { structuredContent } = await call("list_expenses", { ...search, offset });
    seen.push(...structuredContent.expenses.map(({ id }: { id: number }) => id));
    offset = structuredContent.next_offset;
  }
  expect(seen).toEqual([0, 50, 100, 150, 200]);
  expect(calls[1]!.url.search).toBe(
    "?visible=true&order=date&group_id=7&dated_after=2026-01-01&dated_before=2027-01-01&limit=100&offset=0",
  );
});

test("one search reads at most 500 expenses", async () => {
  const calls = upstream(list(Array.from({ length: 900 }, (_, i) => expense(i))));
  const { structuredContent } = await call("list_expenses", { query: "no match" });
  expect(structuredContent).toEqual({ expenses: [], next_offset: 500 });
  expect(calls).toHaveLength(6);
});
