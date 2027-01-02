import type { MetroRoute } from "../types/api";

/** Maximum straight-line distance (meters) from a shop to display a nearest-MRT walking badge. */
export const MAX_WALK_MRT_M = 1500;

/** Average flat walking speed used for estimates (meters per minute). */
const WALK_SPEED_M_PER_MIN = 80;

const EARTH_RADIUS_M = 6_371_000;

export interface NearestMrt {
  stationName: string;
  lineId: string;
  color: string;
  distanceM: number;
  walkingMinutes: number;
  label: string;
}

export type MrtCity = "臺北" | "新北" | "臺中" | "高雄";

export interface PopularMrtStation {
  /** Place name used when added as a friend or destination point. */
  name: string;
  /** Short chip label shown in the quick-pick bar. */
  label: string;
  city: MrtCity;
  /** Official line id matching `MetroRoute.id`. */
  lineId: string;
  /** Official operator line color matching `backend/app/metro.py`. */
  color: string;
  lon: number;
  lat: number;
}

/**
 * Curated popular MRT hubs across Taipei, New Taipei, Taichung, and Kaohsiung.
 * Coordinates are copied verbatim from `backend/app/metro_routes.json` and colors
 * from `OFFICIAL_LINES` in `backend/app/metro.py`.
 */
export const POPULAR_MRT_STATIONS: readonly PopularMrtStation[] = [
  { name: "臺北車站", label: "臺北車站", city: "臺北", lineId: "TRTC-BL", color: "#0a59ae", lon: 121.51747, lat: 25.04624 },
  { name: "忠孝復興站", label: "忠孝復興", city: "臺北", lineId: "TRTC-BR", color: "#b57a25", lon: 121.54377, lat: 25.04154 },
  { name: "西門站", label: "西門", city: "臺北", lineId: "TRTC-BL", color: "#0a59ae", lon: 121.50861, lat: 25.04271 },
  { name: "中山站", label: "中山", city: "臺北", lineId: "TRTC-R", color: "#d90023", lon: 121.52039, lat: 25.05263 },
  { name: "板橋站", label: "板橋", city: "新北", lineId: "TRTC-Y", color: "#FFDB00", lon: 121.46459, lat: 25.01519 },
  { name: "淡水站", label: "淡水", city: "新北", lineId: "TRTC-R", color: "#d90023", lon: 121.44557, lat: 25.16778 },
  { name: "景安站", label: "景安", city: "新北", lineId: "TRTC-O", color: "#f5a818", lon: 121.50505, lat: 24.99379 },
  { name: "高鐵臺中站", label: "高鐵臺中", city: "臺中", lineId: "TMRT-G", color: "#84BD00", lon: 120.614, lat: 24.11007 },
  { name: "臺中市政府站", label: "臺中市政府", city: "臺中", lineId: "TMRT-G", color: "#84BD00", lon: 120.64923, lat: 24.1621 },
  { name: "文心森林公園站", label: "文心森林公園", city: "臺中", lineId: "TMRT-G", color: "#84BD00", lon: 120.64672, lat: 24.14543 },
  { name: "左營站", label: "左營", city: "高雄", lineId: "KRTC-R", color: "#e30964", lon: 120.30902, lat: 22.68817 },
  { name: "巨蛋站", label: "巨蛋", city: "高雄", lineId: "KRTC-R", color: "#e30964", lon: 120.30326, lat: 22.66562 },
  { name: "美麗島站", label: "美麗島", city: "高雄", lineId: "KRTC-O", color: "#ff9500", lon: 120.30186, lat: 22.63139 },
];

/** Great-circle distance in meters between two `[lon, lat]` WGS84 coordinates. */
export function haversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Walking minutes rounded to the nearest whole minute, always at least 1. */
export function walkingMinutes(distanceM: number): number {
  return Math.max(1, Math.round(distanceM / WALK_SPEED_M_PER_MIN));
}

function formatWalkDistance(distanceM: number): string {
  const rounded10 = Math.round(distanceM / 10) * 10;
  if (rounded10 >= 1000) return `${(rounded10 / 1000).toFixed(1)}km`;
  return `${rounded10}m`;
}

/**
 * Find the closest metro station within `maxDistanceM` (default `1500m`) using existing
 * `MetroRoute[]` station payloads. Returns `null` when none are in walking range.
 */
export function findNearestMrt(
  lon: number,
  lat: number,
  routes: readonly MetroRoute[],
  maxDistanceM: number = MAX_WALK_MRT_M,
): NearestMrt | null {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || routes.length === 0) return null;

  let best: { stationName: string; lineId: string; color: string; distanceM: number } | null = null;

  for (const route of routes) {
    const stations = route.stations;
    if (!stations || stations.length === 0) continue;
    for (const station of stations) {
      const name = station.name.trim();
      if (name === "" || !Number.isFinite(station.lon) || !Number.isFinite(station.lat)) continue;
      const dist = haversineMeters(lon, lat, station.lon, station.lat);
      if (dist > maxDistanceM) continue;
      if (best === null || dist < best.distanceM) {
        best = { stationName: name, lineId: route.id, color: route.color, distanceM: dist };
      }
    }
  }

  if (best === null) return null;

  const minutes = walkingMinutes(best.distanceM);
  const distText = formatWalkDistance(best.distanceM);
  return {
    ...best,
    walkingMinutes: minutes,
    label: `距${best.stationName}約 ${distText}・步行 ${minutes} 分`,
  };
}
