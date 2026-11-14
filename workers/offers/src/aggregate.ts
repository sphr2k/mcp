import { normalizeOffer, searchOffers, type Offer, type RawOffer } from "./offers";

/** Search all available retailer groups, with explicit scope and incomplete coverage. */
export const RETAILERS = ["edeka", "lidl", "aldi-sued", "rewe"] as const;
export type Retailer = (typeof RETAILERS)[number];

export type Market = {
  id: string;
  name: string;
  postalCode: string;
  address: string;
  url?: string;
  distanceKm?: number;
};
export type Upstream = {
  markets(retailer: string, postalCode: string): Promise<Market[]>;
  offers(
    retailer: string,
    marketId: string,
    marketUrl?: string,
  ): Promise<{
    retailer: string;
    marketId: string;
    offers: RawOffer[];
    national?: boolean;
    total?: number;
  }>;
};
export type Coverage = {
  retailer: Retailer;
  status: "ok" | "partial" | "unavailable" | "no_markets";
  marketsAvailable: number;
  marketsChecked: number;
  sourceScope: "regional" | "store";
  errors: string[];
};
export type OfferMatch = {
  retailer: Retailer;
  /** Representative branch, retained for existing MCP clients. */
  market: Market;
  /** Every branch carrying this identical offer; present with grouped results. */
  markets?: Market[];
  sourceScope: "regional" | "store";
  offer: Offer;
  distanceKm?: number;
};
export type AggregateResult = {
  postalCode: string;
  query: string;
  checkedRetailers: number;
  /** Number of distinct offers when grouped, raw branch entries otherwise. */
  matches: number;
  /** Total individual branch-offer entries before grouping. */
  branchMatches: number;
  grouped: boolean;
  complete: boolean;
  coverage: Coverage[];
  offers: OfferMatch[];
};

function isMarket(market: Market): boolean {
  return (
    !!market &&
    typeof market.id === "string" &&
    typeof market.name === "string" &&
    typeof market.postalCode === "string" &&
    typeof market.address === "string"
  );
}

function scopeOf(retailer: Retailer, market: Market): "regional" | "store" {
  return retailer === "aldi-sued" || (retailer === "rewe" && market.id.startsWith("region-"))
    ? "regional"
    : "store";
}

/** Product identity includes both retailer and scope; identical names at different
 * prices or different validity dates must never be grouped together.
 */
export function groupIdenticalOffers(matches: readonly OfferMatch[]): OfferMatch[] {
  const byOffer = new Map<string, OfferMatch>();
  for (const match of matches) {
    const offer = match.offer;
    const key = JSON.stringify([
      match.retailer,
      match.sourceScope,
      offer.title,
      offer.priceEUR,
      offer.basePrice,
      offer.validUntil,
      offer.originalPrice,
    ]);
    const existing = byOffer.get(key);
    if (!existing) {
      byOffer.set(key, { ...match, markets: [match.market] });
      continue;
    }
    const stores = existing.markets!;
    if (!stores.some((store) => store.id === match.market.id)) stores.push(match.market);
  }
  return [...byOffer.values()];
}

/** Prevents cross-request response corruption from silently entering results. */
export function verifyUpstreamIdentity(
  retailer: Retailer,
  market: Market,
  data: Awaited<ReturnType<Upstream["offers"]>>,
): void {
  if (
    !data ||
    data.retailer !== retailer ||
    data.marketId !== market.id ||
    !Array.isArray(data.offers)
  ) {
    throw new Error("Upstream identity mismatch for " + retailer + "/" + market.id);
  }
}

/** Bound simultaneous upstream requests across all four retailers. */
function limiter(maxConcurrent: number) {
  let reserved = 0;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (reserved < maxConcurrent) {
      reserved++;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else reserved--;
  };
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await operation();
    } finally {
      release();
    }
  };
}

export async function aggregateOffers(
  upstream: Upstream,
  postalCode: string,
  query: string,
  limit: number = 30,
  maxMarketsPerRetailer: number = 10,
  groupByOffer: boolean = true,
): Promise<AggregateResult> {
  if (!/^\d{5}$/.test(postalCode)) throw new Error("Expected 5-digit German postcode");
  if (!query.trim() || query.length > 100) throw new Error("Expected nonempty product query");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid result limit");
  if (
    !Number.isInteger(maxMarketsPerRetailer) ||
    maxMarketsPerRetailer < 1 ||
    maxMarketsPerRetailer > 10
  )
    throw new Error("Invalid market limit");

  const runLimited = limiter(6);
  const sources = await Promise.all(
    RETAILERS.map(async (retailer) => {
      const defaultScope =
        retailer === "rewe" || retailer === "aldi-sued"
          ? ("regional" as const)
          : ("store" as const);
      const coverage: Coverage = {
        retailer,
        status: "unavailable",
        marketsAvailable: 0,
        marketsChecked: 0,
        sourceScope: defaultScope,
        errors: [],
      };
      const matches: OfferMatch[] = [];
      try {
        const markets = await upstream.markets(retailer, postalCode);
        if (!Array.isArray(markets) || !markets.every(isMarket))
          throw new Error("Unexpected market list");
        coverage.marketsAvailable = markets.length;
        if (!markets.length) {
          coverage.status = "no_markets";
          return { coverage, matches };
        }

        // Prioritize an actual matching postal code, then known local alternatives.
        const ordered = markets
          .slice()
          .sort(
            (a, b) => Number(b.postalCode === postalCode) - Number(a.postalCode === postalCode),
          );
        const targets = ordered.slice(
          0,
          retailer === "rewe" || retailer === "aldi-sued" ? 1 : maxMarketsPerRetailer,
        );
        const results = await Promise.allSettled(
          targets.map((market) =>
            runLimited(async () => {
              const raw = await upstream.offers(retailer, market.id, market.url ?? "");
              verifyUpstreamIdentity(retailer, market, raw);
              const offers = raw.offers.map(normalizeOffer).filter((o): o is Offer => o !== null);
              return { market, found: searchOffers(offers, query) };
            }),
          ),
        );
        for (let i = 0; i < results.length; i++) {
          const result = results[i]!;
          if (result.status === "fulfilled") {
            coverage.marketsChecked++;
            const sourceScope = scopeOf(retailer, result.value.market);
            for (const offer of result.value.found)
              matches.push({ retailer, market: result.value.market, sourceScope, offer });
          } else coverage.errors.push(String(result.reason).slice(0, 180));
        }
        coverage.sourceScope = scopeOf(retailer, targets[0]!);
        coverage.status =
          coverage.marketsChecked === 0
            ? "unavailable"
            : coverage.errors.length || targets.length < markets.length
              ? "partial"
              : "ok";
      } catch (error) {
        coverage.errors.push(String(error).slice(0, 180));
        coverage.status = "unavailable";
      }
      return { coverage, matches };
    }),
  );

  const flat = sources.flatMap((x) => x.matches);
  const matched = groupByOffer ? groupIdenticalOffers(flat) : flat;
  const offers = matched
    .sort((a, b) => a.offer.priceEUR - b.offer.priceEUR || a.retailer.localeCompare(b.retailer))
    .slice(0, limit);
  const coverage = sources.map((s) => s.coverage);
  return {
    postalCode,
    query,
    checkedRetailers: RETAILERS.length,
    offers,
    matches: matched.length,
    branchMatches: flat.length,
    grouped: groupByOffer,
    complete: coverage.every((c) => c.status === "ok"),
    coverage,
  };
}
