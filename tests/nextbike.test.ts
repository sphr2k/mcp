import { expect, spyOn, test } from "bun:test";
import nextbike from "../workers/nextbike/src/index";

function call(method: string, params: object, access = true) {
  return nextbike.fetch(
    new Request("https://mcp-nextbike.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
    (access ? { access: {} } : {}) as never,
  );
}

test("Welo MCP checks Access and finds nearby rentals and exact bike numbers", async () => {
  const bike = {
    uid: 100,
    name: "BIKE 534465",
    lat: 50.725382,
    lng: 7.107437,
    bike: true,
    active_place: 1,
    bikes_available_to_rent: 1,
    bike_list: [{ number: "534465", bike_type: 431, active: true, state: "ok" }],
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          countries: [
            {
              name: "Welo",
              domain: "wa",
              cities: [
                {
                  uid: 1170,
                  name: "Welo",
                  places: [
                    {
                      ...bike,
                      uid: 101,
                      lat: 50.8,
                      bike_list: [{ ...bike.bike_list[0], number: "123534465" }],
                    },
                    {
                      ...bike,
                      uid: 102,
                      lat: 50.7248611,
                      bikes_available_to_rent: 0,
                      bike_list: [],
                    },
                    bike,
                    {
                      ...bike,
                      uid: 103,
                      bike: false,
                      bikes_available_to_rent: 3,
                      bike_list: [
                        { ...bike.bike_list[0], number: "111111" },
                        { ...bike.bike_list[0], number: "222222", bike_type: 349 },
                        { ...bike.bike_list[0], number: "333333", bike_type: 242 },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    expect((await call("tools/list", {}, false)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    const tools = await (await call("tools/list", {})).text();
    expect(tools).toContain("find_nearby_bikes");
    expect(tools).toContain("find_bike");
    const near = await call("tools/call", {
      name: "find_nearby_bikes",
      arguments: { latitude: 50.7248611, longitude: 7.1090069, radius_m: 300 },
    });
    const text = await near.text();
    expect(text).toContain("distanceMeters");
    expect(text).toContain("534465");
    expect(text).not.toContain("123534465");
    expect(text).not.toContain("/102");
    const found = await call("tools/call", {
      name: "find_bike",
      arguments: { bike_number: "534465" },
    });
    const matches = await found.text();
    expect(matches).toContain("https://nxtb.it/p/100");
    expect(matches).not.toContain("123534465");
    expect(text).toContain("111111");
    expect(text).not.toContain("222222");
    expect(text).not.toContain("333333");
    for (const [option, included, excluded] of [
      ["include_ebikes", "222222", "333333"],
      ["include_cargo_bikes", "333333", "222222"],
    ]) {
      const result = await call("tools/call", {
        name: "find_nearby_bikes",
        arguments: { latitude: 50.7248611, longitude: 7.1090069, [option]: true },
      });
      const response = await result.text();
      expect(response).toContain(included);
      expect(response).not.toContain(excluded);
    }
    const electric = await call("tools/call", {
      name: "find_bike",
      arguments: { bike_number: "222222", include_ebikes: true },
    });
    expect(await electric.text()).toContain("222222");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("city=1170&search=534465");
  } finally {
    fetchMock.mockRestore();
  }
});

test("Nextbike discovers KVB-Rad and applies published vehicle types in a selected city", async () => {
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.hostname === "gbfs.nextbike.net") {
          expect(url.pathname).toContain("nextbike_kg/");
          return Response.json({
            data: {
              vehicle_types: [
                { vehicle_type_id: "999", form_factor: "bicycle", propulsion_type: "human" },
              ],
            },
          });
        }
        const places = url.searchParams.has("list_cities")
          ? []
          : [
              {
                uid: 123,
                name: "Test station",
                lat: 50.94,
                lng: 6.96,
                bike: false,
                active_place: 1,
                bikes_available_to_rent: 1,
                bike_list: [{ number: "123456", bike_type: 999, active: true, state: "ok" }],
              },
            ];
        return Response.json({
          countries: [
            {
              domain: "kg",
              name: "KVB Rad",
              cities: [{ uid: 14, name: "Köln", places }],
            },
          ],
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const networks = await call("tools/call", {
      name: "list_networks",
      arguments: { query: "KVB-Rad" },
    });
    expect(await networks.text()).toContain('"city_id":14');
    const bike = await call("tools/call", {
      name: "find_bike",
      arguments: { city_id: 14, bike_number: "123456" },
    });
    expect(await bike.text()).toContain("https://nxtb.it/p/123");
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain("city=14&search=123456");
  } finally {
    mockFetch.mockRestore();
  }
});
