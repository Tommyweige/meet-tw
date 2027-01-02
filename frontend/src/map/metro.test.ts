import { describe, expect, it } from "vitest";
import type { MetroRoute } from "../types/api";
import {
  metroBeforeId,
  metroGeoJSON,
  metroLayerSpec,
  metroStationGeoJSON,
  metroStationLayerSpec,
  METRO_LAYER_ID,
  METRO_LINE_OPACITY_ACTIVE,
  METRO_LINE_OPACITY_IDLE,
  METRO_STATION_LAYER_ID,
  METRO_STATION_OPACITY_ACTIVE,
  METRO_STATION_OPACITY_IDLE,
} from "./metro";

const wenhu: MetroRoute = {
  id: "TRTC-BR",
  system: "臺北捷運",
  line_id: "BR",
  name: "文湖線",
  color: "#b57a25",
  paths: [
    [
      [121.56, 25.03],
      [121.57, 25.04],
    ],
  ],
};

describe("metroGeoJSON", () => {
  it("keeps the operator color on each line", () => {
    const collection = metroGeoJSON([wenhu]);
    expect(collection.features).toHaveLength(1);
    expect(collection.features[0]?.properties?.color).toBe("#b57a25");
    expect(collection.features[0]?.properties?.name).toBe("文湖線");
    expect(collection.features[0]?.geometry.coordinates).toEqual(wenhu.paths);
  });

  it("drops a route that has no drawable path", () => {
    const empty: MetroRoute = { ...wenhu, id: "TRTC-R", paths: [[[121.5, 25.0]]] };
    expect(metroGeoJSON([empty]).features).toEqual([]);
  });
});

describe("metroBeforeId", () => {
  it("sits above railway lines and under the first label after them", () => {
    const layers = [
      { id: "water_name", type: "symbol" },
      { id: "highway_minor", type: "line" },
      { id: "road_oneway", type: "symbol" },
      { id: "railway", type: "line" },
      { id: "railway_dashline", type: "line" },
      { id: "highway_name_other", type: "symbol" },
      { id: "place_city", type: "symbol" },
    ];
    expect(metroBeforeId(layers)).toBe("highway_name_other");
  });

  it("has no slot when the style has no railway layer", () => {
    expect(metroBeforeId([{ id: "place_city", type: "symbol" }])).toBeUndefined();
  });
});

describe("metroLayerSpec", () => {
  it("reads each feature's color, uses dashed subdued styling, and reduces opacity when routes are active", () => {
    const spec = metroLayerSpec("none");
    expect(spec.id).toBe(METRO_LAYER_ID);
    expect(spec.paint["line-color"]).toEqual(["to-color", ["get", "color"]]);
    expect(spec.layout.visibility).toBe("none");
    expect(spec.layout["line-cap"]).toBe("butt");
    expect(spec.layout["line-join"]).toBe("round");
    expect(spec.paint["line-dasharray"]).toEqual([2.5, 1.5]);
    expect(spec.paint["line-width"]).toEqual(["interpolate", ["linear"], ["zoom"], 7, 1, 11, 1.6, 14, 2.4, 16, 3.0]);
    expect(spec.paint["line-opacity"]).toBe(0.5);
    expect(METRO_LINE_OPACITY_IDLE).toBe(0.5);
    expect(METRO_LINE_OPACITY_ACTIVE).toBe(0.3);
    expect(metroLayerSpec("visible").layout.visibility).toBe("visible");
    expect(metroLayerSpec("visible", true).paint["line-opacity"]).toBe(0.3);
  });
});

describe("metro station names", () => {
  it("places one point per station and drops a blank name or a duplicate on the same spot", () => {
    const collection = metroStationGeoJSON([
      {
        ...wenhu,
        stations: [
          { name: "動物園", lon: 121.56, lat: 25.03 },
          { name: "  ", lon: 121.561, lat: 25.031 },
          { name: "動物園", lon: 121.5604, lat: 25.0302 },
          { name: "市政府", lon: 121.56, lat: 25.04 },
          { name: "市政府", lon: 120.64, lat: 24.16 },
        ],
      },
    ]);
    expect(collection.features.map((feature) => feature.properties?.name)).toEqual(["動物園", "市政府", "市政府"]);
    expect(collection.features[0]?.geometry.coordinates).toEqual([121.56, 25.03]);
  });

  it("labels each station with its name, visibility, and active-route text opacity", () => {
    const hidden = metroStationLayerSpec("none");
    expect(hidden.id).toBe(METRO_STATION_LAYER_ID);
    expect(hidden.type).toBe("symbol");
    expect(hidden.layout.visibility).toBe("none");
    expect(hidden.layout["text-field"]).toEqual(["get", "name"]);
    expect(hidden.paint["text-opacity"]).toBe(0.95);
    expect(METRO_STATION_OPACITY_IDLE).toBe(0.95);
    expect(METRO_STATION_OPACITY_ACTIVE).toBe(0.78);
    expect(metroStationLayerSpec("visible").layout.visibility).toBe("visible");
    expect(metroStationLayerSpec("visible", "dark", true).paint["text-opacity"]).toBe(0.78);
  });
});
