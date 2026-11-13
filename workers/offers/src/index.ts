import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

type Market = {
  id: string | number;
  name?: string;
  zipCode_keyword?: string;
  zipCode?: string;
  address_searchable?: string;
};

type RawOffer = {
  angebotid?: number;
  externeid?: number;
  titel?: string;
  preis?: number;
  beschreibung?: string;
  warengruppe?: string;
  basicPrice?: string;
  gueltig_von?: number;
  gueltig_bis?: number;
};
type Upstream = {
  markets(retailer: string, postalCode: string): Promise<Market[]>;
  offers(retailer: string, marketId: string): Promise<{
    docs?: RawOffer[];
    national?: boolean;
    gueltig_von?: number;
    gueltig_bis?: number;
  }>;
};
type Env = {
  MCP_UPSTREAM_TOKEN: string;
  UPSTREAM: Upstream;
};

const currency = z.number().nonnegative();
const marketSchema = z.object({
  id: z.string(),
  name: z.string(),
  postalCode: z.string(),
  address: z.string(),
});
const offerSchema = z.object({
  id: z.string(),
  title: z.string(),
  priceEUR: currency,
  description: z.string(),
  category: z.string(),
  basePrice: z.string(),
});
type Offer = z.infer<typeof offerSchema>;
const postcodeSchema = z.string().regex(/^\d{5}$/).describe("German 5-digit postal code");

async function isAuthorized(presented: string | null, secret: string): Promise<boolean> {
  if (!presented?.startsWith("Bearer ") || !secret || secret.length < 32) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i]! ^ right[i]!;
  return mismatch === 0;
}

function normalize(o: RawOffer): Offer | null {
  const priceEUR = Number(o.preis);
  if (!o.titel || !Number.isFinite(priceEUR) || priceEUR <= 0) return null;
  return {
    id: String(o.angebotid ?? o.externeid ?? ""),
    title: o.titel,
    priceEUR,
    description: o.beschreibung ?? "",
    category: o.warengruppe ?? "",
    basePrice: o.basicPrice ?? "",
  };
}

function createOffersServer(upstream: Upstream) {
  const server = new McpServer({
    name: "supermarket-offers",
    title: "Supermarket weekly offers",
    version: "0.1.0",
    description: "Read-only public weekly offers at nearby German supermarkets.",
  });
  server.registerTool(
    "find_markets",
    {
      title: "Find supermarkets near a postal code",
      description: "Return EDEKA markets for a German postal code. Prototype: EDEKA only.",
      inputSchema: z.object({ postal_code: postcodeSchema }),
      outputSchema: z.object({ retailer: z.string(), markets: z.array(marketSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ postal_code }) => {
      try {
        const items = await upstream.markets("edeka", postal_code);
        const markets = items.filter(m => m.id).slice(0, 25).map(m => ({
          id: String(m.id),
          name: m.name ?? "",
          postalCode: String(m.zipCode_keyword ?? m.zipCode ?? ""),
          address: m.address_searchable ?? "",
        }));
        const value = { retailer: "edeka", markets };
        return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
      } catch (error) {
        console.error("offers RPC error:", error);
        return { content: [{ type: "text" as const, text: "Market lookup unavailable" }], isError: true };
      }
    },
  );
  server.registerTool(
    "search_offers",
    {
      title: "Search weekly supermarket offers",
      description: "Find discounted products from the selected EDEKA market. Only actual weekly specials, not the full catalog. Prototype: EDEKA only.",
      inputSchema: z.object({
        postal_code: postcodeSchema,
        query: z.string().max(100).default("").describe("Product substring, e.g. Butter"),
        market_id: z.string().regex(/^\d{1,16}$/).optional().describe("Optional explicit market ID from find_markets"),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.object({
        retailer: z.string(),
        market: marketSchema,
        totalOffers: z.number(),
        matches: z.number(),
        national: z.boolean(),
        offers: z.array(offerSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ postal_code, query, market_id, limit }) => {
      try {
        const markets = await upstream.markets("edeka", postal_code);
        const selected = market_id
          ? markets.find(m => String(m.id) === market_id)
          : markets.find(m => String(m.zipCode_keyword ?? m.zipCode) === postal_code) ?? markets[0];
        if (!selected) throw new Error("No matching market");
        const raw = await upstream.offers("edeka", String(selected.id));
        const all = (raw.docs ?? []).map(normalize).filter((v): v is Offer => v !== null);
        const search = query.trim().toLocaleLowerCase("de");
        const matched = search
          ? all.filter(o => [o.title, o.description, o.category].join(" ").toLocaleLowerCase("de").includes(search))
          : all;
        const value = {
          retailer: "edeka",
          market: {
            id: String(selected.id),
            name: selected.name ?? "",
            postalCode: String(selected.zipCode_keyword ?? selected.zipCode ?? ""),
            address: selected.address_searchable ?? "",
          },
          totalOffers: all.length,
          matches: matched.length,
          national: Boolean(raw.national),
          offers: matched.slice(0, limit),
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
      } catch (error) {
        console.error("offers RPC error:", error);
        return { content: [{ type: "text" as const, text: "Offers unavailable for this market" }], isError: true };
      }
    },
  );
  return server;
}

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404, headers });
    if (!(await isAuthorized(request.headers.get("Authorization"), env.MCP_UPSTREAM_TOKEN)))
      return new Response('{"error":"unauthorized"}', {
        status: 401,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    const handler = createMcpHandler(() => createOffersServer(env.UPSTREAM));
    return handler(request, env);
  },
};
