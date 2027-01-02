import { describe, expect, it } from "vitest";
import { selectedPointLabel } from "./pointLabel";

describe("selectedPointLabel", () => {
  it("reads 縣市 區, then the road name, and leaves the coordinates out of the text", () => {
    const label = selectedPointLabel({
      lon: 121.54606,
      lat: 25.03103,
      county: "臺北市",
      district: "大安區",
      road: "大安路",
    });

    expect(label.text).toBe("臺北市 大安區 大安路");
  });

  it("opens Google Maps at the latitude and longitude when unnamed", () => {
    const label = selectedPointLabel({ lon: 121.55, lat: 25.04, county: "臺北市", district: "信義區", road: "信義路" });

    expect(label.href).toBe("https://www.google.com/maps/search/?api=1&query=25.04,121.55");
    expect(label.lon).toBe(121.55);
    expect(label.lat).toBe(25.04);
  });

  it("pins exact coordinates even when named (no googlePlaceId)", () => {
    const label = selectedPointLabel({
      lon: 121.563,
      lat: 25.033,
      county: "臺北市",
      district: "信義區",
      name: "臺北101/世貿站",
    });

    expect(label.text).toBe("臺北101/世貿站 臺北市 信義區");
    expect(label.href).toBe("https://www.google.com/maps/search/?api=1&query=25.033,121.563");
  });

  it("leaves the road off when the graph has no name", () => {
    expect(selectedPointLabel({ lon: 121.55, lat: 25.04, county: "臺北市", district: "信義區" }).text).toBe(
      "臺北市 信義區",
    );
    expect(selectedPointLabel({ lon: 121.55, lat: 25.04, county: "臺北市", district: "信義區", road: "  " }).text).toBe(
      "臺北市 信義區",
    );
  });

  it("keeps the county when the district is missing", () => {
    expect(selectedPointLabel({ lon: 121.5, lat: 25, county: "臺北市", district: null, road: "中山路" }).text).toBe(
      "臺北市 中山路",
    );
  });

  it("says when the county is unknown", () => {
    expect(selectedPointLabel({ lon: 121.5, lat: 25, county: null, district: null }).text).toBe("無法判斷縣市");
  });

  it("keeps href on /maps/search and exposes directionsHref on /maps/dir with optional avoidHighways and googlePlaceId", () => {
    const plain = selectedPointLabel({ lon: 121.55, lat: 25.04, county: "臺北市", district: "信義區", road: "信義路" });
    expect(plain.href).toBe("https://www.google.com/maps/search/?api=1&query=25.04,121.55");
    expect(plain.directionsHref).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving",
    );

    const scooterWithPlaceId = selectedPointLabel(
      {
        lon: 121.55,
        lat: 25.04,
        county: "臺北市",
        district: "信義區",
        name: "紅鍋",
        googlePlaceId: "ChIJ123",
      },
      { avoidHighways: true },
    );
    expect(scooterWithPlaceId.href).toBe(
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("紅鍋 臺北市信義區")}&query_place_id=ChIJ123`,
    );
    expect(scooterWithPlaceId.directionsHref).toBe(
      `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent("紅鍋 臺北市信義區")}&destination_place_id=ChIJ123&travelmode=driving&avoid=highways`,
    );
  });
});
