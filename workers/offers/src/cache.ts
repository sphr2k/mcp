/** Shared R2 snapshots of upstream full market/offer datasets. */
export interface CacheBucket {
  get(key: string): Promise<{ json(): Promise<unknown> } | null>;
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType: string } },
  ): Promise<unknown>;
}
type Snapshot<T> = { v: 1; key: string; expiresAt: number; value: T };
const inflight = new Map<string, Promise<unknown>>();

export function snapshotKey(
  kind: "markets" | "offers",
  retailer: string,
  identifier: string,
): string {
  if (!/^(edeka|lidl|aldi-sued|rewe)$/.test(retailer)) throw new Error("Invalid retailer");
  if (!/^[a-zA-Z0-9-]{1,40}$/.test(identifier)) throw new Error("Invalid cache identifier");
  return "offers/v1/" + kind + "/" + retailer + "/" + identifier + ".json";
}

/** Reject obviously misrouted cross-retailer RPC market responses before caching. */
export function matchesMarketRetailer(
  retailer: string,
  value: unknown,
): value is { id: string; name: string; postalCode: string; address: string }[] {
  if (!Array.isArray(value)) return false;
  return value.every((market) => {
    if (
      !market ||
      typeof market.id !== "string" ||
      typeof market.name !== "string" ||
      typeof market.postalCode !== "string" ||
      typeof market.address !== "string"
    )
      return false;
    if (retailer === "lidl") return /^DE\d+$/.test(market.id);
    if (retailer === "aldi-sued") return market.id === "aldi-sued";
    if (retailer === "rewe")
      return (
        (/^\d+$/.test(market.id) || /^region-\d{5}$/.test(market.id)) && /REWE/i.test(market.name)
      );
    if (retailer === "edeka") return /^\d+$/.test(market.id) && !/\bREWE\b/i.test(market.name);
    return false;
  });
}

export async function cachedSnapshot<T>(
  bucket: CacheBucket,
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
  validate: (value: unknown) => value is T,
  now: () => number = Date.now,
): Promise<T> {
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const operation = (async () => {
    try {
      const stored = await bucket.get(key);
      if (stored) {
        const snapshot = (await stored.json()) as Partial<Snapshot<T>>;
        if (
          snapshot.v === 1 &&
          snapshot.key === key &&
          typeof snapshot.expiresAt === "number" &&
          snapshot.expiresAt > now() &&
          validate(snapshot.value)
        )
          return snapshot.value;
      }
    } catch (error) {
      console.warn("R2 read failed; fetching upstream", key, error);
    }
    const data = await load();
    if (!validate(data)) throw new Error("Mismatched upstream response for " + key);
    try {
      const snapshot: Snapshot<T> = {
        v: 1,
        key,
        expiresAt: now() + 1000 * ttlSeconds,
        value: data,
      };
      await bucket.put(key, JSON.stringify(snapshot), {
        httpMetadata: { contentType: "application/json" },
      });
    } catch (error) {
      console.warn("R2 write failed; returning upstream data", key, error);
    }
    return data;
  })();
  inflight.set(key, operation);
  try {
    return await operation;
  } finally {
    if (inflight.get(key) === operation) inflight.delete(key);
  }
}
