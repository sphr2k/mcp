import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  defaultCityId,
  fetchPlaces,
  findBike,
  latitude,
  listNetworks,
  longitude,
  nearby,
} from "./nextbike";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

const cityId = z
  .number()
  .int()
  .positive()
  .default(defaultCityId)
  .describe(
    "Nextbike city ID. Defaults to Welo (1170, Bonn/Rhein-Sieg). Use 14 for KVB-Rad (Cologne) or list_networks for other systems.",
  );
const bikeFilters = {
  include_ebikes: z
    .boolean()
    .default(false)
    .describe("Include electric bicycles when explicitly requested."),
  include_cargo_bikes: z
    .boolean()
    .default(false)
    .describe(
      "Include cargo bicycles, including electric cargo bicycles, when explicitly requested.",
    ),
};

async function query(getResults: () => Promise<object[]>) {
  try {
    const data = { fetchedAt: new Date().toISOString(), results: await getResults() };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch {
    return {
      content: [{ type: "text" as const, text: "The Nextbike map feed is unavailable." }],
      isError: true as const,
    };
  }
}

function createServer() {
  const server = new McpServer({
    name: "nextbike",
    title: "Nextbike",
    version: "0.1.0",
  });
  server.registerTool(
    "list_networks",
    {
      description:
        "Find Nextbike city IDs by city or network name, for example KVB-Rad in Cologne. Welo in Bonn and Rhein-Sieg is the default for bike searches.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(100).default(""),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations,
    },
    ({ query: term, limit }) => query(() => listNetworks(term, limit)),
  );
  server.registerTool(
    "find_nearby_bikes",
    {
      description:
        "Find available Nextbike bikes and stations near coordinates, sorted by straight-line distance. Welo (Bonn/Rhein-Sieg) is the default. Use city ID 14 for KVB-Rad (Cologne). Standard bicycles only by default. Resolve street addresses to coordinates first.",
      inputSchema: z.object({
        ...bikeFilters,
        city_id: cityId,
        latitude,
        longitude,
        radius_m: z.number().int().min(1).max(5000).default(500),
        limit: z.number().int().min(1).max(20).default(5),
      }),
      annotations,
    },
    ({ latitude, longitude, radius_m, limit, city_id, ...filter }) =>
      query(async () =>
        nearby(await fetchPlaces(undefined, city_id), latitude, longitude, radius_m, limit, filter),
      ),
  );
  server.registerTool(
    "find_bike",
    {
      description:
        "Find an exact printed Nextbike bike number in the selected network. Defaults to Welo (Bonn/Rhein-Sieg); use city ID 14 for KVB-Rad in Cologne. Standard bicycles only by default. An empty result means the bike is unavailable or excluded by the filters.",
      inputSchema: z.object({
        ...bikeFilters,
        city_id: cityId,
        bike_number: z.string().regex(/^\d{1,12}$/),
      }),
      annotations,
    },
    ({ bike_number, city_id, ...filter }) =>
      query(async () => findBike(await fetchPlaces(bike_number, city_id), bike_number, filter)),
  );
  return server;
}

export default {
  async fetch(
    request: Request,
    env: object,
    ctx: Parameters<ReturnType<typeof createMcpHandler>>[2],
  ) {
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!ctx.access) return new Response("Unauthorized", { status: 401 });
    return createMcpHandler(createServer)(request, env, ctx);
  },
};
