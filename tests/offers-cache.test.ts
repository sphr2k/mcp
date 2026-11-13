import { describe, expect, test } from "bun:test";
import {
  cachedSnapshot,
  snapshotKey,
  matchesMarketRetailer,
  type CacheBucket,
} from "../workers/offers/src/cache";

class FakeR2 implements CacheBucket {
  objects = new Map<string, string>();
  writes = 0;
  async get(key: string) {
    const value = this.objects.get(key);
    return value === undefined ? null : { json: async () => JSON.parse(value) };
  }
  async put(key: string, data: string) {
    this.writes++;
    this.objects.set(key, data);
  }
}
describe("Offers R2 cache", () => {
  test("rejects cross-retailer market responses", () => {
    const rewe = [{ id: "1940072", name: "REWE Bonn", postalCode: "53111", address: "Bonn" }];
    const edeka = [{ id: "5625811", name: "E center Mohr", postalCode: "53119", address: "Bonn" }];
    const lidl = [{ id: "DE1699", name: "Endenich", postalCode: "53115", address: "Bonn" }];
    expect(matchesMarketRetailer("edeka", rewe)).toBe(false);
    expect(matchesMarketRetailer("rewe", edeka)).toBe(false);
    expect(matchesMarketRetailer("lidl", rewe)).toBe(false);
    expect(matchesMarketRetailer("lidl", lidl)).toBe(true);
    expect(matchesMarketRetailer("edeka", edeka)).toBe(true);
  });

  test("separates retailers and stores", () => {
    expect(snapshotKey("markets", "edeka", "53113")).not.toBe(
      snapshotKey("markets", "rewe", "53113"),
    );
    expect(snapshotKey("offers", "lidl", "DE1699")).not.toBe(
      snapshotKey("offers", "lidl", "DE1483"),
    );
    expect(() => snapshotKey("offers", "lidl", "../bad")).toThrow();
  });

  test("reuses a snapshot, then expires it", async () => {
    const bucket = new FakeR2();
    const key = snapshotKey("markets", "lidl", "53115");
    let loads = 0;
    const load = async () => {
      loads++;
      return [{ id: "DE1699" }];
    };
    const valid = (v: unknown): v is Awaited<ReturnType<typeof load>> =>
      Array.isArray(v) && v.every((x) => x?.id === "DE1699");
    await cachedSnapshot(bucket, key, 30, load, valid, () => 1_000);
    await cachedSnapshot(bucket, key, 30, load, valid, () => 2_000);
    expect(loads).toBe(1);
    await cachedSnapshot(bucket, key, 30, load, valid, () => 32_000);
    expect(loads).toBe(2);
  });

  test("rejects wrongly attributed cached responses", async () => {
    const bucket = new FakeR2();
    const key = snapshotKey("offers", "edeka", "5625811");
    bucket.objects.set(
      key,
      JSON.stringify({
        v: 1,
        key,
        expiresAt: 9_999_999,
        value: { retailer: "rewe", marketId: "5625811", offers: [1] },
      }),
    );
    const valid = (v: unknown): v is { retailer: string; marketId: string; offers: unknown[] } =>
      !!v &&
      typeof v === "object" &&
      "retailer" in v &&
      v.retailer === "edeka" &&
      "marketId" in v &&
      v.marketId === "5625811" &&
      "offers" in v &&
      Array.isArray(v.offers);
    const value = await cachedSnapshot(
      bucket,
      key,
      3600,
      async () => ({ retailer: "edeka", marketId: "5625811", offers: [2] }),
      valid,
      () => 2_000,
    );
    expect(value.retailer).toBe("edeka");
    expect(value.offers).toEqual([2]);
  });

  test("coalesces concurrent misses", async () => {
    const bucket = new FakeR2();
    const key = snapshotKey("offers", "rewe", "region-53113");
    let calls = 0;
    const load = async () => {
      calls++;
      await Promise.resolve();
      return { retailer: "rewe" };
    };
    const valid = (v: unknown): v is { retailer: string } =>
      !!v && typeof v === "object" && "retailer" in v && v.retailer === "rewe";
    await Promise.all(
      Array.from({ length: 8 }, () => cachedSnapshot(bucket, key, 100, load, valid)),
    );
    expect(calls).toBe(1);
    expect(bucket.writes).toBe(1);
  });

  test("falls back to upstream on R2 storage failure", async () => {
    const bucket: CacheBucket = {
      get: async () => {
        throw new Error("R2 offline");
      },
      put: async () => {
        throw new Error("R2 offline");
      },
    };
    const result = await cachedSnapshot(
      bucket,
      snapshotKey("offers", "lidl", "DE1699"),
      100,
      async () => ({ retailer: "lidl" }),
      (v): v is { retailer: string } =>
        !!v && typeof v === "object" && "retailer" in v && v.retailer === "lidl",
    );
    expect(result.retailer).toBe("lidl");
  });
});
