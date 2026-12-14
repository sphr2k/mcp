import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Netnou, defaultUpstream } from "./netnou";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const input = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe("Exact resolved source station name, not the original search term."),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  modes: z
    .array(
      z.enum([
        "rail",
        "bus",
        "tram",
        "metro",
        "subway",
        "suburban",
        "regional",
        "longdistance",
        "ferry",
        "cable",
        "other",
      ]),
    )
    .optional(),
});
const clients = new Map<string, Netnou>();
function createServer(upstream: string) {
  let api = clients.get(upstream);
  if (!api) {
    api = new Netnou(upstream);
    clients.set(upstream, api);
  }
  const client = api;
  const server = new McpServer({ name: "oepnv-live", title: "ÖPNV live", version: "0.1.0" });
  async function query(fn: () => Promise<object>) {
    try {
      const result = await fn();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch {
      return {
        content: [{ type: "text" as const, text: "ÖPNV.live data unavailable or invalid." }],
        isError: true as const,
      };
    }
  }
  server.registerTool(
    "find",
    {
      description:
        "Resolve a source station (e.g. ImTakt) by name, coordinates and modes. Rejects ambiguous matches.",
      inputSchema: input,
      annotations,
    },
    (args) => query(() => client.find(args)),
  );
  server.registerTool(
    "departures",
    {
      description:
        "Resolve station and fetch departures with cancellation status and nullable delay in seconds. Missing delay is not confirmation; cancelled=true includes skipped stops. Use resolved ImTakt name and coordinates.",
      inputSchema: input,
      annotations,
    },
    (args) => query(() => client.departures(args)),
  );
  server.registerTool(
    "trip",
    {
      description:
        "Fetch trip details using a trip ID from departures, valid only for the current feed.",
      inputSchema: z.object({ id: z.string().min(1).max(300) }),
      annotations,
    },
    ({ id }) => query(() => client.trip(id)),
  );
  server.registerTool(
    "status",
    {
      description: "Inspect timetable and realtime feed freshness.",
      inputSchema: z.object({}),
      annotations,
    },
    () => query(() => client.status()),
  );
  return server;
}
const headers = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
export default {
  async fetch(
    request: Request,
    env: { OEPNV_UPSTREAM?: string },
    ctx: Parameters<ReturnType<typeof createMcpHandler>>[2],
  ) {
    if (new URL(request.url).pathname !== "/mcp")
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });
    if (!ctx.access)
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
    return createMcpHandler(() => createServer(env.OEPNV_UPSTREAM ?? defaultUpstream))(
      request,
      env,
      ctx,
    );
  },
};
