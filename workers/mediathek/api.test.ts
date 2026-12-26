import { afterEach, expect, spyOn, test } from "bun:test";
import worker from "./src/index";
import { subtitleText } from "./src/subtitles";

let mock: ReturnType<typeof spyOn> | undefined;
afterEach(() => mock?.mockRestore());
function upstream(respond: (url: string, body: any) => Response) {
  const calls: { url: string; body: any }[] = [];
  mock = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    return respond(url, body);
  }) as never);
  return calls;
}

async function rpc(method: string, params: object) {
  const response = await worker.fetch(
    new Request("https://fixture.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
    { access: {} },
  );
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!;
  return JSON.parse(data.replace(/^data:/, "")).result;
}
const call = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });

const entry = (id: number, extra: object = {}) => ({
  id: `${id}+/=`,
  channel: "ARD",
  topic: "Tatort",
  title: `Folge ${id}`,
  description: "x".repeat(300),
  timestamp: 1_700_000_000,
  duration: 5349,
  size: null,
  url_website: "https://example.org/",
  url_subtitle: "",
  url_video: "https://example.org/v.mp4",
  url_video_low: "",
  url_video_hd: "",
  ...extra,
});
const index = (all: object[]) => (_: string, body: any) =>
  Response.json({
    result: {
      results: all.slice(body.offset, body.offset + body.size),
      queryInfo: { totalResults: all.length },
    },
  });

test("offers five read-only tools", async () => {
  const { tools } = await rpc("tools/list", {});
  expect(tools.map(({ name }: { name: string }) => name).sort()).toEqual([
    "find_topics",
    "get_broadcasts",
    "get_subtitles",
    "list_channels",
    "search_broadcasts",
  ]);
  for (const { annotations } of tools) expect(annotations.readOnlyHint).toBe(true);
});

test("translates the search and shortens the results", async () => {
  const calls = upstream(index([entry(1)]));
  const { structuredContent } = await call("search_broadcasts", {
    query: "tatort",
    channels: ["ARD", "Radio Bremen TV"],
    min_minutes: 45,
    max_minutes: 90,
  });
  expect(calls[0]!.body).toEqual({
    queries: [
      { fields: ["topic", "title"], query: "tatort" },
      { fields: ["channel.keyword"], query: "ARD" },
      { fields: ["channel.keyword"], query: "Radio Bremen TV" },
    ],
    sortBy: "timestamp",
    sortOrder: "desc",
    future: false,
    duration_min: 2699,
    duration_max: 5401,
    offset: 0,
    size: 100,
  });
  expect(structuredContent).toEqual({
    broadcasts: [
      {
        id: "1+/=",
        channel: "ARD",
        topic: "Tatort",
        title: "Folge 1",
        description: `${"x".repeat(200)}…`,
        broadcast_at: "2023-11-14T22:13:20.000Z",
        duration_minutes: 89,
        upcoming: false,
        has_subtitles: false,
        website_url: "https://example.org/",
      },
    ],
    total: 1,
    hidden_variants: 0,
    next_offset: null,
  });
});

test("the flags add upcoming broadcasts and variants", async () => {
  const all = [
    entry(1, { timestamp: 4_000_000_000 }),
    entry(2, { title: "Folge (Audiodeskription)" }),
    entry(3, { title: "Folge (AD)" }),
    entry(4, { topic: "Tagesschau (mit Gebärdensprache)" }),
    entry(5, { title: "Folge (klare Sprache)" }),
    entry(6, { title: "Film (Originalversion mit Untertitel)" }),
    entry(7, { title: "Film (mit Untertitel)" }),
    entry(8, { title: "Die Welt der Gebärdensprache (S01/E02)" }),
  ];
  const calls = upstream(index(all));
  const hidden = (await call("search_broadcasts")).structuredContent;
  expect(hidden.broadcasts.map(({ id }: { id: string }) => id)).toEqual(["1+/=", "8+/="]);
  expect(hidden.hidden_variants).toBe(6);
  const shown = (
    await call("search_broadcasts", { include_upcoming: true, include_variants: true })
  ).structuredContent;
  expect(calls[1]!.body.future).toBe(true);
  expect(shown.broadcasts[0].upcoming).toBe(true);
  expect(shown.broadcasts.map(({ variant }: { variant?: string }) => variant)).toEqual([
    undefined,
    "audio_description",
    "audio_description",
    "sign_language",
    "plain_language",
    "original_version",
    "subtitled",
    undefined,
  ]);
});

test("pages past hidden variants without losing or repeating any", async () => {
  upstream(
    index(Array.from({ length: 230 }, (_, i) => entry(i, i % 50 ? { title: "F (AD)" } : {}))),
  );
  const seen: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const { structuredContent } = await call("search_broadcasts", { limit: 2, offset });
    seen.push(...structuredContent.broadcasts.map(({ id }: { id: string }) => id));
    offset = structuredContent.next_offset;
  }
  expect(seen).toEqual(["0+/=", "50+/=", "100+/=", "150+/=", "200+/="]);
});

test("never reads past the end of the index", async () => {
  const calls = upstream((_, body) =>
    Response.json({
      result: {
        results: Array.from({ length: body.size }, (_, i) => entry(i, { title: "F (AD)" })),
        queryInfo: { totalResults: 10_000 },
      },
    }),
  );
  const { structuredContent } = await call("search_broadcasts", { offset: 9950 });
  expect(calls.map(({ body }) => [body.offset, body.size])).toEqual([[9950, 50]]);
  expect(structuredContent.next_offset).toBeNull();
});

test("returns details and names unknown IDs", async () => {
  const calls = upstream((_, [id]) =>
    Response.json({ result: { results: id === "1+/=" ? [entry(1, { size: 2_400_000 })] : [] } }),
  );
  const { structuredContent } = await call("get_broadcasts", { ids: ["1+/=", "gone"] });
  expect(calls.map(({ body }) => body)).toEqual([["1+/="], ["gone"]]);
  expect(structuredContent.missing_ids).toEqual(["gone"]);
  expect(structuredContent.broadcasts[0]).toMatchObject({
    id: "1+/=",
    description: "x".repeat(300),
    video_urls: { normal: "https://example.org/v.mp4" },
    size_mb: 2,
  });
});

test("finds topics regardless of case and umlaut spelling", async () => {
  upstream(() => Response.json({ topics: ["Die Rosenheim-Cops", "Köln 50667", "Café Köln"] }));
  expect((await call("find_topics", { query: "KOELN cafe" })).structuredContent).toEqual({
    topics: ["Café Köln"],
    total: 1,
  });
});

const ttml = `<?xml version="1.0"?><tt:tt><tt:body><tt:div>
<tt:p xml:id="a" begin="10:00:05.000" end="10:00:07.000"><tt:span style="s">Guten &amp; Tag,</tt:span><tt:br/><tt:span>Welt.</tt:span></tt:p>
<tt:p begin="10:01:05.000" end="10:01:07.000">Zweite&#x21;</tt:p></tt:div></tt:body></tt:tt>`;
const vtt = `WEBVTT\r\n\r\nSTYLE\r\n::cue(.white) {\r\n color: white;\r\n}\r\n\r\n00:00:18.160 --> 00:00:19.680 line:91%\r\n<c.white>Eins</c>\r\n<c.white>zwei</c>\r\n\r\n2\r\n01:02.000 --> 01:03.000\r\nDrei\r\n`;

test.each([
  ["TTML with studio time code", ttml, "[0] Guten & Tag, Welt.\n[1] Zweite!\n"],
  ["WebVTT", vtt, "[0] Eins zwei\n[1] Drei\n"],
  ["TTML in seconds", '<p begin="0.20s" end="1s">A</p><p begin="70.5s">B</p>', "[0] A\n[1] B\n"],
])("reads %s", (_, source, text) => {
  expect(subtitleText(source, 0, 1000)).toMatchObject({ text, next_minute: null });
  expect(subtitleText(source, 0, 5).next_minute).toBe(1);
  expect(subtitleText(source, 1, 1000).text).toBe(text.split("\n")[1] + "\n");
});

test("reports missing subtitles and upstream failures", async () => {
  upstream(() => Response.json({ result: { results: [entry(1)] } }));
  const none = await call("get_subtitles", { id: "1+/=" });
  expect(none.isError).toBe(true);
  expect(none.content[0].text).toContain("no subtitles");
  mock!.mockRestore();
  upstream(() => new Response("busy", { status: 503 }));
  const failed = await call("list_channels");
  expect(failed.isError).toBe(true);
  expect(failed.content[0].text).toContain("HTTP 503");
});
