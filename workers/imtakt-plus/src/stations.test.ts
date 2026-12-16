import { expect, test } from "bun:test";
import { StationIndex, stationName, type Bucket } from "./stations";
import { Swb } from "./swb";

type Row = [string, string, number, number];
// Builds a bucket in the pack format pipelines/stations publishes.
export function bucketWith(rows: Row[], build = "0123456789abcdef") {
  const tiles = new Map<string, Row[]>();
  for (const r of rows) {
    const key = `${Math.floor(r[2] / 0.1)}/${Math.floor(r[3] / 0.1)}`;
    tiles.set(key, [...(tiles.get(key) ?? []), r]);
  }
  const encoder = new TextEncoder();
  let pack = new Uint8Array();
  const index: Record<string, [number, number]> = {};
  for (const [key, entries] of tiles) {
    const bytes = encoder.encode(JSON.stringify(entries));
    index[key] = [pack.length, bytes.length];
    pack = new Uint8Array([...pack, ...bytes]);
  }
  const objects: Record<string, string | Uint8Array> = {
    "index/current.json": JSON.stringify({ build }),
    [`index/${build}/index.json`]: JSON.stringify({
      format: "stations-pack/v1",
      build,
      tileDegrees: 0.1,
      tiles: index,
    }),
    [`index/${build}/pack.bin`]: pack,
  };
  const reads: string[] = [];
  const bucket: Bucket = {
    async get(key, options) {
      reads.push(key);
      const value = objects[key];
      if (value === undefined) return null;
      const bytes = typeof value === "string" ? encoder.encode(value) : value;
      const r = options?.range;
      const slice = r ? bytes.slice(r.offset, r.offset + r.length) : bytes;
      return { text: async () => new TextDecoder().decode(slice) };
    },
  };
  return { bucket, reads };
}
const neumarkt: Row = ["de:05315:11111", "Köln Neumarkt", 50.93577, 6.947678];
const imTaktNeumarkt = { name: "Köln Neumarkt", lat: 50.935882568359375, lon: 6.947816848754883 };

test("names compare without case, punctuation and spacing", () => {
  expect(stationName("Troisdorf Kunsthaus / Tor 3")).toBe(stationName("Troisdorf Kunsthaus Tor 3"));
  expect(stationName("Kerpen Götzenkirchen Im alten Hof")).toBe(
    stationName("Kerpen Götzenkirchen Im Alten Hof"),
  );
});
test("the same name within 1 km identifies the DHID, reading only the tiles around", async () => {
  const { bucket, reads } = bucketWith([
    neumarkt,
    ["de:05315:11110", "Köln Heumarkt", 50.935705, 6.959995],
    ["de:09162:1", "München Marienplatz", 48.137, 11.575],
  ]);
  const index = new StationIndex(bucket);
  expect(await index.find(imTaktNeumarkt)).toMatchObject({ dhid: "de:05315:11111" });
  expect(reads.filter((k) => k.endsWith("pack.bin")).length).toBeLessThanOrEqual(9);
  expect(await index.find({ ...imTaktNeumarkt, name: "Köln Zollstock Gottesweg" })).toBeNull();
  // Same name, too far away, or twice nearby: no DHID.
  expect(await index.find({ ...imTaktNeumarkt, lat: 50.95 })).toBeNull();
  const twice = new StationIndex(
    bucketWith([neumarkt, ["de:05315:99999", "Köln Neumarkt", 50.936, 6.948]]).bucket,
  );
  expect(await twice.find(imTaktNeumarkt)).toBeNull();
});
test("the VRS stop is the one whose global ID is the DHID", async () => {
  const { bucket } = bucketWith([
    ["de:07138:020021", "Rheinbreitbach Wohnpark", 50.62082, 7.229716],
  ]);
  const searched: string[] = [];
  const swb = new Swb(
    "https://swb.test/api/v1/",
    async (url) => {
      searched.push(url.searchParams.get("title") ?? "");
      return Response.json({
        data: [
          {
            properties: {
              title: "Wohnpark (Rheinbreitbach)",
              vrsnr: "96734",
              gloablId: "de:07138:020021",
              class: "Stop",
              centerx: "7.2297",
              centery: "50.6208",
            },
          },
          {
            properties: {
              title: "Wohnpark (Elsewhere)",
              vrsnr: "11111",
              gloablId: "de:05315:11111",
              class: "Stop",
              centerx: "7.2297",
              centery: "50.6208",
            },
          },
        ],
      });
    },
    new StationIndex(bucket),
  );
  expect(await swb.stop({ name: "Rheinbreitbach Wohnpark", lat: 50.6208, lon: 7.2297 })).toEqual({
    id: "96734",
    name: "Wohnpark (Rheinbreitbach)",
    dhid: "de:07138:020021",
  });
  expect(searched).toEqual(["Rheinbreitbach Wohnpark"]);
});
test("with an index but no DHID there is no board stop; without an index the name rule applies", async () => {
  const fetcher = async () =>
    Response.json({
      data: [
        {
          properties: {
            title: "Gottesweg (Köln)",
            vrsnr: "12013",
            gloablId: "de:05315:12013",
            class: "Stop",
            centerx: "6.941566",
            centery: "50.910363",
          },
        },
      ],
    });
  const p = { name: "Köln Zollstock Gottesweg", lat: 50.9104, lon: 6.9416 };
  const withIndex = new Swb(
    "https://swb.test/api/v1/",
    fetcher,
    new StationIndex(bucketWith([neumarkt]).bucket),
  );
  expect(await withIndex.stop(p)).toBeNull();
  const broken: Bucket = { get: async () => null };
  const fallback = new Swb("https://swb.test/api/v1/", fetcher, new StationIndex(broken));
  expect(await fallback.stop(p)).toEqual({ id: "12013", name: "Gottesweg (Köln)" });
});
