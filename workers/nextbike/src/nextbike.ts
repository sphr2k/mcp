import { z } from "zod";

export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);

const placeSchema = z.object({
  uid: z.number().int().positive(),
  name: z.string(),
  lat: latitude,
  lng: longitude,
  bike: z.boolean(),
  active_place: z.number(),
  bikes_available_to_rent: z.number().int().nonnegative(),
  bike_list: z
    .array(
      z.object({
        number: z.string(),
        bike_type: z.number(),
        active: z.boolean(),
        state: z.string(),
      }),
    )
    .nullish(),
});

const mapsUrl = "https://maps2.nextbike.net/maps/nextbike-live.json";
export const defaultCityId = 1170;

const feedSchema = z.object({
  countries: z.array(
    z.object({
      domain: z.string().regex(/^[a-z0-9_-]+$/i),
      name: z.string(),
      country: z.string().optional(),
      cities: z.array(
        z.object({
          uid: z.number(),
          name: z.string(),
          places: z.array(z.unknown()).nullish(),
        }),
      ),
    }),
  ),
});

async function fetchFeed(params: Record<string, string>) {
  const url = new URL(mapsUrl);
  url.search = new URLSearchParams(params).toString();
  // Public, unauthenticated feed: following redirects is allowed here and sends no credentials.
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Nextbike map feed unavailable");
  return feedSchema.parse(await response.json()).countries;
}

function normalize(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");
}

export async function listNetworks(query: string, limit: number) {
  const needle = normalize(query);
  const countries = await fetchFeed({ list_cities: "1" });
  return countries
    .flatMap(({ country, domain, name, cities }) =>
      cities.map(({ uid, name: city }) => ({ city_id: uid, city, network: name, domain, country })),
    )
    .filter(({ city_id, city, network, domain }) =>
      [String(city_id), city, network, domain].some((value) => normalize(value).includes(needle)),
    )
    .sort(
      (a, b) =>
        Number(b.city_id === defaultCityId) - Number(a.city_id === defaultCityId) ||
        a.city.localeCompare(b.city) ||
        a.city_id - b.city_id,
    )
    .slice(0, limit);
}

type Place = z.infer<typeof placeSchema>;
type BikeKind = "bicycle" | "electric" | "cargo";
const knownTypes = new Map<number, BikeKind>([
  ...[150, 196, 261, 346, 428, 431].map((id) => [id, "bicycle"] as const),
  ...[143, 349].map((id) => [id, "electric"] as const),
  ...[121, 238, 239, 240, 241, 242].map((id) => [id, "cargo"] as const),
]);

const vehicleFeed = z.object({
  data: z.object({
    vehicle_types: z.array(
      z.object({
        vehicle_type_id: z.string(),
        form_factor: z.string(),
        propulsion_type: z.string(),
      }),
    ),
  }),
});

async function readTypes(domain: string) {
  const types = new Map(knownTypes);
  try {
    // Public, unauthenticated feed: following redirects is allowed here and sends no credentials.
    const response = await fetch(
      `https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_${domain}/en/vehicle_types.json`,
      { signal: AbortSignal.timeout(3000) },
    );
    if (!response.ok) return types;
    const { data } = vehicleFeed.parse(await response.json());
    for (const { vehicle_type_id, form_factor, propulsion_type } of data.vehicle_types) {
      const id = Number(vehicle_type_id);
      types.delete(id);
      if (form_factor === "cargo_bicycle") types.set(id, "cargo");
      if (form_factor === "bicycle" && propulsion_type === "human") types.set(id, "bicycle");
      if (form_factor === "bicycle" && ["electric", "electric_assist"].includes(propulsion_type))
        types.set(id, "electric");
    }
  } catch {
    // Networks without readable vehicle metadata can still use known Nextbike types.
  }
  return types;
}

export async function fetchPlaces(search?: string, cityId = defaultCityId) {
  const countries = await fetchFeed({ city: String(cityId), ...(search ? { search } : {}) });
  const country = countries.find(({ cities }) => cities.some(({ uid }) => uid === cityId));
  const city = country?.cities.find(({ uid }) => uid === cityId);
  const places = (city?.places ?? []).flatMap((raw) => {
    const place = placeSchema.safeParse(raw);
    return place.success && place.data.active_place === 1 ? [place.data] : [];
  });
  const needsTypes = places.some((place) =>
    place.bike_list?.some((bike) => !knownTypes.has(bike.bike_type)),
  );
  const types = country && needsTypes ? await readTypes(country.domain) : knownTypes;
  return { places, types };
}

type PlaceFeed = Awaited<ReturnType<typeof fetchPlaces>>;
export type BikeFilter = { include_ebikes: boolean; include_cargo_bikes: boolean };

function rentableNumbers(place: Place, filter: BikeFilter, types: ReadonlyMap<number, BikeKind>) {
  const available = (place.bike_list ?? []).filter((bike) => bike.active && bike.state === "ok");
  // An aggregate count cannot tell us which individual bike is unavailable.
  if (available.length !== place.bikes_available_to_rent) return [];
  return available
    .filter(({ bike_type }) => {
      const kind = types.get(bike_type);
      return (
        kind === "bicycle" ||
        (kind === "electric" && filter.include_ebikes) ||
        (kind === "cargo" && filter.include_cargo_bikes)
      );
    })
    .map(({ number }) => number);
}

function summarize(place: Place, bikeNumbers: string[]) {
  return {
    name: place.name,
    kind: place.bike ? "bike" : "station",
    latitude: place.lat,
    longitude: place.lng,
    bikesAvailable: bikeNumbers.length,
    bikeNumbers,
    nextbikeUrl: `https://nxtb.it/p/${place.uid}`,
    mapUrl: `https://www.openstreetmap.org/?mlat=${place.lat}&mlon=${place.lng}#map=19/${place.lat}/${place.lng}`,
  };
}

function distanceM(lat: number, lng: number, place: Place) {
  const radians = Math.PI / 180;
  const a =
    Math.sin(((place.lat - lat) * radians) / 2) ** 2 +
    Math.cos(lat * radians) *
      Math.cos(place.lat * radians) *
      Math.sin(((place.lng - lng) * radians) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function nearby(
  { places, types }: PlaceFeed,
  lat: number,
  lng: number,
  radius: number,
  limit: number,
  filter: BikeFilter,
) {
  return places
    .map((place) => ({ place, distance: distanceM(lat, lng, place) }))
    .filter(({ distance }) => distance <= radius)
    .map((row) => ({ ...row, bikeNumbers: rentableNumbers(row.place, filter, types) }))
    .filter(({ bikeNumbers }) => bikeNumbers.length > 0)
    .sort((a, b) => a.distance - b.distance || a.place.uid - b.place.uid)
    .slice(0, limit)
    .map(({ place, distance, bikeNumbers }) => ({
      ...summarize(place, bikeNumbers),
      distanceMeters: Math.round(distance),
    }));
}

export function findBike({ places, types }: PlaceFeed, number: string, filter: BikeFilter) {
  return places
    .filter((place) => rentableNumbers(place, filter, types).includes(number))
    .map((place) => summarize(place, [number]));
}
