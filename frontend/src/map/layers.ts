import { COORDINATE_SYSTEM, type Layer } from "@deck.gl/core";
import { DataFilterExtension, PathStyleExtension } from "@deck.gl/extensions";
import { PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { mapThemeTokens, schemeRouteColor, type ColorScheme, type RGB, type RGBA } from "../theme";
import type { FriendResult, SolveOk } from "../types/api";
import { frontierFilterRange, treeFilterRange } from "./binary";
import { labelBox, placeLabels, type LabelCandidate, type LabelSpec } from "./labelPlacement";
import { meetingTitle, routeLabels, trimPath, type LonLat, type RouteLabel } from "./routeGeometry";
import { routeCoreOffsets } from "./searchStyle";

import type { PreparedRun } from "./prepare";
import type { SlicedRun } from "./timeSlice";

/** Layer props for data whose positions are offsets from an origin (phone runs). */
function placed(data: { coordinateOrigin?: [number, number, number] }) {
  return data.coordinateOrigin
    ? { coordinateSystem: COORDINATE_SYSTEM.LNGLAT_OFFSETS, coordinateOrigin: data.coordinateOrigin }
    : {};
}

export { prepareRun, recolorPreparedRun, type PreparedFriend, type PreparedRun } from "./prepare";

// Shared extension instances so layers are not re-initialised every frame.
const filter1 = new DataFilterExtension({ filterSize: 1 });
const filter2 = new DataFilterExtension({ filterSize: 2 });
const pathOffset = new PathStyleExtension({ offset: true });

/** Background roads fade out with the route draw, then disappear so the analysis box does not stay. */
export function roadsOpacity(finished: boolean, reveal: number): number {
  if (!finished) return 1;
  return 1 - Math.min(1, Math.max(0, reveal));
}
/** Higher wins when labels overlap. */
/** Markers are never covered: friend pins and the meeting pin outrank every label. */
const MARKER_PRIORITY = 3;
const MEETING_LABEL_PRIORITY = 2;
const ROUTE_LABEL_PRIORITY = 1;
/** Screen size of a friend marker (34px + ring) and of the meeting pin, for label placement. */
const FRIEND_MARKER_BOX_PX = 36;
const MEETING_PIN_RADIUS_PX = 16;

/** Label looks; labelPlacement estimates their screen boxes from the same numbers. */
const ROUTE_LABEL = { size: 13.5, padding: [9, 4] as [number, number], offsetY: 22, baseline: "top" as const };
const MEETING_LABEL = { size: 16, padding: [9, 5] as [number, number], offsetY: -34, baseline: "center" as const };

const FONT = '"Noto Sans TC", "Microsoft JhengHei", "PingFang TC", sans-serif';

/**
 * Additive blending on dark maps, so overlapping glows brighten instead of covering each other.
 * The source is weighted by its alpha (never ONE), so colour alpha and layer opacity still apply.
 */
const ADDITIVE = {
  blend: true,
  blendColorOperation: "add",
  blendColorSrcFactor: "src-alpha",
  blendColorDstFactor: "one",
  blendAlphaOperation: "add",
  blendAlphaSrcFactor: "src-alpha",
  blendAlphaDstFactor: "one",
  depthCompare: "always",
} as const;

/** Standard alpha blending on light maps (additive blending clamps to white on light backgrounds). */
const ALPHA_BLEND = {
  blend: true,
  blendColorOperation: "add",
  blendColorSrcFactor: "src-alpha",
  blendColorDstFactor: "one-minus-src-alpha",
  blendAlphaOperation: "add",
  blendAlphaSrcFactor: "one",
  blendAlphaDstFactor: "one-minus-src-alpha",
  depthCompare: "always",
} as const;

export interface SceneInput {
  run: PreparedRun;
  result: SolveOk;
  stepOf: (friendId: string) => number;
  finished: boolean;
  /** Route draw-on progress once finished, 0..1. */
  reveal: number;
  /** After results, exploration trees fade to settled opacity; 0..1. */
  exploreFade?: number;
  /** Title on the meeting pin; defaults to meetingTitle(result). */
  endLabel?: string;
  /** Lon/lat to screen px. When given, labels that would cover a higher-priority label are left out. */
  project?: (p: LonLat) => [number, number];
  /** Current appearance scheme; defaults to dark. */
  scheme?: ColorScheme;
  /** Keep the solved routes, pin, and labels visible while animating (e.g. manual replay). */
  showResult?: boolean;
  /** Current user's friend id (room mode); always highlighted in spotlight mode (> 10 friends). */
  ownFriendId?: string | null;
  /** Friend hovered/selected in the inspector; highlighted on the map in spotlight mode. */
  highlightedFriendId?: string | null;
  /** Time-sliced chunks + how many chunks are active this frame (used on software WebGL). */
  sliced?: { run: SlicedRun; activeChunks: number };
  /** Phone optimization: fade exploration trees fully out once the result settles, avoiding heavy additive overdraw on pan/zoom. */
  hideSettledTrees?: boolean;
  /** Phone optimization: skip background analysis roads (basemap already draws roads) to avoid an extra shader compile and overdraw. */
  hideRoads?: boolean;
}

/** Above this many friends, non-spotlight routes fade to quiet neutral lines so the map stays readable. */
export const SPOTLIGHT_THRESHOLD = 10;

/**
 * Friend ids to keep vividly highlighted in spotlight mode (> 10 friends):
 * only `ownFriendId` (if in a room) and `highlightedFriendId` (hovered/clicked in the list).
 * Returns `null` when `result.friends.length <= SPOTLIGHT_THRESHOLD` (all friends highlighted).
 */
export function spotlightFriendIds(
  result: SolveOk,
  ownFriendId?: string | null,
  highlightedFriendId?: string | null,
): Set<string> | null {
  if (result.friends.length <= SPOTLIGHT_THRESHOLD) return null;
  const ids = new Set<string>();
  if (ownFriendId && result.friends.some((f) => f.friend_id === ownFriendId)) ids.add(ownFriendId);
  if (highlightedFriendId && result.friends.some((f) => f.friend_id === highlightedFriendId)) {
    ids.add(highlightedFriendId);
  }
  return ids;
}

/** Settled-tree opacity while the search plays. */
export const TREE_OPACITY_PLAYING = 0.45;
/** Exploration trees after results: faint enough to read routes and the basemap. */
export const TREE_OPACITY_SETTLED = 0.15;

/**
 * Tree opacity while playing, or after results once ``exploreFade`` reaches 1 (0..1 over ~400ms).
 * Finished runs keep trees at ``TREE_OPACITY_SETTLED``, unless ``hideSettledTrees`` fades them to 0.
 */
export function treeOpacity(
  finished: boolean,
  exploreFade: number,
  scheme: ColorScheme = "dark",
  hideSettledTrees = false,
): number {
  const playing = scheme === "light" ? 0.55 : TREE_OPACITY_PLAYING;
  const settled = hideSettledTrees ? 0 : scheme === "light" ? 0.18 : TREE_OPACITY_SETTLED;
  if (!finished) return playing;
  const t = Math.min(1, Math.max(0, exploreFade));
  return playing + (settled - playing) * t;
}

/** Called every frame while playing or revealing; pure. */
export function buildLayers({
  run,
  result,
  stepOf,
  finished,
  reveal,
  exploreFade = finished ? 1 : 0,
  endLabel,
  project,
  scheme = "dark",
  showResult = finished,
  ownFriendId = null,
  highlightedFriendId = null,
  sliced,
  hideSettledTrees = false,
  hideRoads = false,
}: SceneInput): Layer[] {
  const searchBlend = scheme === "light" ? ALPHA_BLEND : ADDITIVE;
  const skipRoads = Boolean(sliced || hideRoads);
  const roadsVis = skipRoads ? false : roadsOpacity(finished, reveal) > 0;
  const layers: Layer[] = [
    new PathLayer({
      id: "roads",
      // A result-only run (no animation) has no roads; the id stays so layer order is stable.
      data: !skipRoads && run.roads.length > 0 ? run.roads : [],
      ...placed(run.roads),
      _pathType: "open",
      getWidth: 1,
      widthUnits: "pixels",
      widthMinPixels: 1,
      opacity: skipRoads ? 0 : roadsOpacity(finished, reveal),
      visible: roadsVis,
    }),
  ];

  // All trees under all frontiers, so no friend's search buries another's frontier.
  const treeOffsets = routeCoreOffsets(run.friends.length);
  const currentTreeOpacity = treeOpacity(finished, exploreFade, scheme, hideSettledTrees);
  layers.push(
    ...buildSearchLayers({
      run,
      sliced,
      stepOf,
      treeOffsets,
      searchBlend,
      currentTreeOpacity,
      finished,
      scheme,
    }),
  );

  if (!showResult) return layers;

  const effectiveReveal = finished ? reveal : 1;
  const revealed = effectiveReveal >= 1;
  const spotlight = spotlightFriendIds(result, ownFriendId, highlightedFriendId);
  const pinTitle = endLabel ?? meetingTitle(result);
  const allRoutes = revealed ? cachedRouteLabels(result) : [];
  const routes = spotlight ? allRoutes.filter((r) => spotlight.has(r.friendId)) : allRoutes;
  const shown = project ? visibleLabels(project, result, pinTitle, revealed, routes) : undefined;
  const sharedOrigin = run.friends[0]?.tree.coordinateOrigin ?? run.roads.coordinateOrigin;
  layers.push(...routeLayers(result, effectiveReveal, scheme, sharedOrigin, spotlight, highlightedFriendId));
  if (revealed) {
    layers.push(
      ...meetingPinLayers(result, scheme, sharedOrigin),
      routeLabelLayer(shown ? routes.filter((d) => shown.has(`route-${d.friendId}`)) : routes, scheme),
      meetingLabelLayer(result, shown && !shown.has("meeting") ? "" : pinTitle, scheme),
    );
  }
  return layers;
}

type SearchBlend = typeof ADDITIVE | typeof ALPHA_BLEND;
type TreeData = PreparedRun["friends"][number]["tree"];
type FrontierData = PreparedRun["friends"][number]["frontier"];

function createTreeLayer(
  id: string,
  data: TreeData,
  offset: number,
  step: number,
  searchBlend: SearchBlend,
  opacity: number,
): PathLayer {
  return new PathLayer({
    id,
    data,
    ...placed(data),
    _pathType: "open",
    getWidth: 1.5,
    widthUnits: "pixels",
    parameters: searchBlend,
    extensions: [filter1, pathOffset],
    getOffset: offset,
    filterRange: treeFilterRange(step),
    opacity,
    visible: opacity > 0,
  });
}

function createFrontierLayer(
  id: string,
  data: FrontierData,
  step: number,
  scheme: ColorScheme,
  searchBlend: SearchBlend,
  finished: boolean,
): ScatterplotLayer {
  return new ScatterplotLayer({
    id,
    data,
    ...placed(data),
    getRadius: scheme === "light" ? 3 : 2.5,
    radiusUnits: "pixels",
    parameters: searchBlend,
    extensions: [filter2],
    filterRange: frontierFilterRange(step),
    // Hidden once finished so nothing glows over the result; the id stays so layer order is stable.
    visible: !finished,
    opacity: finished ? 0 : 1,
  });
}

function buildSearchLayers(params: {
  run: PreparedRun;
  sliced?: { run: SlicedRun; activeChunks: number };
  stepOf: (friendId: string) => number;
  treeOffsets: number[];
  searchBlend: SearchBlend;
  currentTreeOpacity: number;
  finished: boolean;
  scheme: ColorScheme;
}): Layer[] {
  const { run, sliced, stepOf, treeOffsets, searchBlend, currentTreeOpacity, finished, scheme } = params;
  const items = sliced
    ? sliced.run.friends.map((sf, index) => ({
        friendId: sf.friendId,
        offset: treeOffsets[index] ?? 0,
        step: stepOf(sf.friendId),
        trees: sf.treeChunks.slice(0, sliced.activeChunks).map((data, c) => ({ id: `tree-${sf.friendId}-c${c}`, data })),
        frontiers: sf.frontierChunks
          .slice(0, sliced.activeChunks)
          .map((data, c) => ({ id: `frontier-${sf.friendId}-c${c}`, data })),
      }))
    : run.friends.map((f, index) => ({
        friendId: f.friendId,
        offset: treeOffsets[index] ?? 0,
        step: stepOf(f.friendId),
        trees: [{ id: `tree-${f.friendId}`, data: f.tree }],
        frontiers: [{ id: `frontier-${f.friendId}`, data: f.frontier }],
      }));

  const trees = items.flatMap((item) =>
    item.trees.map(({ id, data }) =>
      createTreeLayer(id, data, item.offset, item.step, searchBlend, currentTreeOpacity),
    ),
  );
  const frontiers = items.flatMap((item) =>
    item.frontiers.map(({ id, data }) => createFrontierLayer(id, data, item.step, scheme, searchBlend, finished)),
  );
  return [...trees, ...frontiers];
}

const MAX_ROUTE_CACHE_ENTRIES = 32;

function cacheSet<V>(map: Map<string, V>, key: string, value: V): V {
  if (map.size >= MAX_ROUTE_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

function routeGeomKey(result: SolveOk): string {
  return `${result.run_id}|${result.meeting.lon},${result.meeting.lat}|${result.friends.length}|${result.total_distance_m}`;
}

function routeLabelCacheKey(result: SolveOk): string {
  return `${routeGeomKey(result)}|${result.friends
    .map((f) => `${f.friend_id}:${f.name}:${f.color}:${f.distance_m}`)
    .join(";")}`;
}

const fullRoutesCache = new Map<string, DrawnRoute[]>();
const offsetRoutesCache = new Map<string, DrawnRoute[]>();
const routeLabelsCache = new Map<string, RouteLabel[]>();
const meetingDatumCache = new WeakMap<SolveOk["meeting"], [SolveOk["meeting"]]>();

function cachedMeetingDatum(m: SolveOk["meeting"]): [SolveOk["meeting"]] {
  let box = meetingDatumCache.get(m);
  if (!box) {
    box = [m];
    meetingDatumCache.set(m, box);
  }
  return box;
}

function cachedRouteLabels(result: SolveOk): RouteLabel[] {
  const key = routeLabelCacheKey(result);
  const existing = routeLabelsCache.get(key);
  if (existing) return existing;
  return cacheSet(routeLabelsCache, key, routeLabels(result, 1));
}

const ALWAYS_PASS_1: [number, number] = [0, 1];
const ALWAYS_PASS_2: [[number, number], [number, number]] = [
  [0, 1],
  [0.5, 2],
];
const CONSTANT_FILTER_1 = 0;
const CONSTANT_FILTER_2: [number, number] = [0, 1];

function offsetPath(path: LonLat[], origin: [number, number, number]): LonLat[] {
  const ox = origin[0];
  const oy = origin[1];
  return path.map((p): LonLat => [p[0] - ox, p[1] - oy]);
}

function buildDrawnRoutes(
  result: SolveOk,
  reveal: number,
  scheme: ColorScheme,
  origin?: [number, number, number],
): DrawnRoute[] {
  const offsets = routeCoreOffsets(result.friends.length);
  return result.friends.map((f: FriendResult, index) => {
    const raw = reveal >= 1 ? f.path : trimPath(f.path, reveal);
    return {
      friendId: f.friend_id,
      color: schemeRouteColor(f.color, scheme),
      path: origin ? offsetPath(raw, origin) : raw,
      offset: offsets[index] ?? 0,
    };
  });
}

function drawnRoutesFor(
  result: SolveOk,
  reveal: number,
  scheme: ColorScheme,
  origin?: [number, number, number],
): DrawnRoute[] {
  if (reveal >= 1 && !origin) {
    const key = `${routeGeomKey(result)}|${scheme}`;
    const cached = fullRoutesCache.get(key);
    if (cached) return cached;
    return cacheSet(fullRoutesCache, key, buildDrawnRoutes(result, 1, scheme));
  }
  if (reveal >= 1 && origin) {
    const key = `${routeGeomKey(result)}|${scheme}|${origin[0]},${origin[1]}`;
    const cached = offsetRoutesCache.get(key);
    if (cached) return cached;
    return cacheSet(offsetRoutesCache, key, buildDrawnRoutes(result, 1, scheme, origin));
  }
  return buildDrawnRoutes(result, reveal, scheme, origin);
}

/** Keys ("meeting", "route-<friendId>") of the labels that fit without covering a higher-priority one. */
export function visibleLabels(
  project: (p: LonLat) => [number, number],
  result: SolveOk,
  pinTitle: string,
  revealed: boolean,
  routes: RouteLabel[],
): Set<string> {
  const candidate = (key: string, priority: number, at: LonLat, spec: LabelSpec): LabelCandidate => ({
    key,
    priority,
    ...labelBox(project(at), spec),
  });
  const all: LabelCandidate[] = [];
  const marker = (key: string, at: LonLat, size: number) => {
    const [x, y] = project(at);
    all.push({ key, priority: MARKER_PRIORITY, x0: x - size / 2, y0: y - size / 2, x1: x + size / 2, y1: y + size / 2 });
  };
  marker("pin-meeting", [result.meeting.lon, result.meeting.lat], MEETING_PIN_RADIUS_PX * 2 + 4);
  for (const f of result.friends) marker(`pin-${f.friend_id}`, [f.snapped_lon, f.snapped_lat], FRIEND_MARKER_BOX_PX);
  if (revealed) {
    all.push(
      candidate("meeting", MEETING_LABEL_PRIORITY, [result.meeting.lon, result.meeting.lat], {
        text: pinTitle,
        ...MEETING_LABEL,
      }),
    );
    for (const r of routes) {
      all.push(candidate(`route-${r.friendId}`, ROUTE_LABEL_PRIORITY, r.position, { text: r.text, ...ROUTE_LABEL }));
    }
  }
  return placeLabels(all);
}

interface DrawnRoute {
  friendId: string;
  color: RGB;
  path: LonLat[];
  offset: number;
}

function routeLayers(
  result: SolveOk,
  reveal: number,
  scheme: ColorScheme,
  origin?: [number, number, number],
  spotlight?: Set<string> | null,
  highlightedFriendId?: string | null,
): Layer[] {
  const tokens = mapThemeTokens(scheme);
  const drawn = drawnRoutesFor(result, reveal, scheme, origin);
  // On phone (lite) runs, share LNGLAT_OFFSETS + DataFilterExtension(1) with tree-* so deck.gl
  // reuses the already-compiled PathLayer shader instead of stalling ~300ms when routes reveal.
  const shared = origin
    ? {
        coordinateSystem: COORDINATE_SYSTEM.LNGLAT_OFFSETS,
        coordinateOrigin: origin,
        extensions: [filter1, pathOffset],
        filterRange: ALWAYS_PASS_1,
        getFilterValue: CONSTANT_FILTER_1,
      }
    : { extensions: [pathOffset] };
  // Contrasting 9 px casing under a solid 4.5 px core so routes stay legible on both light and dark basemaps.
  // PathStyleExtension scales `getOffset` by `getWidth`, so each layer scales its offset by core/width
  // to stay concentric behind its own core line instead of drifting off as a detached shadow.
  const ROUTE_CASING_WIDTH = 9;
  const ROUTE_CORE_WIDTH = 4.5;
  const geomKey = routeGeomKey(result);
  const pathTrigger = spotlight
    ? `${reveal >= 1 ? geomKey : reveal}:${spotlight.size}:${[...spotlight].join(",")}:${highlightedFriendId ?? ""}`
    : reveal >= 1
      ? geomKey
      : reveal;

  const makeRouteLayer = (
    id: string,
    data: DrawnRoute[],
    color: RGBA | ((d: DrawnRoute) => RGBA),
    width: number,
  ): PathLayer<DrawnRoute> => {
    const offsetScale = ROUTE_CORE_WIDTH / width;
    return new PathLayer<DrawnRoute>({
      id,
      data,
      getPath: (d) => d.path,
      getColor: color,
      getWidth: width,
      widthUnits: "pixels",
      capRounded: true,
      jointRounded: true,
      updateTriggers: { getPath: pathTrigger, getColor: scheme },
      ...shared,
      // PathStyleExtension reads getOffset; PathLayer's props type does not list it.
      ...({ getOffset: (d: DrawnRoute) => (offsetScale === 1 ? d.offset : d.offset * offsetScale) } as object),
    });
  };

  const coreColor = (d: DrawnRoute): RGBA => [...d.color, 255];
  const casingAndCore = (data: DrawnRoute[]) => [
    makeRouteLayer("route-casing", data, tokens.routeCasing, ROUTE_CASING_WIDTH),
    makeRouteLayer("route-core", data, coreColor, ROUTE_CORE_WIDTH),
  ];

  if (!spotlight) return casingAndCore(drawn);

  const dimColor: RGBA = scheme === "dark" ? [180, 194, 212, 138] : [71, 85, 105, 128];
  const backgroundRoutes = drawn.filter((d) => !spotlight.has(d.friendId));
  const focusRoutes = drawn.filter((d) => spotlight.has(d.friendId));
  return [makeRouteLayer("route-dim", backgroundRoutes, dimColor, 2.6), ...casingAndCore(focusRoutes)];
}

function meetingPinLayers(result: SolveOk, scheme: ColorScheme, origin?: [number, number, number]): Layer[] {
  const tokens = mapThemeTokens(scheme);
  const m = result.meeting;
  const data = cachedMeetingDatum(m);
  const at = (d: typeof m): LonLat => [d.lon, d.lat];
  const atOffset = origin
    ? (d: typeof m): LonLat => [d.lon - origin[0], d.lat - origin[1]]
    : at;
  // Share LNGLAT_OFFSETS + DataFilterExtension(2) with frontier-* to avoid an extra ScatterplotLayer shader compile.
  const sharedPin = origin
    ? {
        coordinateSystem: COORDINATE_SYSTEM.LNGLAT_OFFSETS,
        coordinateOrigin: origin,
        extensions: [filter2],
        filterRange: ALWAYS_PASS_2,
        getFilterValue: CONSTANT_FILTER_2,
      }
    : {};
  return [
    new ScatterplotLayer({
      id: "meeting-glow",
      data,
      getPosition: atOffset,
      getFillColor: scheme === "dark" ? [245, 185, 66, 68] : [217, 119, 6, 48],
      getRadius: MEETING_PIN_RADIUS_PX + 8,
      radiusUnits: "pixels",
      updateTriggers: { getFillColor: scheme, getPosition: origin ? `${origin[0]},${origin[1]}` : "abs" },
      ...sharedPin,
    }),
    new ScatterplotLayer({
      id: "meeting",
      data,
      getPosition: atOffset,
      getFillColor: tokens.meetingFill,
      getLineColor: tokens.meetingStroke,
      stroked: true,
      getRadius: MEETING_PIN_RADIUS_PX,
      radiusUnits: "pixels",
      lineWidthUnits: "pixels",
      getLineWidth: 2,
      updateTriggers: {
        getFillColor: scheme,
        getLineColor: scheme,
        getPosition: origin ? `${origin[0]},${origin[1]}` : "abs",
      },
      ...sharedPin,
    }),
    // ★ on the pin: it reads as the meeting point, above the basemap's own place names.
    new TextLayer({
      id: "meeting-star",
      data,
      getPosition: at,
      getText: () => "★",
      characterSet: ["★"],
      fontFamily: FONT,
      getSize: 16,
      getColor: tokens.meetingGlyph,
      updateTriggers: { getColor: scheme },
    }),
  ];
}

function routeLabelLayer(labels: RouteLabel[], scheme: ColorScheme): Layer {
  return new TextLayer<RouteLabel>({
    id: "route-labels",
    data: labels,
    getPosition: (d) => d.position,
    getText: (d) => d.text,
    getColor: (d) => [...schemeRouteColor(d.color, scheme), 255],
    characterSet: "auto",
    fontFamily: FONT,
    fontWeight: "bold",
    getSize: ROUTE_LABEL.size,
    getAlignmentBaseline: ROUTE_LABEL.baseline,
    getPixelOffset: [0, ROUTE_LABEL.offsetY],
    background: true,
    getBackgroundColor: scheme === "dark" ? [15, 23, 34, 240] : [255, 255, 255, 248],
    backgroundPadding: [10, 4],
    backgroundBorderRadius: 12,
    updateTriggers: { getColor: scheme, getBackgroundColor: scheme },
  });
}

/** An empty title draws no label (the layer id stays, so layer order is stable). */
function meetingLabelLayer(result: SolveOk, title: string, scheme: ColorScheme): Layer {
  const tokens = mapThemeTokens(scheme);
  const m = result.meeting;
  return new TextLayer<typeof m>({
    id: "meeting-label",
    data: title === "" ? EMPTY_MEETING : cachedMeetingDatum(m),
    getPosition: (d: typeof m) => [d.lon, d.lat],
    getText: () => title,
    characterSet: "auto",
    fontFamily: FONT,
    fontWeight: "bold",
    getSize: MEETING_LABEL.size,
    getPixelOffset: [0, MEETING_LABEL.offsetY],
    getColor: tokens.meetingLabelText,
    background: true,
    getBackgroundColor: tokens.chipBg,
    backgroundPadding: MEETING_LABEL.padding,
    updateTriggers: { getColor: scheme, getBackgroundColor: scheme, getText: title },
  });
}

const EMPTY_MEETING: SolveOk["meeting"][] = [];

export { cachedRouteLabels };
