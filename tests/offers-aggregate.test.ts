import { describe, expect, test } from "bun:test";
import {
  aggregateOffers,
  groupIdenticalOffers,
  verifyUpstreamIdentity,
  type Market,
  type Upstream,
} from "../workers/offers/src/aggregate";

const zip = "53113";
const mk = (id: string, name: string, postalCode = zip): Market => ({
  id,
  name,
  postalCode,
  address: name,
});
function fixture(opts: { misroute?: string; fail?: string } = {}): Upstream {
  const sources: Record<string, Market[]> = {
    edeka: [mk("128", "EDEKA Markt Steilen"), mk("129", "EDEKA Markt Altstadt")],
    lidl: [mk("DE777", "Lidl Hauptbahnhof", "53111")],
    "aldi-sued": [mk("aldi-sued", "ALDI SÜD")],
    rewe: [mk("region-53113", "REWE Regional")],
  };
  const items: Record<string, { title: string; price_numeric: number }[]> = {
    edeka: [{ title: "Kölln Zarte Haferflocken", price_numeric: 1.89 }],
    lidl: [{ title: "Kölln Kernige Flocken", price_numeric: 1.59 }],
    "aldi-sued": [{ title: "Haferflocken Eigenmarke", price_numeric: 0.99 }],
    rewe: [{ title: "Kölln Flocken", price_numeric: 2.19 }],
  };
  return {
    async markets(retailer: string) {
      await Bun.sleep(retailer === "lidl" ? 25 : retailer === "edeka" ? 3 : 8);
      return sources[retailer] || [];
    },
    async offers(retailer: string, marketId: string) {
      await Bun.sleep(retailer === "rewe" ? 2 : retailer === "lidl" ? 30 : 10);
      if (retailer === opts.fail) throw new Error("Simulated provider outage");
      return {
        retailer: retailer === opts.misroute ? "rewe" : retailer,
        marketId,
        offers: items[retailer] || [],
      };
    },
  };
}

describe("aggregated offers search", () => {
  test("one query spans all chains, matches partial product words, reports scope and sorts prices", async () => {
    const result = await aggregateOffers(fixture(), zip, "Kölln Flocken");
    expect(result.checkedRetailers).toBe(4);
    expect(result.complete).toBe(true);
    expect(result.offers.map((m) => m.retailer)).toEqual(["lidl", "edeka", "rewe"]);
    expect(result.offers.map((m) => m.offer.priceEUR)).toEqual([1.59, 1.89, 2.19]);
    expect(result.matches).toBe(3);
    expect(result.branchMatches).toBe(4);
    expect(result.grouped).toBe(true);
    expect(result.offers.find((m) => m.retailer === "edeka")?.markets?.map((m) => m.id)).toEqual([
      "128",
      "129",
    ]);
    expect(result.offers.find((m) => m.retailer === "rewe")?.sourceScope).toBe("regional");
    expect(result.offers.find((m) => m.retailer === "aldi-sued")).toBeUndefined();
    expect(result.coverage).toHaveLength(4);
  });

  test("failed provider does not masquerade as no offers and other retailers still succeed", async () => {
    const result = await aggregateOffers(fixture({ fail: "lidl" }), zip, "Kölln Flocken");
    expect(result.complete).toBe(false);
    expect(result.coverage.find((c) => c.retailer === "lidl")?.status).toBe("unavailable");
    expect(result.offers.every((m) => m.retailer !== "lidl")).toBe(true);
    expect(result.offers.some((m) => m.retailer === "rewe")).toBe(true);
  });

  test("mismatched upstream retailer must never silently appear under requested retailer", async () => {
    const result = await aggregateOffers(fixture({ misroute: "edeka" }), zip, "Kölln Flocken");
    expect(result.coverage.find((c) => c.retailer === "edeka")?.marketsChecked).toBe(0);
    expect(result.coverage.find((c) => c.retailer === "edeka")?.status).toBe("unavailable");
    expect(result.offers.every((m) => m.retailer !== "edeka")).toBe(true);
    expect(result.complete).toBe(false);
    expect(() =>
      verifyUpstreamIdentity("lidl", mk("DE777", "Lidl"), {
        retailer: "edeka",
        marketId: "DE777",
        offers: [],
      }),
    ).toThrow("identity mismatch");
  });

  test("partial coverage is explicit when market scan is capped", async () => {
    const result = await aggregateOffers(fixture(), zip, "Kölln", 1, 1);
    expect(result.coverage.find((c) => c.retailer === "edeka")?.status).toBe("partial");
    expect(result.offers).toHaveLength(1);
    expect(result.matches).toBe(3);
    expect(result.complete).toBe(false);
  });
});

test("limits cold upstream concurrency while checking all returned markets", async () => {
  let active = 0,
    peak = 0;
  const upstream: Upstream = {
    async markets(retailer) {
      const n = retailer === "edeka" || retailer === "lidl" ? 10 : 1;
      return Array.from({ length: n }, (_, i) =>
        mk(
          retailer === "edeka"
            ? String(300 + i)
            : retailer === "lidl"
              ? "DE" + (500 + i)
              : retailer === "rewe"
                ? "region-53113"
                : "aldi-sued",
          retailer + "-" + i,
        ),
      );
    },
    async offers(retailer, marketId) {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(10);
      active--;
      return { retailer, marketId, offers: [] };
    },
  };
  const result = await aggregateOffers(upstream, zip, "Kölln");
  expect(result.complete).toBe(true);
  expect(result.coverage.find((x) => x.retailer === "edeka")?.marketsChecked).toBe(10);
  expect(result.coverage.find((x) => x.retailer === "lidl")?.marketsChecked).toBe(10);
  expect(peak).toBeLessThanOrEqual(6);
  expect(peak).toBeGreaterThan(1);
});

test("flat compatibility mode retains one result for every market", async () => {
  const result = await aggregateOffers(fixture(), zip, "Kölln Flocken", 30, 10, false);
  expect(result.offers.map((o) => o.retailer)).toEqual(["lidl", "edeka", "edeka", "rewe"]);
  expect(result.offers.every((o) => o.markets === undefined)).toBe(true);
  expect(result.matches).toBe(4);
  expect(result.branchMatches).toBe(4);
  expect(result.grouped).toBe(false);
});

test("grouping keeps different prices and validity dates distinct and deduplicates repeated branch", () => {
  const base = {
    retailer: "edeka" as const,
    sourceScope: "store" as const,
    market: mk("128", "EDEKA Steilen"),
    offer: {
      title: "EDEKA Weidebutter",
      priceEUR: 1.11,
      originalPrice: "1,11 €",
      basePrice: "250 g",
      validUntil: "2026-11-14",
      image: "",
      category: "Molkerei",
    },
  };
  const rows = [
    base,
    { ...base, market: mk("129", "EDEKA Altstadt") },
    { ...base, market: mk("128", "EDEKA Steilen") },
    { ...base, offer: { ...base.offer, priceEUR: 1.29 } },
    { ...base, offer: { ...base.offer, validUntil: "2026-11-21" } },
    { ...base, retailer: "rewe" as const, sourceScope: "regional" as const },
  ];
  const grouped = groupIdenticalOffers(rows);
  expect(grouped).toHaveLength(4);
  expect(grouped[0].markets?.map((x) => x.id)).toEqual(["128", "129"]);
  expect(grouped[1].offer.priceEUR).toBe(1.29);
  expect(grouped[2].offer.validUntil).toBe("2026-11-21");
  expect(grouped[3].retailer).toBe("rewe");
});
