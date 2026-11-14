import {
  aggregateOffers,
  type AggregateResult,
  type Market,
  type Upstream,
  type Retailer,
} from "./aggregate";
import { canonical, findNearbyGeoStores, type NearbyGeoStore } from "./geo";
import type { CacheBucket } from "./cache";

export type GeoSearchResult = AggregateResult & {
  location: {
    address: string;
    postcode: string;
    lat: number;
    lon: number;
    radiusKm: number;
    geoStoresFound: number;
    geoStoresMatched: number;
    unmatchedStores: number;
    indexedAt: string;
    precision: "address";
    attribution: string;
  };
};

/** Use retailer identities only when the actual OSM location matches an API market.
 * Never infer store prices from a generic nearby OSM POI.
 */
export function marketMatchesOsm(market: Market, osm: NearbyGeoStore): boolean {
  if (osm.postcode && market.postalCode !== osm.postcode) return false;
  const address = canonical(market.address);
  if (osm.street && address.includes(canonical(osm.street))) {
    if (!osm.house) return true;
    const number = /^\d+/.exec(osm.house)?.[0];
    return !!number && new RegExp("(?:^|\\D)" + number + "(?:\\D|$)").test(market.address);
  }
  // Very distinctive matching name as fallback, never "EDEKA" alone.
  const osmName = canonical(osm.name).replace(/^(edeka|lidl|rewe|aldisud)/, "");
  const marketName = canonical(market.name).replace(/^(edeka|lidl|rewe|aldisud)/, "");
  return (
    osmName.length >= 5 &&
    marketName.length >= 5 &&
    (osmName.includes(marketName) || marketName.includes(osmName))
  );
}
const realStores = ["edeka", "lidl"] as const;

export async function searchNearbyOffers(
  upstream: Upstream,
  bucket: CacheBucket,
  address: string,
  radiusKm: number,
  query: string,
  limit: number,
  groupByOffer: boolean = true,
): Promise<GeoSearchResult> {
  const { origin, stores, manifest } = await findNearbyGeoStores(bucket, address, radiusKm);
  const selected = new Map<Retailer, Market[]>();
  const totalNearby = new Map<Retailer, number>();
  const mappedNearby = new Map<Retailer, number>();
  const lookupFailures = new Map<Retailer, string[]>();
  const distances = new Map<string, number>();
  const byRetailer = (retailer: Retailer) => stores.filter((s) => s.retailer === retailer);

  // Discover only the candidate postcode groups present within the actual radius.
  // The bounded parallelism and per-retailer R2 cache prevent bulk API requests.
  const uniqueLookups: Array<{ retailer: Retailer; postcode: string }> = [];
  for (const retailer of realStores) {
    const local = byRetailer(retailer);
    totalNearby.set(retailer, local.length);
    mappedNearby.set(retailer, 0);
    const postcodes = [...new Set(local.map((s) => s.postcode).filter((p) => /^\d{5}$/.test(p)))];
    if (postcodes.length > 12) throw new Error("Too many postal code groups within radius");
    for (const postcode of postcodes) uniqueLookups.push({ retailer, postcode });
  }
  const discovered = new Map<string, Market[]>();
  const errors = new Map<string, string>();
  let cursor = 0;
  const worker = async () => {
    while (cursor < uniqueLookups.length) {
      const { retailer, postcode } = uniqueLookups[cursor++]!;
      try {
        discovered.set(retailer + "/" + postcode, await upstream.markets(retailer, postcode));
      } catch (e) {
        errors.set(retailer + "/" + postcode, String(e).slice(0, 150));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, uniqueLookups.length) }, worker));
  for (const retailer of realStores) {
    const markets = new Map<string, Market>();
    for (const osm of byRetailer(retailer)) {
      const found = (discovered.get(retailer + "/" + osm.postcode) ?? []).find((m) =>
        marketMatchesOsm(m, osm),
      );
      if (!found) continue;
      mappedNearby.set(retailer, (mappedNearby.get(retailer) ?? 0) + 1);
      markets.set(found.id, found);
      const k = retailer + "/" + found.id;
      distances.set(k, Math.min(distances.get(k) ?? Infinity, osm.distanceKm));
    }
    selected.set(retailer, [...markets.values()]);
    lookupFailures.set(
      retailer,
      [...errors.entries()]
        .filter(([k]) => k.startsWith(retailer + "/"))
        .map(([k, v]) => k + ": " + v),
    );
  }
  // Regional price sources are shown only if an actual corresponding OSM store is
  // inside the radius. Regional prices remain explicitly marked regional.
  for (const retailer of ["rewe", "aldi-sued"] as const) {
    const shops = byRetailer(retailer);
    totalNearby.set(retailer, shops.length);
    mappedNearby.set(retailer, 0);
    if (!shops.length) {
      selected.set(retailer, []);
      continue;
    }
    try {
      const rows = await upstream.markets(retailer, origin.postcode);
      selected.set(retailer, rows.slice(0, 1));
      mappedNearby.set(retailer, shops.length);
    } catch (e) {
      selected.set(retailer, []);
      lookupFailures.set(retailer, [String(e).slice(0, 150)]);
    }
  }

  const scoped: Upstream = {
    markets: async (retailer) => selected.get(retailer as Retailer) ?? [],
    offers: (retailer, marketId, marketUrl) => upstream.offers(retailer, marketId, marketUrl),
  };
  const result = await aggregateOffers(scoped, origin.postcode, query, limit, 10, groupByOffer);
  let unmatchedStores = 0;
  for (const coverage of result.coverage) {
    const retailer = coverage.retailer;
    const unmapped = Math.max(
      0,
      (totalNearby.get(retailer) ?? 0) - (mappedNearby.get(retailer) ?? 0),
    );
    unmatchedStores += unmapped;
    const error = lookupFailures.get(retailer) ?? [];
    if (error.length) coverage.errors.push(...error);
    if (unmapped || error.length) {
      coverage.errors.push(
        ...(unmapped ? [unmapped + " OSM shops could not be linked to retailer market IDs"] : []),
      );
      coverage.status = coverage.marketsChecked ? "partial" : "unavailable";
    }
  }
  return {
    ...result,
    complete: result.coverage.every((c) => c.status === "ok"),
    offers: result.offers.map((o) => {
      const markets = o.markets
        ?.map((m) => ({
          ...m,
          distanceKm: distances.get(o.retailer + "/" + m.id),
        }))
        .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
      const representative = markets?.[0] ?? o.market;
      return {
        ...o,
        market: representative,
        ...(markets ? { markets } : {}),
        distanceKm: distances.get(o.retailer + "/" + representative.id),
      };
    }),
    location: {
      address,
      postcode: origin.postcode,
      lat: origin.lat,
      lon: origin.lon,
      radiusKm,
      geoStoresFound: stores.length,
      geoStoresMatched: [...mappedNearby.values()].reduce((a, b) => a + b, 0),
      unmatchedStores,
      indexedAt: manifest.publishedAt,
      precision: "address",
      attribution: "© OpenStreetMap contributors (ODbL 1.0) · Geofabrik",
    },
  };
}
