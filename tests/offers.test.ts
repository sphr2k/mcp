import { describe, expect, test } from "bun:test";
import { normalizeOffer, searchOffers, type Offer } from "../workers/offers/src/offers";

describe("shared FaserF offers contract", () => {
  test("preserves the upstream-normalized title, price and validity", () => {
    expect(
      normalizeOffer({
        title: "Milka Tafelschokolade",
        price_numeric: 0.99,
        price_raw: "0,99 €",
        base_price: "100 g",
        valid_until: "2026-11-14",
        category: "Süßwaren",
      }),
    ).toEqual({
      title: "Milka Tafelschokolade",
      priceEUR: 0.99,
      originalPrice: "0,99 €",
      basePrice: "100 g",
      image: "",
      validUntil: "2026-11-14",
      category: "Süßwaren",
    });
  });

  test("never fabricates prices for invalid or absent source values", () => {
    expect(normalizeOffer({ title: "Unknown", price_numeric: undefined })).toBeNull();
    expect(normalizeOffer({ title: "Unknown", price_numeric: 0 })).toBeNull();
    expect(normalizeOffer({ title: "Unknown", price_numeric: Number.NaN })).toBeNull();
    expect(normalizeOffer({ title: "Unknown", price_numeric: -1 })).toBeNull();
    expect(normalizeOffer({ title: "", price_numeric: 2.99 })).toBeNull();
  });

  test("filters case-insensitively without changing prices", () => {
    const items = [
      normalizeOffer({ title: "MILKA Gebäck", price_numeric: 2.99, category: "Süßwaren" }),
      normalizeOffer({ title: "Schweinegulasch", price_numeric: 4.49, category: "Fleisch" }),
    ].filter((item): item is Offer => item !== null);
    expect(searchOffers(items, "milka").map((o) => o.priceEUR)).toEqual([2.99]);
    expect(searchOffers(items, " FLEISCH ").map((o) => o.title)).toEqual(["Schweinegulasch"]);
    expect(searchOffers(items, "")).toHaveLength(2);
    expect(
      searchOffers(
        [normalizeOffer({ title: "Kölln Zarte Haferflocken", price_numeric: 2.19 })!],
        "Kölln Flocken",
      ),
    ).toHaveLength(1);
    expect(
      searchOffers(
        [normalizeOffer({ title: "Kölln Zarte Haferflocken", price_numeric: 2.19 })!],
        "Koelln Flocken",
      ),
    ).toHaveLength(1);
  });
});
