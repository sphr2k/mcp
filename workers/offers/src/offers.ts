/** Pure TS presentation boundary for already-normalized FaserF offers. */
export type RawOffer = {
  title?: string;
  price_numeric?: number | null;
  price_raw?: string;
  base_price?: string;
  picture?: string;
  valid_until?: string | null;
  category?: string;
};

export type Offer = {
  title: string;
  priceEUR: number;
  originalPrice: string;
  basePrice: string;
  image: string;
  validUntil: string;
  category: string;
};

export function normalizeOffer(raw: RawOffer): Offer | null {
  // FaserF's existing Grocery Deals coordinator performs retailer-specific parsing.
  const priceEUR = raw.price_numeric;
  if (!raw.title || typeof priceEUR !== "number" || !Number.isFinite(priceEUR) || priceEUR <= 0)
    return null;
  return {
    title: raw.title,
    priceEUR,
    originalPrice: raw.price_raw ?? "",
    basePrice: raw.base_price ?? "",
    image: raw.picture ?? "",
    validUntil: raw.valid_until ?? "",
    category: raw.category ?? "",
  };
}

export function searchOffers(offers: readonly Offer[], query: string): Offer[] {
  const fold = (text: string) =>
    text
      .toLocaleLowerCase("de")
      .replaceAll("ä", "ae")
      .replaceAll("ö", "oe")
      .replaceAll("ü", "ue")
      .replaceAll("ß", "ss");
  const tokens = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [...offers];
  return offers.filter((offer) => {
    const haystack = fold([offer.title, offer.basePrice, offer.category].join(" "));
    return tokens.every((token) => haystack.includes(token));
  });
}
