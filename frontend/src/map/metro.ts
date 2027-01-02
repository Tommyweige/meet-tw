import type { Feature, FeatureCollection, MultiLineString, Point } from "geojson";
import { mapThemeTokens, type ColorScheme } from "../theme";
import type { MetroRoute, MetroStation } from "../types/api";

/** MapLibre layer id. baseLayers groups this id under the 捷運 toggle. */
export const METRO_LAYER_ID = "metro-routes";
export const METRO_SOURCE_ID = "metro-routes";
/** Station-name labels. Shown only when 捷運 and its 站名 child are both on. */
export const METRO_STATION_LAYER_ID = "metro-stations";
export const METRO_STATION_SOURCE_ID = "metro-stations";

/** Canonical metro opacity levels: dimmed while routes are active so active routes stay dominant. */
export const METRO_LINE_OPACITY_IDLE = 0.5;
export const METRO_LINE_OPACITY_ACTIVE = 0.3;
export const METRO_STATION_OPACITY_IDLE = 0.95;
export const METRO_STATION_OPACITY_ACTIVE = 0.78;

/** About 200 m. The same name this close is one station, not two labels. */
const SAME_STATION_DEGREES = 0.002;

export function metroGeoJSON(routes: MetroRoute[]): FeatureCollection<MultiLineString> {
  return {
    type: "FeatureCollection",
    features: routes
      .filter((route) => route.paths.some((path) => path.length >= 2))
      .map((route) => ({
        type: "Feature",
        properties: {
          id: route.id,
          system: route.system,
          line_id: route.line_id,
          name: route.name,
          color: route.color,
        },
        geometry: { type: "MultiLineString", coordinates: route.paths },
      })),
  };
}

/**
 * Slot the colored lines above the gray railway and the roads, and under the road-name
 * and place labels. The first symbol in the OpenFreeMap style is a water label, which
 * sits under the roads, so the slot is the first symbol after a railway layer.
 */
export function metroBeforeId(layers: { id: string; type: string }[]): string | undefined {
  let seenRail = false;
  for (const layer of layers) {
    if (layer.id.startsWith("railway")) seenRail = true;
    if (seenRail && layer.type === "symbol") return layer.id;
  }
  return undefined;
}

function usableStation(station: MetroStation): station is MetroStation {
  return station.name.trim() !== "" && Number.isFinite(station.lon) && Number.isFinite(station.lat);
}

/** One point per station name. A repeated name on the same spot is drawn once. */
export function metroStationGeoJSON(routes: MetroRoute[]): FeatureCollection<Point, { name: string }> {
  const buckets = new Map<string, MetroStation[]>();
  const features: Feature<Point, { name: string }>[] = [];
  for (const route of routes) {
    for (const station of route.stations ?? []) {
      if (!usableStation(station)) continue;
      const name = station.name.trim();
      const bx = Math.floor(station.lon / SAME_STATION_DEGREES);
      const by = Math.floor(station.lat / SAME_STATION_DEGREES);
      let duplicate = false;
      for (let dx = -1; dx <= 1 && !duplicate; dx++) {
        for (let dy = -1; dy <= 1 && !duplicate; dy++) {
          const cell = buckets.get(`${name}\0${bx + dx},${by + dy}`);
          if (!cell) continue;
          for (const other of cell) {
            if (Math.hypot(other.lon - station.lon, other.lat - station.lat) < SAME_STATION_DEGREES) {
              duplicate = true;
              break;
            }
          }
        }
      }
      if (duplicate) continue;
      const point = { name, lon: station.lon, lat: station.lat };
      const key = `${name}\0${bx},${by}`;
      const cell = buckets.get(key);
      if (cell) cell.push(point);
      else buckets.set(key, [point]);
      features.push({
        type: "Feature",
        properties: { name },
        geometry: { type: "Point", coordinates: [station.lon, station.lat] },
      });
    }
  }
  return { type: "FeatureCollection", features };
}

export function metroStationLayerSpec(
  visibility: "visible" | "none",
  scheme: ColorScheme = "dark",
  hasActiveRoutes = false,
) {
  const tokens = mapThemeTokens(scheme);
  return {
    id: METRO_STATION_LAYER_ID,
    type: "symbol" as const,
    source: METRO_STATION_SOURCE_ID,
    layout: {
      visibility,
      "text-field": ["get", "name"] as ["get", string],
      "text-font": ["Noto Sans Regular"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 10, 11, 14, 13, 17, 15] as [
        "interpolate",
        ["linear"],
        ["zoom"],
        ...number[],
      ],
      "text-anchor": "top" as const,
      "text-offset": [0, 0.35] as [number, number],
      "text-padding": 2,
      "text-max-width": 8,
    },
    paint: {
      "text-color": tokens.metroStationText,
      "text-halo-color": tokens.metroStationHalo,
      "text-halo-width": 1.25,
      "text-halo-blur": 0.2,
      "text-opacity": hasActiveRoutes ? METRO_STATION_OPACITY_ACTIVE : METRO_STATION_OPACITY_IDLE,
    },
  };
}

export function metroLayerSpec(visibility: "visible" | "none", hasActiveRoutes = false) {
  return {
    id: METRO_LAYER_ID,
    type: "line" as const,
    source: METRO_SOURCE_ID,
    layout: {
      visibility,
      "line-cap": "butt" as const,
      "line-join": "round" as const,
    },
    paint: {
      "line-color": ["to-color", ["get", "color"]] as ["to-color", ["get", string]],
      "line-dasharray": [2.5, 1.5],
      "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1, 11, 1.6, 14, 2.4, 16, 3.0] as [
        "interpolate",
        ["linear"],
        ["zoom"],
        ...number[],
      ],
      "line-opacity": hasActiveRoutes ? METRO_LINE_OPACITY_ACTIVE : METRO_LINE_OPACITY_IDLE,
    },
  };
}
