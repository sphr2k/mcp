import { Enricher, type ImtaktCall } from "./enrichment";
import { Netnou, defaultUpstream, type Fetcher } from "./netnou";
import { Swb, defaultSwb } from "./swb";
import type { StationIndex } from "./stations";
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {};
const OPERATIONS = new Set(["status", "plan", "show", "follow"]);
export const defaultImtakt = "https://api.imtakt.dev";
const passthroughHeaders = [
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "last-event-id",
];
const responseHeaders = ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"];
function copyHeaders(source: Headers, names: string[]) {
  const h = new Headers();
  for (const name of names) {
    const value = source.get(name);
    if (value !== null) h.set(name, value);
  }
  return h;
}
function jsonRpc(response: Obj, accept: string | null, status = 200, headers = new Headers()) {
  headers.set("cache-control", "no-store");
  // The upstream server normally uses SSE; JSON is permitted by Streamable HTTP
  // whenever the client advertises both media types.
  if (accept?.includes("application/json") || !accept?.includes("text/event-stream")) {
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify(response), { status, headers });
  }
  headers.set("content-type", "text/event-stream");
  return new Response("event: message\ndata: " + JSON.stringify(response) + "\n\n", {
    status,
    headers,
  });
}
function decodeRpc(body: string, contentType: string | null): Obj {
  if (!contentType?.includes("text/event-stream")) return obj(JSON.parse(body));
  const events = body
    .split(/\r?\n\r?\n/)
    .map((x) =>
      x
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter(Boolean);
  if (events.length !== 1) throw new Error("unexpected upstream SSE envelope");
  return obj(JSON.parse(events[0]));
}
function operationName(message: Obj) {
  const n = obj(message.params).name;
  if (message.method !== "tools/call" || typeof n !== "string" || !n.startsWith("imtakt_"))
    return "";
  return n.slice(7);
}
function enrichFailure(data: Obj, reason: string) {
  data.enrichment = { source: "oepnv.live", status: "unknown", reason };
  // Every original assertion stays visible, but do not imply enrichment succeeded.
  return data;
}
export class ImtaktProxy {
  private netnou: Netnou;
  private swb: Swb;
  constructor(
    private imtakt = defaultImtakt,
    oepnv = defaultUpstream,
    private fetcher: Fetcher = (url, init) => fetch(url, init),
    private clock: () => number = Date.now,
    swb = defaultSwb,
    stations?: StationIndex,
  ) {
    this.netnou = new Netnou(oepnv, fetcher, clock);
    this.swb = new Swb(swb, fetcher, stations);
  }
  private details: ImtaktCall = async (operation, args) => {
    const response = await this.fetcher(new URL("/v1/" + operation, this.imtakt), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(12000),
      // Workers reject redirect: "error"; a redirect stays unfollowed and fails below.
      redirect: "manual",
    });
    if (!response.ok) throw new Error("ImTakt detail unavailable");
    const result = obj(await response.json());
    if (result.error) throw new Error("ImTakt detail error");
    return result;
  };
  async handle(request: Request): Promise<Response> {
    const accept = request.headers.get("accept");
    let body: string | undefined,
      message: Obj = {};
    if (request.method === "POST") {
      body = await request.text();
      try {
        message = obj(JSON.parse(body));
      } catch {
        /* upstream validates original request */
      }
    }
    const op = operationName(message);
    const headers = copyHeaders(request.headers, passthroughHeaders);
    // Never forward Access credentials, cookies, client-supplied upstream URLs
    // or authorization headers.
    let response: Response;
    try {
      response = await this.fetcher(new URL("/mcp", this.imtakt), {
        method: request.method,
        headers,
        body,
        // Workers reject redirect: "error"; never follow one to another origin.
        redirect: "manual",
        ...(request.method === "POST" ? { signal: AbortSignal.timeout(25000) } : {}),
      });
      if (response.status >= 300 && response.status < 400) throw new Error("redirect");
    } catch {
      return jsonRpc(
        {
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: { code: -32603, message: "ImTakt upstream unavailable" },
        },
        accept,
        502,
      );
    }
    const outgoing = copyHeaders(response.headers, responseHeaders);
    outgoing.set("cache-control", "no-store");
    if (
      !response.ok ||
      request.method !== "POST" ||
      (!OPERATIONS.has(op) && message.method !== "tools/list")
    ) {
      return new Response(response.body, { status: response.status, headers: outgoing });
    }
    let rpc: Obj;
    try {
      rpc = decodeRpc(await response.text(), response.headers.get("content-type"));
    } catch {
      return jsonRpc(
        {
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: { code: -32603, message: "Unexpected ImTakt response envelope" },
        },
        accept,
        502,
        outgoing,
      );
    }
    const result = obj(rpc.result);
    if (message.method === "tools/list") {
      if (Array.isArray(result.tools))
        for (const raw of result.tools) {
          const t = obj(raw);
          if (typeof t.name === "string" && OPERATIONS.has(t.name.slice(7)))
            t.description =
              String(t.description ?? "") +
              " Includes automatic operational enrichment. In the VRS area the VRS board leads for tram and bus: runs it cancels or does not list are marked cancelled; elsewhere ÖPNV.live. enrichment.basis states what each verdict rests on. Exclude cancelled/usable=false journeys; unknown means not verified, not confirmed. ImTakt prediction and risk scores remain original.";
        }
      return jsonRpc(rpc, accept, response.status, outgoing);
    }
    if (!rpc.result || result.isError === true)
      return jsonRpc(rpc, accept, response.status, outgoing);
    if (!result.structuredContent || typeof result.structuredContent !== "object") {
      return jsonRpc(
        {
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: {
            code: -32603,
            message: "ImTakt response lacks structured content for operational enrichment",
          },
        },
        accept,
        502,
        outgoing,
      );
    }
    const original = obj(result.structuredContent);
    let enriched: Obj;
    try {
      enriched = await new Enricher(this.netnou, this.details, this.clock, this.swb).enrich(
        op,
        structuredClone(original),
        obj(obj(message.params).arguments),
      );
    } catch {
      enriched = enrichFailure(structuredClone(original), "enrichment_unavailable");
    }
    result.structuredContent = enriched;
    // ImTakt exposes the same JSON in its text and structured channels. Keep
    // both synchronized, while preserving non-JSON content items.
    let replaced = false;
    const content = Array.isArray(result.content) ? result.content : [];
    for (const item of content) {
      const c = obj(item);
      if (c.type !== "text" || typeof c.text !== "string") continue;
      try {
        const parsed = JSON.parse(c.text);
        if (parsed && typeof parsed === "object") {
          c.text = JSON.stringify(enriched);
          replaced = true;
        }
      } catch {
        /* keep other text */
      }
    }
    if (!replaced) content.push({ type: "text", text: JSON.stringify(enriched) });
    result.content = content;
    return jsonRpc(rpc, accept, response.status, outgoing);
  }
}
