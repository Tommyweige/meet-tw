import { describe, expect, it } from "vitest";
import type { NearbyPlace } from "../types/api";
import { googleMapsDirectionsUrl, googleMapsPlaceUrl, placesNearestFirst } from "./nearbyPlaces";

function place(partial: Partial<NearbyPlace> & Pick<NearbyPlace, "name" | "distance_m">): NearbyPlace {
  return {
    place_id: partial.place_id ?? partial.name,
    name: partial.name,
    category: partial.category ?? "餐廳",
    lon: partial.lon ?? 121.5,
    lat: partial.lat ?? 25.0,
    distance_m: partial.distance_m,
  };
}

describe("placesNearestFirst", () => {
  it("orders 附近地點 from nearest to farthest and leaves the input alone", () => {
    const places = [
      place({ name: "遠的公園", category: "公園", distance_m: 300 }),
      place({ name: "近的咖啡", category: "咖啡店", distance_m: 10 }),
      place({ name: "中間的店", category: "餐廳", distance_m: 100 }),
    ];

    expect(placesNearestFirst(places).map((p) => p.name)).toEqual(["近的咖啡", "中間的店", "遠的公園"]);
    expect(places.map((p) => p.name)).toEqual(["遠的公園", "近的咖啡", "中間的店"]);
  });

  it("keeps the earlier place when two are the same distance", () => {
    const places = [
      place({ name: "先到的", distance_m: 40 }),
      place({ name: "後到的", distance_m: 40 }),
    ];

    expect(placesNearestFirst(places).map((p) => p.name)).toEqual(["先到的", "後到的"]);
  });

  it("returns an empty list when there are no places", () => {
    expect(placesNearestFirst([])).toEqual([]);
  });

  it("keeps every place the result has, past five, nearest first", () => {
    const places = [6, 1, 4, 2, 5, 3].map((n) => place({ name: `地點${n}`, distance_m: n * 10 }));

    expect(placesNearestFirst(places).map((p) => p.name)).toEqual([
      "地點1",
      "地點2",
      "地點3",
      "地點4",
      "地點5",
      "地點6",
    ]);
  });
});

describe("googleMapsPlaceUrl", () => {
  it("pins exact coordinates when no googlePlaceId is given (avoids chain-store duplicates)", () => {
    expect(googleMapsPlaceUrl({ name: "7-ELEVEN", county: "臺北市", district: "中正區", lat: 25.041, lon: 121.551 })).toBe(
      "https://www.google.com/maps/search/?api=1&query=25.041,121.551",
    );
    expect(googleMapsPlaceUrl({ name: "近的咖啡", lat: 25.041, lon: 121.551 })).toBe(
      "https://www.google.com/maps/search/?api=1&query=25.041,121.551",
    );
  });

  it("pins exact coordinates for unnamed road points and synthetic placeholders", () => {
    for (const name of [undefined, null, "", "   ", "目的地", "我的位置"]) {
      expect(googleMapsPlaceUrl({ name, lat: 25.041, lon: 121.551 })).toBe(
        "https://www.google.com/maps/search/?api=1&query=25.041,121.551",
      );
    }
  });

  it("uses place name + query_place_id only when googlePlaceId is given, never OSM place_id", () => {
    const withOsmId = { name: "紅鍋", lat: 25.04, lon: 121.55, place_id: "node/12345" };
    expect(googleMapsPlaceUrl(withOsmId)).toBe("https://www.google.com/maps/search/?api=1&query=25.04,121.55");
    expect(googleMapsPlaceUrl(withOsmId)).not.toContain("query_place_id");

    expect(
      googleMapsPlaceUrl({ name: "紅鍋", county: "臺北市", district: "信義區", lat: 25.04, lon: 121.55, googlePlaceId: "ChIJ123" }),
    ).toBe(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("紅鍋 臺北市信義區")}&query_place_id=ChIJ123`);

    expect(
      googleMapsPlaceUrl({ name: "台北市信義區公所", county: "臺北市", district: "信義區", lat: 25.03, lon: 121.56, googlePlaceId: "ChIJ456" }),
    ).toBe(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("台北市信義區公所")}&query_place_id=ChIJ456`);
  });
});

describe("googleMapsDirectionsUrl", () => {
  it("builds a driving /maps/dir URL with exact coordinates by default", () => {
    expect(
      googleMapsDirectionsUrl({ name: "7-ELEVEN", county: "臺北市", district: "中正區", lat: 25.041, lon: 121.551 }),
    ).toBe("https://www.google.com/maps/dir/?api=1&destination=25.041,121.551&travelmode=driving");
  });

  it("appends avoid=highways when avoidHighways is true and supports walking travelMode", () => {
    expect(
      googleMapsDirectionsUrl({ name: "紅鍋", lat: 25.04, lon: 121.55 }, { avoidHighways: true }),
    ).toBe("https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving&avoid=highways");

    expect(
      googleMapsDirectionsUrl({ name: "紅鍋", lat: 25.04, lon: 121.55 }, { avoidHighways: false }),
    ).toBe("https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving");

    expect(
      googleMapsDirectionsUrl({ name: "紅鍋", lat: 25.04, lon: 121.55 }, { travelMode: "walking" }),
    ).toBe("https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=walking");
  });

  it("uses exact coordinates for unnamed road points and synthetic placeholders", () => {
    for (const name of [undefined, null, "", "   ", "目的地", "我的位置"]) {
      expect(googleMapsDirectionsUrl({ name, lat: 25.041, lon: 121.551, googlePlaceId: "ChIJ999" })).toBe(
        "https://www.google.com/maps/dir/?api=1&destination=25.041,121.551&travelmode=driving",
      );
    }
  });

  it("uses destination_place_id only for verified googlePlaceId, never OSM place_id", () => {
    const withOsmId = { name: "紅鍋", lat: 25.04, lon: 121.55, place_id: "node/12345" };
    expect(googleMapsDirectionsUrl(withOsmId)).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving",
    );
    expect(googleMapsDirectionsUrl(withOsmId)).not.toContain("destination_place_id");

    expect(
      googleMapsDirectionsUrl({
        name: "紅鍋",
        county: "臺北市",
        district: "信義區",
        lat: 25.04,
        lon: 121.55,
        googlePlaceId: "ChIJ123",
      }),
    ).toBe(
      `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent("紅鍋 臺北市信義區")}&destination_place_id=ChIJ123&travelmode=driving`,
    );

    expect(
      googleMapsDirectionsUrl(
        {
          name: "台北市信義區公所",
          county: "臺北市",
          district: "信義區",
          lat: 25.03,
          lon: 121.56,
          googlePlaceId: "ChIJ456",
        },
        { avoidHighways: true },
      ),
    ).toBe(
      `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent("台北市信義區公所")}&destination_place_id=ChIJ456&travelmode=driving&avoid=highways`,
    );
  });
});
