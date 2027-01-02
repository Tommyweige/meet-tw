/**
 * Dev-only fake backend (VITE_MOCK_API=1): a 6x6 street grid around Taipei 101.
 * Runs a real Dijkstra on the grid so the playback data is consistent.
 * - A friend more than 30 km away gets snap_failed.
 * - A friend whose name contains 「孤島」 makes the solve unreachable.
 * - With `destination` (fixed mode), the meeting point is the grid node nearest to it.
 * - route(): an endpoint more than 30 km from the nearest grid node gets snap_failed.
 * - geocode(): a few fixed places; a query containing 「故障」 throws the service-unavailable error.
 *   Simplified input matches the Traditional name (台北 / 臺北, 地铁 / 捷運).
 * - suggest(): places near Taipei 101. An empty query returns the nearest 景點
 *   (those inside the viewbox when any are there). A typed query matches the
 *   Traditional name, so simplified input hits the same places, ranked by prefix,
 *   then 景點, then distance, at most 8.
 * - snapCheck(): nearest grid node; farther than 2 km is off the network.
 * - metroRoutes(): one short 文湖線 segment in that line's published color (#b57a25), labelled 動物園.
 */
import type { Api } from "../api/client";
import { toPlayback, toRoads } from "../api/convert";
import { ApiError } from "../api/errors";
import { matchKey } from "./chinese";
import type {
  FriendPlaybackJson,
  GeocodeResult,
  GraphStatus,
  MetroRoute,
  PlaceSuggestion,
  PlaybackJson,
  RoadsJson,
  RouteOk,
  RouteRequest,
  RouteResponse,
  SnapCheckPoint,
  SnapCheckResult,
  SolveOk,
  SolveRequest,
  SolveResponse,
  ViewBox,
} from "../types/api";

const SIZE = 6;
const ORIGIN_LON = 121.5605;
const ORIGIN_LAT = 25.0305;
const STEP = 0.0015;

function haversine(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const r = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

interface Edge {
  from: number;
  to: number;
  coords: [number, number][];
  length: number;
}

function buildGrid() {
  const lon: number[] = [];
  const lat: number[] = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      lon.push(ORIGIN_LON + c * STEP);
      lat.push(ORIGIN_LAT + r * STEP);
    }
  }
  const edges: Edge[] = [];
  const link = (a: number, b: number, bend: boolean) => {
    const pa: [number, number] = [lon[a]!, lat[a]!];
    const pb: [number, number] = [lon[b]!, lat[b]!];
    const mid: [number, number] = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2 + STEP * 0.12];
    const fwd = bend ? [pa, mid, pb] : [pa, pb];
    let length = 0;
    for (let i = 1; i < fwd.length; i++) {
      length += haversine(fwd[i - 1]![0], fwd[i - 1]![1], fwd[i]![0], fwd[i]![1]);
    }
    edges.push({ from: a, to: b, coords: fwd, length });
    edges.push({ from: b, to: a, coords: [...fwd].reverse(), length });
  };
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const i = r * SIZE + c;
      if (c + 1 < SIZE) link(i, i + 1, r % 2 === 1);
      if (r + 1 < SIZE) link(i, i + SIZE, false);
    }
  }
  return { lon, lat, edges };
}

const grid = buildGrid();

function roadsJson(): RoadsJson {
  const offsets = [0];
  const coords: number[] = [];
  for (const e of grid.edges) {
    for (const [x, y] of e.coords) coords.push(x, y);
    offsets.push(coords.length / 2);
  }
  return {
    nodes: { lon: grid.lon, lat: grid.lat },
    edges: {
      from_index: grid.edges.map((e) => e.from),
      to_index: grid.edges.map((e) => e.to),
      coord_offsets: offsets,
      coords,
    },
  };
}

interface Search {
  dist: number[];
  pred: number[];
  playback: Omit<FriendPlaybackJson, "friendId" | "color">;
  exploredEdges: number;
}

/** With `target`, stops right after the target is settled (single-pair search). */
function dijkstra(source: number, target?: number): Search {
  const n = grid.lon.length;
  const out: number[][] = Array.from({ length: n }, () => []);
  grid.edges.forEach((e, i) => out[e.from]!.push(i));
  const dist = new Array<number>(n).fill(Infinity);
  const pred = new Array<number>(n).fill(-1);
  const done = new Array<boolean>(n).fill(false);
  const pb: Search["playback"] = {
    stepCount: 0,
    settleNode: [],
    settleStep: [],
    settleDist: [],
    settlePredEdge: [],
    discoverNode: [source],
    discoverStep: [0],
  };
  dist[source] = 0;
  let explored = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && dist[i]! < Infinity && (u < 0 || dist[i]! < dist[u]!)) u = i;
    if (u < 0) break;
    done[u] = true;
    pb.stepCount++;
    pb.settleNode.push(u);
    pb.settleStep.push(pb.stepCount);
    pb.settleDist.push(dist[u]!);
    pb.settlePredEdge.push(pred[u]!);
    if (u === target) break;
    for (const ei of out[u]!) {
      explored++;
      const e = grid.edges[ei]!;
      const cand = dist[u]! + e.length;
      if (cand < dist[e.to]!) {
        if (dist[e.to] === Infinity) {
          pb.discoverNode.push(e.to);
          pb.discoverStep.push(pb.stepCount);
        }
        dist[e.to] = cand;
        pred[e.to] = ei;
      }
    }
  }
  return { dist, pred, playback: pb, exploredEdges: explored };
}

function pathTo(s: Search, target: number): [number, number][] {
  const edges: number[] = [];
  for (let v = target; s.pred[v]! >= 0; v = grid.edges[s.pred[v]!]!.from) edges.push(s.pred[v]!);
  edges.reverse();
  if (edges.length === 0) return [[grid.lon[target]!, grid.lat[target]!]];
  const pts: [number, number][] = [];
  for (const ei of edges) {
    const c = grid.edges[ei]!.coords;
    pts.push(...(pts.length ? c.slice(1) : c));
  }
  return pts;
}

function nearestNode(lng: number, lat: number): { node: number; dist: number } {
  let node = 0;
  let dist = Infinity;
  for (let i = 0; i < grid.lon.length; i++) {
    const d = haversine(lng, lat, grid.lon[i]!, grid.lat[i]!);
    if (d < dist) {
      dist = d;
      node = i;
    }
  }
  return { node, dist };
}

const REGION_BBOX: [number, number, number, number] = [
  ORIGIN_LON,
  ORIGIN_LAT,
  ORIGIN_LON + (SIZE - 1) * STEP,
  ORIGIN_LAT + (SIZE - 1) * STEP,
];

const runs = new Map<string, PlaybackJson>();
let runCounter = 0;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function solve(req: SolveRequest): Promise<SolveResponse> {
  await delay(400);
  const centreLon = ORIGIN_LON + ((SIZE - 1) * STEP) / 2;
  const centreLat = ORIGIN_LAT + ((SIZE - 1) * STEP) / 2;
  const far = req.friends.filter((f) => haversine(f.lng, f.lat, centreLon, centreLat) > 30000);
  if (far.length) {
    return {
      status: "snap_failed",
      friends: far.map((f) => ({
        friend_id: f.friend_id,
        name: f.name,
        reason: "too_far",
        snap_distance_m: haversine(f.lng, f.lat, centreLon, centreLat),
      })),
      message: `${far.map((f) => f.name).join("、")} 附近找不到可開車的道路（模擬資料只有台北 101 附近）`,
    };
  }
  const dest = req.destination ? nearestNode(req.destination.lng, req.destination.lat) : null;
  if (dest && dest.dist > 30000) {
    return {
      status: "snap_failed",
      friends: [{ friend_id: "destination", name: "目的地", reason: "too_far", snap_distance_m: dest.dist }],
      message: "目的地 附近找不到可開車的道路（模擬資料只有台北 101 附近）",
    };
  }
  const island = req.friends.filter((f) => f.name.includes("孤島"));
  if (island.length) {
    return {
      status: "unreachable",
      friend_ids: island.map((f) => f.friend_id),
      message: `${island.map((f) => f.name).join("、")}所在位置無法到達其他人`,
    };
  }

  const snapped = req.friends.map((f) => {
    const { node: best, dist: bestD } = nearestNode(f.lng, f.lat);
    const t0 = performance.now();
    const search = dijkstra(best, dest?.node);
    return { f, node: best, snapDist: bestD, search, ms: performance.now() - t0 };
  });

  let meeting = dest?.node ?? 0;
  let bestKey: [number, number] = [Infinity, Infinity];
  for (let v = 0; v < grid.lon.length && !dest; v++) {
    const ds = snapped.map((s) => s.search.dist[v]!);
    const sum = ds.reduce((a, b) => a + b, 0);
    const max = Math.max(...ds);
    const key: [number, number] = req.objective === "min_sum" ? [sum, max] : [max, sum];
    if (key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      bestKey = key;
      meeting = v;
    }
  }

  runCounter++;
  const runId = `mock-${runCounter}`;
  runs.set(runId, {
    friends: snapped.map((s) => ({ friendId: s.f.friend_id, color: s.f.color, ...s.search.playback })),
  });

  const mLon = grid.lon[meeting]!;
  const mLat = grid.lat[meeting]!;
  const distances = snapped.map((s) => s.search.dist[meeting]!);
  const placesRaw = [
    { name: "台北101", category: "景點", dlon: 0.0004, dlat: 0.0003 },
    { name: "示範咖啡", category: "咖啡店", dlon: -0.0006, dlat: 0.0002 },
    { name: "示範便利商店", category: "便利商店", dlon: 0.0002, dlat: -0.0007 },
    { name: "信義廣場公園", category: "公園", dlon: -0.0011, dlat: -0.001 },
  ];
  const result: SolveOk = {
    status: "ok",
    run_id: runId,
    objective: dest ? "fixed" : req.objective,
    region_bbox: REGION_BBOX,
    meeting: {
      node_id: 1000 + meeting,
      lon: mLon,
      lat: mLat,
      county: "臺北市",
      district: "信義區",
      road: "信義路",
    },
    total_distance_m: distances.reduce((a, b) => a + b, 0),
    max_distance_m: Math.max(...distances),
    tie_note: dest ? "" : "這是依上述規則選出的路口，可能有其他同樣好的路口。",
    friends: snapped.map((s, i) => ({
      friend_id: s.f.friend_id,
      name: s.f.name,
      color: s.f.color,
      snapped_lon: grid.lon[s.node]!,
      snapped_lat: grid.lat[s.node]!,
      snap_distance_m: s.snapDist,
      distance_m: distances[i]!,
      path: pathTo(s.search, meeting),
      visited_nodes: s.search.playback.settleNode.length,
      explored_edges: s.search.exploredEdges,
      execution_time_ms: s.ms,
    })),
    nearby_places: placesRaw
      .map((p, i) => ({
        place_id: i,
        name: p.name,
        category: p.category,
        lon: mLon + p.dlon,
        lat: mLat + p.dlat,
        distance_m: haversine(mLon, mLat, mLon + p.dlon, mLat + p.dlat),
      }))
      .sort((a, b) => a.distance_m - b.distance_m),
    notes: ["這是模擬資料，不是真的道路。", "未考慮轉彎限制。"],
  };
  return result;
}

async function route(req: RouteRequest): Promise<RouteResponse> {
  await delay(300);
  const ends = [
    { id: "source", name: "起點", ...nearestNode(req.source.lng, req.source.lat) },
    { id: "target", name: "終點", ...nearestNode(req.target.lng, req.target.lat) },
  ];
  const far = ends.filter((e) => e.dist > 30000);
  if (far.length) {
    return {
      status: "snap_failed",
      friends: far.map((e) => ({
        friend_id: e.id,
        name: e.name,
        reason: "too_far",
        snap_distance_m: e.dist,
      })),
      message: `${far.map((e) => e.name).join("、")} 附近找不到可開車的道路（模擬資料只有台北 101 附近）`,
    };
  }
  const [src, dst] = ends as [(typeof ends)[0], (typeof ends)[0]];

  const t0 = performance.now();
  const search = dijkstra(src.node, dst.node);
  const ms = performance.now() - t0;

  runCounter++;
  const runId = `mock-${runCounter}`;
  runs.set(runId, { friends: [{ friendId: "source", color: "#00E5FF", ...search.playback }] });

  const endpoint = (e: (typeof ends)[0]) => ({
    snapped_lon: grid.lon[e.node]!,
    snapped_lat: grid.lat[e.node]!,
    snap_distance_m: e.dist,
  });
  const result: RouteOk = {
    status: "ok",
    run_id: runId,
    kind: "route",
    region_bbox: REGION_BBOX,
    source: endpoint(src),
    target: endpoint(dst),
    distance_m: search.dist[dst.node]!,
    path: pathTo(search, dst.node),
    visited_nodes: search.playback.settleNode.length,
    explored_edges: search.exploredEdges,
    execution_time_ms: ms,
    notes: ["未考慮轉彎限制", "結果只限分析區域內"],
  };
  return result;
}

const PLACES: GeocodeResult[] = [
  { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
  { name: "台北101", address: "臺北市信義區", lat: 25.034, lng: 121.5645 },
  { name: "捷運市政府站", address: "臺北市信義區", lat: 25.0408, lng: 121.5659 },
  { name: "高雄駁二", address: "高雄市鹽埕區", lat: 22.6195, lng: 120.2816 },
];

/** About 12 places around Taipei 101, all in 信義區. */
const DEMO_PLACES: PlaceSuggestion[] = [
  { name: "台北101觀景台", category: "景點", lng: 121.5645, lat: 25.0336, county: "臺北市", district: "信義區" },
  { name: "捷運市政府站", category: "景點", lng: 121.5659, lat: 25.0408, county: "臺北市", district: "信義區" },
  { name: "四四南村", category: "景點", lng: 121.5622, lat: 25.0322, county: "臺北市", district: "信義區" },
  { name: "象山", category: "景點", lng: 121.5675, lat: 25.0375, county: "臺北市", district: "信義區" },
  { name: "信義商圈", category: "景點", lng: 121.5658, lat: 25.0358, county: "臺北市", district: "信義區" },
  { name: "市政府廣場", category: "景點", lng: 121.564, lat: 25.0378, county: "臺北市", district: "信義區" },
  { name: "示範咖啡", category: "咖啡店", lng: 121.5638, lat: 25.0342, county: "臺北市", district: "信義區" },
  { name: "7-Eleven 信義店", category: "便利商店", lng: 121.5652, lat: 25.033, county: "臺北市", district: "信義區" },
  { name: "示範便利商店", category: "便利商店", lng: 121.5612, lat: 25.0312, county: "臺北市", district: "信義區" },
  { name: "信義麵店", category: "餐廳", lng: 121.5664, lat: 25.0348, county: "臺北市", district: "信義區" },
  { name: "松仁路書店", category: "書店", lng: 121.563, lat: 25.0362, county: "臺北市", district: "信義區" },
  { name: "微風南山", category: "百貨", lng: 121.5668, lat: 25.0334, county: "臺北市", district: "信義區" },
  { name: "通化夜市", category: "夜市", lng: 121.5616, lat: 25.035, county: "臺北市", district: "信義區" },
];

function collapseQuery(q: string): string {
  return q.trim().replace(/\s+/g, " ");
}

/** Squared equirectangular distance, matching the backend ranking. */
function suggestDistance(lng: number, lat: number, centerLng: number, centerLat: number): number {
  const rad = Math.PI / 180;
  const lat0 = centerLat * rad;
  const dx = (lng - centerLng) * rad * Math.cos(lat0);
  const dy = (lat - centerLat) * rad;
  return dx * dx + dy * dy;
}

function insideViewbox(place: PlaceSuggestion, box: ViewBox): boolean {
  const [minLng, minLat, maxLng, maxLat] = box;
  return place.lng >= minLng && place.lng <= maxLng && place.lat >= minLat && place.lat <= maxLat;
}

/** Empty `q` returns 景點 nearest the centre. Otherwise prefix, then 景點, then distance. At most 8. */
async function suggest(q: string, center: [number, number], viewbox?: ViewBox | null): Promise<PlaceSuggestion[]> {
  await delay(120);
  const [centerLng, centerLat] = center;
  const collapsed = collapseQuery(q);
  const byDistance = (a: PlaceSuggestion, b: PlaceSuggestion) =>
    suggestDistance(a.lng, a.lat, centerLng, centerLat) - suggestDistance(b.lng, b.lat, centerLng, centerLat);
  if (collapsed === "") {
    const attractions = DEMO_PLACES.filter((place) => place.category === "景點");
    const inside = viewbox ? attractions.filter((place) => insideViewbox(place, viewbox)) : [];
    const pool = inside.length > 0 ? inside : attractions;
    return [...pool].sort(byDistance).slice(0, 8);
  }
  const query = matchKey(collapsed);
  const keyed = DEMO_PLACES.map((place) => ({ place, key: matchKey(place.name) }));
  return keyed
    .filter((row) => row.key.includes(query))
    .sort((a, b) => {
      const prefix = Number(b.key.startsWith(query)) - Number(a.key.startsWith(query));
      if (prefix !== 0) return prefix;
      const attraction = Number(b.place.category === "景點") - Number(a.place.category === "景點");
      if (attraction !== 0) return attraction;
      return byDistance(a.place, b.place);
    })
    .slice(0, 8)
    .map((row) => row.place);
}

/** Substring match on the Taiwan Traditional name or address. 「故障」 fails like an unavailable service. */
async function geocode(q: string, _viewbox?: ViewBox | null): Promise<GeocodeResult[]> {
  void _viewbox;
  await delay(250);
  if (q.includes("故障")) throw new ApiError("搜尋服務暫時無法使用，請直接在地圖上點選。");
  const query = matchKey(q);
  return PLACES.filter((place) => {
    const name = matchKey(place.name);
    const address = matchKey(place.address);
    return name.includes(query) || address.includes(query) || query.includes(name);
  });
}

/** Equirectangular metres. `lat` is the query latitude in degrees. */
function metresBetween(lng: number, lat: number, nodeLng: number, nodeLat: number): number {
  const dx = (nodeLng - lng) * Math.cos((lat * Math.PI) / 180) * 111320;
  const dy = (nodeLat - lat) * 110540;
  return Math.hypot(dx, dy);
}

async function snapCheck(points: SnapCheckPoint[]): Promise<SnapCheckResult[]> {
  await delay(80);
  return points.map((p) => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < grid.lon.length; i++) {
      const d = metresBetween(p.lng, p.lat, grid.lon[i]!, grid.lat[i]!);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (bestD > 2000) {
      return {
        id: p.id,
        ok: false,
        snap_distance_m: null,
        snapped_lng: null,
        snapped_lat: null,
        island: null,
      };
    }
    return {
      id: p.id,
      ok: bestD <= 2000,
      snap_distance_m: Math.round(bestD * 10) / 10,
      snapped_lng: grid.lon[best]!,
      snapped_lat: grid.lat[best]!,
      island: 0,
    };
  });
}

/** 文湖線 color published by 臺北捷運公司 (LineColor #b57a25), on a short segment of the mock grid. */
async function metroRoutes(): Promise<MetroRoute[]> {
  await delay(30);
  return [
    {
      id: "TRTC-BR",
      system: "臺北捷運",
      line_id: "BR",
      name: "文湖線",
      color: "#b57a25",
      paths: [
        [
          [ORIGIN_LON, ORIGIN_LAT],
          [ORIGIN_LON + STEP * 4, ORIGIN_LAT + STEP * 2],
        ],
      ],
      stations: [{ name: "動物園", lon: ORIGIN_LON, lat: ORIGIN_LAT }],
    },
  ];
}

export const mockApi: Api = {
  solve,
  route,
  geocode,
  suggest,
  snapCheck,
  metroRoutes,
  async roads() {
    await delay(100);
    return toRoads(roadsJson());
  },
  async playback(runId) {
    await delay(100);
    const pb = runs.get(runId);
    if (!pb) throw new Error(`unknown run ${runId}`);
    return toPlayback(pb);
  },
  async graphStatus(): Promise<GraphStatus> {
    return {
      loaded: true,
      data_source: "mock",
      data_version: "mock",
      node_count: SIZE * SIZE,
      edge_count: grid.edges.length,
    };
  },
};
