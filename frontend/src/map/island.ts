/**
 * Taiwan main island, the only place a point can be selected.
 * The ring is derived from the OpenStreetMap Taiwan main-island township boundary
 * union (largest polygon only, +~33m coastal pad for seawall/harbor roads,
 * simplified to ~28m, 3,754 vertices). Ocean, Penghu, Kinmen, Matsu and the
 * mainland are outside. Same ring as backend/app/coverage.py.
 * The map itself is not limited to this shape: zoom and pan are free.
 */
import coast from "./taiwanMainIsland.json";

const RING = coast as unknown as ReadonlyArray<readonly [number, number]>;

const lngs = RING.map((point) => point[0]);
const lats = RING.map((point) => point[1]);

/** Extent of the coastline. Used to limit a search viewbox, not the map camera. */
export const TAIWAN_ISLAND = {
  minLng: Math.min(...lngs),
  minLat: Math.min(...lats),
  maxLng: Math.max(...lngs),
  maxLat: Math.max(...lats),
} as const;

export const OFF_ISLAND_MESSAGE = "這裡不在台灣本島。請搜尋本島上的地點，或直接在地圖上點本島。";

/** True when the point is on the Taiwan main-island side of the coastline. */
export function onTaiwanIsland(lng: number, lat: number): boolean {
  if (
    lng < TAIWAN_ISLAND.minLng ||
    lng > TAIWAN_ISLAND.maxLng ||
    lat < TAIWAN_ISLAND.minLat ||
    lat > TAIWAN_ISLAND.maxLat
  ) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = RING.length - 1; i < RING.length; j = i++) {
    const xi = RING[i]?.[0];
    const yi = RING[i]?.[1];
    const xj = RING[j]?.[0];
    const yj = RING[j]?.[1];
    if (xi === undefined || yi === undefined || xj === undefined || yj === undefined) continue;
    const crosses = yi > lat !== yj > lat;
    if (crosses && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
