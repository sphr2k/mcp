import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { normalizeOffer, searchOffers, type Offer } from "./offers";
import { aggregateOffers, verifyUpstreamIdentity, type Upstream, type Market } from "./aggregate";
import { cachedSnapshot, snapshotKey, matchesMarketRetailer, type CacheBucket } from "./cache";
import { searchNearbyOffers } from "./geo-search";

const retailers = ["edeka", "lidl", "aldi-sued", "rewe"] as const;
const retailerSchema = z.enum(retailers).default("edeka");
const postcodeSchema = z
  .string()
  .regex(/^\d{5}$/)
  .describe("German postal code");
const marketIdSchema = z.string().regex(/^[a-zA-Z0-9-]{1,30}$/);
const marketSchema = z.object({
  id: z.string(),
  name: z.string(),
  postalCode: z.string(),
  address: z.string(),
  url: z.string().optional(),
  distanceKm: z.number().optional(),
});
const offerSchema = z.object({
  title: z.string(),
  priceEUR: z.number().positive(),
  originalPrice: z.string(),
  basePrice: z.string(),
  image: z.string(),
  validUntil: z.string(),
  category: z.string(),
});
type Env = { MCP_UPSTREAM_TOKEN: string; UPSTREAM: Upstream; CACHE: CacheBucket };

async function isAuthorized(presented: string | null, secret: string): Promise<boolean> {
  if (!presented?.startsWith("Bearer ") || !secret || secret.length < 32) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const left = new Uint8Array(a),
    right = new Uint8Array(b);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i]! ^ right[i]!;
  return mismatch === 0;
}

function ok<T extends object>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}
function unavailable(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}
const MARKET_TTL = 24 * 3600;
const OFFER_TTL = 6 * 3600;
function cachedUpstream(upstream: Upstream, bucket: CacheBucket): Upstream {
  return {
    markets: (retailer, postalCode) =>
      cachedSnapshot(
        bucket,
        snapshotKey("markets", retailer, postalCode),
        MARKET_TTL,
        () => upstream.markets(retailer, postalCode),
        (v): v is Market[] => matchesMarketRetailer(retailer, v),
      ),
    offers: (retailer, marketId, marketUrl) =>
      cachedSnapshot(
        bucket,
        snapshotKey("offers", retailer, marketId),
        OFFER_TTL,
        () => upstream.offers(retailer, marketId, marketUrl),
        (v): v is Awaited<ReturnType<Upstream["offers"]>> =>
          !!v &&
          typeof v === "object" &&
          "retailer" in v &&
          v.retailer === retailer &&
          "marketId" in v &&
          v.marketId === marketId &&
          "offers" in v &&
          Array.isArray(v.offers),
      ),
  };
}
function createOffersServer(upstream: Upstream, geoBucket: CacheBucket) {
  const server = new McpServer({
    name: "supermarket-offers",
    title: "Supermarket weekly offers",
    version: "0.5.0",
    description: "Read-only weekly supermarket offers using pinned FaserF upstream modules.",
  });
  server.registerTool(
    "find_markets",
    {
      title: "Find supermarkets near a postal code",
      description:
        "Find retailer markets for a postal code. Aldi has regional weekly brochures instead of specific store prices.",
      inputSchema: z.object({
        retailer: retailerSchema,
        postal_code: postcodeSchema,
      }),
      outputSchema: z.object({ retailer: z.string(), markets: z.array(marketSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ retailer, postal_code }) => {
      try {
        const rows = await upstream.markets(retailer, postal_code);
        const markets = rows.slice(0, 30).map((m) => marketSchema.parse(m));
        return ok({ retailer, markets });
      } catch (error) {
        console.error("Market lookup failed:", error);
        return unavailable("Market lookup unavailable for " + retailer);
      }
    },
  );
  server.registerTool(
    "search_offers",
    {
      title: "Search supermarket weekly offers",
      description:
        "Search current weekly specials. REWE uses the public website where available; on Cloudflare it uses regional Marktguru data. All prices are normalized by pinned FaserF coordinators.",
      inputSchema: z.object({
        retailer: retailerSchema,
        postal_code: postcodeSchema,
        query: z.string().max(100).default(""),
        market_id: marketIdSchema
          .optional()
          .describe("Optional explicit market ID from find_markets"),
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
    async ({ retailer, postal_code, query, market_id, limit }) => {
      try {
        const markets = await upstream.markets(retailer, postal_code);
        const selected = market_id
          ? markets.find((m) => m.id === market_id)
          : (markets.find((m) => m.postalCode === postal_code) ?? markets[0]);
        if (!selected) return unavailable("No matching market");
        const raw = await upstream.offers(retailer, selected.id, selected.url ?? "");
        verifyUpstreamIdentity(retailer, selected, raw);
        const all = (raw.offers ?? [])
          .map(normalizeOffer)
          .filter((offer): offer is Offer => offer !== null);
        const matched = searchOffers(all, query);
        return ok({
          retailer,
          market: marketSchema.parse(selected),
          totalOffers: all.length,
          matches: matched.length,
          national: Boolean(raw.national),
          offers: matched.slice(0, limit),
        });
      } catch (error) {
        console.error("Offers RPC failed:", error);
        return unavailable("Offers unavailable for " + retailer);
      }
    },
  );
  server.registerTool(
    "search_all_offers",
    {
      title: "Compare supermarket offers for a product",
      description:
        "Find offers across EDEKA, Lidl, ALDI SÜD and REWE by German postcode or by exact street address plus radius_km. Address search uses offline OpenStreetMap geodata from R2. Returns advertised prices ascending with source coverage. " +
        "REWE Marktguru and ALDI SÜD are regional rather than confirmed branch-level data. Partial coverage and provider errors are always reported. " +
        "Identical retailer offers are grouped across branches by default into markets[]; market is the representative branch for compatibility. Set group_by_offer=false for flat results. " +
        "matches counts distinct offers when grouped; branchMatches counts original branch entries.",
      inputSchema: z.object({
        postal_code: postcodeSchema
          .optional()
          .describe("German postcode for classic search; supply address instead for radius search"),
        address: z
          .string()
          .trim()
          .min(6)
          .max(200)
          .optional()
          .describe("Street and house number, comma, city; e.g. Königstraße 79, Bonn"),
        radius_km: z
          .number()
          .min(0.5)
          .max(8)
          .default(3)
          .describe("Radius in kilometres, only used with address (default: 3)"),
        query: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("Product name or keywords, e.g. Kölln Flocken"),
        limit: z.number().int().min(1).max(100).default(30),
        group_by_offer: z
          .boolean()
          .default(true)
          .describe(
            "Group identical offers across branches; false retains flat one-entry-per-market format",
          ),
        markets_per_retailer: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(10)
          .describe("Maximum local EDEKA/Lidl branches to check per retailer (1–10)"),
      }),
      outputSchema: z.object({
        postalCode: z.string(),
        query: z.string(),
        checkedRetailers: z.number(),
        matches: z.number(),
        branchMatches: z.number(),
        grouped: z.boolean(),
        complete: z.boolean(),
        coverage: z.array(
          z.object({
            retailer: z.enum(retailers),
            status: z.enum(["ok", "partial", "unavailable", "no_markets"]),
            marketsAvailable: z.number(),
            marketsChecked: z.number(),
            sourceScope: z.enum(["regional", "store"]),
            errors: z.array(z.string()),
          }),
        ),
        offers: z.array(
          z.object({
            retailer: z.enum(retailers),
            market: marketSchema,
            markets: z.array(marketSchema.extend({ distanceKm: z.number().optional() })).optional(),
            sourceScope: z.enum(["regional", "store"]),
            offer: offerSchema,
            distanceKm: z.number().optional(),
          }),
        ),
        location: z
          .object({
            address: z.string(),
            postcode: z.string(),
            lat: z.number(),
            lon: z.number(),
            radiusKm: z.number(),
            geoStoresFound: z.number(),
            geoStoresMatched: z.number(),
            unmatchedStores: z.number(),
            indexedAt: z.string(),
            precision: z.literal("address"),
            attribution: z.string(),
          })
          .optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({
      postal_code,
      address,
      radius_km,
      query,
      limit,
      markets_per_retailer,
      group_by_offer,
    }) => {
      try {
        if (address) {
          if (postal_code) return unavailable("Supply address or postal_code, not both");
          return ok(
            await searchNearbyOffers(
              upstream,
              geoBucket,
              address,
              radius_km,
              query,
              limit,
              group_by_offer,
            ),
          );
        }
        if (!postal_code) return unavailable("Supply postal_code or address");
        const result = await aggregateOffers(
          upstream,
          postal_code,
          query,
          limit,
          markets_per_retailer,
          group_by_offer,
        );
        return ok(result);
      } catch (error) {
        console.error("Aggregated offers failed:", error);
        return unavailable("Aggregated offer search failed");
      }
    },
  );
  return server;
}

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: Parameters<ReturnType<typeof createMcpHandler>>[2],
  ): Promise<Response> {
    if (new URL(request.url).pathname !== "/mcp")
      return new Response("Not found", { status: 404, headers });
    if (!(await isAuthorized(request.headers.get("Authorization"), env.MCP_UPSTREAM_TOKEN)))
      return new Response('{"error":"unauthorized"}', {
        status: 401,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    const handler = createMcpHandler(() =>
      createOffersServer(cachedUpstream(env.UPSTREAM, env.CACHE), env.CACHE),
    );
    return handler(request, env, ctx);
  },
};
