import { expect, spyOn, test } from "bun:test";
import { Swb } from "./swb";

function swbWith(results: Record<string, unknown>[]) {
  return new Swb("https://swb.test/api/v1/", async (url) => {
    expect(url.pathname).toBe("/api/v1/journeys/ass/locations");
    return Response.json({ data: results.map((properties) => ({ properties })) });
  });
}
const at = (title: string, vrsnr: string, lat: number, lon: number) => ({
  title,
  vrsnr,
  class: "Stop",
  centery: String(lat),
  centerx: String(lon),
});

test("a VRS stop matches when all its words occur in the station name nearby", async () => {
  const swb = swbWith([
    at("Gottesweg (Köln)", "12013", 50.910363, 6.941566),
    at("Zollstock Südfriedhof (Köln)", "12016", 50.9065, 6.9395),
  ]);
  expect(await swb.stop({ name: "Köln Zollstock Gottesweg", lat: 50.9104, lon: 6.9416 })).toEqual({
    id: "12013",
    name: "Gottesweg (Köln)",
  });
});
test("extra words, distance or two candidates prevent a match", async () => {
  const p = { name: "Gummersbach Bf", lat: 51.0262, lon: 7.5642 };
  expect(
    await swbWith([at("Am alten Bahnhof (Gummersbach)", "48640", 51.0262, 7.5642)]).stop(p),
  ).toBeNull();
  expect(await swbWith([at("Gummersbach Bf", "48101", 51.04, 7.5642)]).stop(p)).toBeNull();
  expect(
    await swbWith([
      at("Bonn Hbf", "61101", 50.732, 7.097),
      at("Colmantstr./Hbf (Bonn)", "61162", 50.7317, 7.0961),
    ]).stop({
      name: "Bonn Hbf",
      lat: 50.732,
      lon: 7.097,
    }),
  ).toEqual({ id: "61101", name: "Bonn Hbf" });
  expect(
    await swbWith([]).stop({ name: "München Marienplatz", lat: 48.137, lon: 11.575 }),
  ).toBeNull();
});
test("requests carry a User-Agent, and a rejected one is logged", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const stop = { id: "61101", name: "Bonn Hbf" };
    // Like the live API: 401 without a User-Agent.
    const live = new Swb("https://swb.test/api/v1/", async (_url, init) =>
      new Headers(init?.headers).has("user-agent")
        ? Response.json({ data: [] })
        : Response.json({ error: "unauthorized" }, { status: 401 }),
    );
    expect(await live.board(stop)).toEqual({ stop, departures: [] });
    expect(warn).not.toHaveBeenCalled();
    const down = new Swb("https://swb.test/api/v1/", async () => new Response("", { status: 503 }));
    await expect(down.board(stop)).rejects.toThrow("SWB HTTP 503");
    expect(warn).toHaveBeenCalledWith(
      "SWB request failed",
      "stationboards/ass/61101",
      "Error: SWB HTTP 503",
    );
  } finally {
    warn.mockRestore();
  }
});
