import { describe, expect, test } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildArtifacts } from "../scripts/geo";
import {
  canonical,
  distanceKm,
  tileFor,
  tilesNear,
  parseAddress,
  resolveAddress,
  marketsWithinRadius,
  findNearbyGeoStores,
  type GeoManifest,
  type AddressTuple,
  type StoreTuple,
} from "../workers/offers/src/geo";
import { marketMatchesOsm, searchNearbyOffers } from "../workers/offers/src/geo-search";
import type { CacheBucket } from "../workers/offers/src/cache";
import type { Upstream } from "../workers/offers/src/aggregate";

const point = { lat: 50.731, lon: 7.098 };

describe("offline geo lookup", () => {
  test("correct German street normalization and strict address matching", () => {
    expect(canonical("Königstraße")).toBe(canonical("Königstr."));
    expect(parseAddress("Königstraße 79, Bonn").city).toBe("Bonn");
    expect(parseAddress("Königstraße 79, 53115 Bonn").postcode).toBe("53115");
    expect(() => parseAddress("Bonn, Südstadt")).toThrow("Street and house number");
    const addresses: AddressTuple[] = [["Königstraße", "79-81", "53115", point.lat, point.lon]];
    expect(resolveAddress("Königstr. 79, Bonn", addresses).postcode).toBe("53115");
    expect(() => resolveAddress("Königstr. 80, 53113 Bonn", addresses)).toThrow("not in offline");
  });
  test("uses actual Haversine distance and conservative small tile set", () => {
    expect(distanceKm(point, point)).toBe(0);
    expect(distanceKm(point, { lat: 50.743, lon: 7.098 })).toBeGreaterThan(1);
    const keys = tilesNear(point, 3);
    expect(keys).toContain(tileFor(point.lat, point.lon));
    expect(keys.length).toBeLessThanOrEqual(16);
    const stores: StoreTuple[] = [
      ["edeka", "EDEKA Steilen", "Königstraße", "79-81", "53115", point.lat, point.lon],
      ["lidl", "Far away", "", "", "53179", 50.66, 7.18],
    ];
    expect(marketsWithinRadius(point, 3, stores).map((x) => x.name)).toEqual(["EDEKA Steilen"]);
  });
  test("offline PBF processor output is indexed by city and geo tile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "geo-test-"));
    try {
      const file = join(dir, "out.jsonl");
      writeFileSync(
        file,
        [
          ["a", "Königstraße", "79", "53115", "Bonn", point.lat, point.lon],
          ["a", "Königstraße", "79", "53115", "Bonn", point.lat, point.lon],
          ["a", "Poststraße", "1", "53111", "Bonn", 50.732, 7.099],
          ["s", "lidl", "Lidl Hbf", "Poststraße", "1", "53111", 50.732, 7.099],
          ["s", "lidl", "Lidl Hbf", "Poststraße", "1", "53111", 50.732, 7.099],
        ]
          .map((x) => JSON.stringify(x))
          .join("\n") + "\n",
      );
      const data = await buildArtifacts(file);
      expect(data.addressCount).toBe(2);
      expect(data.storeCount).toBe(1);
      expect(data.cities.get("bonn")).toHaveLength(2);
      expect(data.tiles.get(tileFor(point.lat, point.lon))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("address + geo index + retailer market ID joins only matching retailer stores", async () => {
    const cityHash = "city",
      tileHash = "tile";
    const manifest: GeoManifest = {
      schema: 1,
      sourceUrl: "https://download.geofabrik.de/abc",
      sourceETag: "ETAG",
      sourceLastModified: "date",
      pipelineHash: "build",
      checkedAt: "2026-11-13",
      publishedAt: "2026-11-13",
      cityKeys: { bonn: cityHash },
      tileKeys: { [tileFor(point.lat, point.lon)]: tileHash },
      addressCount: 1,
      storeCount: 2,
    };
    const map = new Map<string, unknown>([
      ["geo/v1/current.json", manifest],
      ["geo/v1/objects/city.json", [["Königstraße", "79", "53115", point.lat, point.lon]]],
      [
        "geo/v1/objects/tile.json",
        [
          ["edeka", "EDEKA Steilen", "Königstraße", "79-81", "53115", point.lat, point.lon],
          ["lidl", "Lidl Hbf", "Poststraße", "1", "53111", 50.732, 7.099],
        ],
      ],
    ]);
    const bucket: CacheBucket = {
      async get(key) {
        const obj = map.get(key);
        return obj ? { json: async () => obj } : null;
      },
      async put() {
        throw new Error("unexpected write");
      },
    };
    const location = await findNearbyGeoStores(bucket, "Königstraße 79, Bonn", 3);
    expect(location.stores).toHaveLength(2);
    expect(
      marketMatchesOsm(
        {
          id: "8000850",
          name: "EDEKA Steilen",
          postalCode: "53115",
          address: "Königstr. 79-81 Bonn 53115",
        },
        location.stores[0]!,
      ),
    ).toBe(true);
    const upstream: Upstream = {
      async markets(retailer, postalCode) {
        if (retailer === "edeka" && postalCode === "53115")
          return [
            {
              id: "8000850",
              name: "EDEKA Steilen",
              postalCode: "53115",
              address: "Königstr. 79-81 Bonn 53115",
            },
          ];
        if (retailer === "lidl" && postalCode === "53111")
          return [
            {
              id: "DE6452",
              name: "Bonn-Hauptbahnhof",
              postalCode: "53111",
              address: "Poststraße 1, Bonn 53111",
            },
          ];
        return [];
      },
      async offers(retailer, marketId) {
        return {
          retailer,
          marketId,
          offers: [{ title: "Kölln Flocken", price_numeric: retailer === "edeka" ? 1.59 : 1.89 }],
        };
      },
    };
    const result = await searchNearbyOffers(
      upstream,
      bucket,
      "Königstraße 79, Bonn",
      3,
      "Kölln",
      20,
    );
    expect(result.offers).toHaveLength(2);
    expect(result.offers.map((x) => x.retailer)).toEqual(["edeka", "lidl"]);
    expect(result.location.unmatchedStores).toBe(0);
    expect(result.offers.every((o) => o.markets?.length === 1)).toBe(true);
    expect(result.offers.every((o) => o.markets?.[0]?.distanceKm !== undefined)).toBe(true);
    const flat = await searchNearbyOffers(
      upstream,
      bucket,
      "Königstraße 79, Bonn",
      3,
      "Kölln",
      20,
      false,
    );
    expect(flat.grouped).toBe(false);
    expect(flat.offers.every((o) => o.markets === undefined)).toBe(true);
    expect(result.location.radiusKm).toBe(3);
  });
});
