import { describe, expect, it, vi } from "vitest";
import type { Layer } from "@deck.gl/core";
import type { FeatureCollection } from "geojson";
import { Player } from "../animation/player";
import type { Friend } from "../components/friends";
import type { MetroRoute, SolveOk } from "../types/api";
import { DEFAULT_CHOICE, type BaseLayerChoice } from "./baseLayers";
import {
  MapSceneController,
  type MapSceneState,
  type SceneDeck,
  type SceneEnv,
  type SceneMap,
  type SceneMapLayer,
  type SceneOverlay,
} from "./mapSceneController";
import { emptyPreparedRun, prepareRun, type PreparedRun } from "./prepare";
import { slicePreparedRun } from "./timeSlice";

function makeFakeEnv(opts?: { lowGraphics?: boolean; reducedMotion?: boolean; hidden?: boolean }) {
  let nowMs = 0;
  let nextId = 1;
  let hidden = opts?.hidden ?? false;
  const rafs = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { cb: () => void; at: number }>();
  const idles = new Map<number, () => void>();
  const showListeners = new Set<() => void>();

  const env: SceneEnv = {
    now: () => nowMs,
    requestAnimationFrame: (cb) => {
      const id = nextId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      rafs.delete(id);
    },
    setTimeout: (cb, ms) => {
      const id = nextId++;
      timers.set(id, { cb, at: nowMs + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      timers.delete(id as unknown as number);
    },
    requestIdleCallback: (cb) => {
      const id = nextId++;
      idles.set(id, cb);
      return id;
    },
    cancelIdleCallback: (id) => {
      idles.delete(id);
    },
    isHidden: () => hidden,
    isLowGraphics: () => opts?.lowGraphics ?? false,
    motionDuration: (ms) => (opts?.reducedMotion ? 0 : ms),
    addVisibilityListener: (onShow) => {
      showListeners.add(onShow);
      return () => showListeners.delete(onShow);
    },
  };

  return {
    env,
    rafs,
    timers,
    idles,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setHidden: (next: boolean) => {
      hidden = next;
    },
    fireShow: () => {
      for (const fn of [...showListeners]) fn();
    },
    showListenerCount: () => showListeners.size,
    flushRaf: (advanceMs = 16) => {
      nowMs += advanceMs;
      const batch = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of batch) cb(nowMs);
    },
    flushTimers: () => {
      const due = [...timers.entries()].filter(([, t]) => t.at <= nowMs);
      for (const [id, t] of due) {
        timers.delete(id);
        t.cb();
      }
    },
    advanceTimers: (ms: number) => {
      nowMs += ms;
      const due = [...timers.entries()].filter(([, t]) => t.at <= nowMs);
      for (const [id, t] of due) {
        timers.delete(id);
        t.cb();
      }
    },
    flushIdles: () => {
      const batch = [...idles.values()];
      idles.clear();
      for (const cb of batch) cb();
    },
  };
}

function makeFakeMap() {
  const handlers = new Map<string, Set<() => void>>();
  const sources = new Map<string, { type: "geojson"; data: FeatureCollection }>();
  const addedLayers: { spec: { id: string; type: string; layout?: Record<string, unknown>; paint?: Record<string, unknown> }; beforeId?: string }[] = [];
  const layoutCalls: { id: string; name: string; value: unknown }[] = [];
  const paintCalls: { id: string; name: string; value: unknown }[] = [];
  const styleCalls: { style: string; options?: { diff?: boolean } }[] = [];
  const fitBoundsCalls: { bounds: [[number, number], [number, number]]; options: unknown }[] = [];
  let projOffset = 0;

  const styleLayers: SceneMapLayer[] = [
    { id: "background", type: "background" },
    { id: "water", type: "fill" },
    { id: "park", type: "fill" },
    { id: "highway_motorway_inner", type: "line" },
    { id: "railway_dashline", type: "line" },
    { id: "label_city", type: "symbol", layout: { "text-field": "{name}" } },
    { id: "highway_shield", type: "symbol", layout: { "text-field": "{ref}" } },
  ];

  const map: SceneMap = {
    getStyle: () => ({ layers: [...styleLayers, ...addedLayers.map((l) => ({ id: l.spec.id, type: l.spec.type }))] }),
    setStyle: (style, options) => {
      styleCalls.push({ style, options });
      // Mirror MapLibre diff: false replacing all style sources and added layers.
      sources.clear();
      addedLayers.length = 0;
    },
    setLayoutProperty: (id, name, value) => {
      layoutCalls.push({ id, name, value });
    },
    setPaintProperty: (id, name, value) => {
      paintCalls.push({ id, name, value });
    },
    getSource: (id) => {
      const s = sources.get(id);
      if (!s) return undefined;
      return {
        type: s.type,
        setData: (data) => {
          s.data = data;
        },
      };
    },
    addSource: (id, source) => {
      sources.set(id, { ...source });
    },
    addLayer: (spec, beforeId) => {
      addedLayers.push({ spec: spec as { id: string; type: string; layout?: Record<string, unknown>; paint?: Record<string, unknown> }, beforeId });
    },
    getLayer: (id) => addedLayers.find((l) => l.spec.id === id)?.spec,
    getBounds: () => ({
      getWest: () => 121.4,
      getSouth: () => 25.0,
      getEast: () => 121.6,
      getNorth: () => 25.1,
    }),
    project: ([lon, lat]) => ({ x: lon * 100 + projOffset, y: lat * 100 }),
    fitBounds: (bounds, options) => {
      fitBoundsCalls.push({ bounds, options });
    },
    on: (event, listener) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(listener);
    },
    off: (event, listener) => {
      handlers.get(event)?.delete(listener);
    },
  };

  return {
    map,
    handlers,
    sources,
    addedLayers,
    layoutCalls,
    paintCalls,
    styleCalls,
    fitBoundsCalls,
    fire: (event: string) => {
      for (const fn of [...(handlers.get(event) ?? [])]) fn();
    },
    setProjOffset: (next: number) => {
      projOffset = next;
    },
    listenerCount: (event: string) => handlers.get(event)?.size ?? 0,
  };
}

function makeFakeDeck() {
  const buildCalls: Parameters<SceneDeck["buildLayers"]>[0][] = [];
  const spreadCalls: { elapsedMs: number; scheme: string }[] = [];
  let labelSet = ["meeting"];

  const deck: SceneDeck = {
    buildLayers: (input) => {
      buildCalls.push(input);
      return [{ id: `scene-${input.reveal.toFixed(2)}-${input.exploreFade?.toFixed(2) ?? "u"}` } as Layer];
    },
    visibleLabels: () => new Set(labelSet),
    cachedRouteLabels: () => [],
    warmupLayers: () => [{ id: "warm-0" } as Layer, { id: "warm-1" } as Layer],
    spreadLayers: (_markers, elapsedMs, _view, scheme = "dark") => {
      spreadCalls.push({ elapsedMs, scheme });
      return [{ id: "search-spread" } as Layer];
    },
  };

  return {
    deck,
    buildCalls,
    spreadCalls,
    setLabelSet: (next: string[]) => {
      labelSet = next;
    },
  };
}

function makeFakeOverlay() {
  const propsHistory: Layer[][] = [];
  const overlay: SceneOverlay = {
    setProps: ({ layers }) => {
      propsHistory.push(layers);
    },
  };
  return { overlay, propsHistory };
}

const sampleMetro: MetroRoute[] = [
  {
    id: "TRTC-BL",
    system: "臺北捷運",
    line_id: "BL",
    name: "板南線",
    color: "#0070bd",
    paths: [
      [
        [121.5, 25.04],
        [121.55, 25.04],
      ],
    ],
    stations: [{ name: "臺北車站", lon: 121.517, lat: 25.047 }],
  },
];

const sampleResult: SolveOk = {
  status: "ok",
  run_id: "r1",
  objective: "min_sum",
  region_bbox: [121.5, 25.0, 121.6, 25.1],
  meeting: { node_id: 1, lon: 121.55, lat: 25.05, county: "臺北市", district: "信義區" },
  total_distance_m: 1000,
  max_distance_m: 500,
  tie_note: "",
  friends: [],
  nearby_places: [],
  notes: [],
};

const sampleFriends: Friend[] = [{ id: "a", slot: 0, name: "A", color: "#00E5FF", lng: 121.5, lat: 25.04 }];

function baseState(overrides: Partial<MapSceneState> = {}): MapSceneState {
  return {
    run: null,
    themedPrepared: null,
    slicedRun: null,
    pointLabel: null,
    ownFriendId: null,
    highlightedFriendId: null,
    fitPadding: { top: 40, bottom: 40, left: 40, right: 40 },
    markers: sampleFriends,
    scheme: "dark",
    choice: { ...DEFAULT_CHOICE },
    metroRoutes: sampleMetro,
    searching: false,
    ...overrides,
  };
}

describe("MapSceneController", () => {
  it("applies local names, mood, layer choice, and metro sync on style.load", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const controller = new MapSceneController({}, fakeEnv.env);

    controller.attach({ map: fakeMap.map }, baseState());
    expect(fakeMap.addedLayers).toHaveLength(0);

    fakeMap.fire("style.load");

    // Local names applied to city label, but NOT highway shield
    expect(fakeMap.layoutCalls.some((c) => c.id === "label_city" && c.name === "text-field")).toBe(true);
    expect(fakeMap.layoutCalls.some((c) => c.id === "highway_shield" && c.name === "text-field")).toBe(false);

    // Dark mood colors applied
    expect(fakeMap.paintCalls).toContainEqual({ id: "background", name: "background-color", value: "#22262b" });
    expect(fakeMap.paintCalls).toContainEqual({ id: "water", name: "fill-color", value: "#0f1318" });
    expect(fakeMap.paintCalls).toContainEqual({ id: "highway_motorway_inner", name: "line-color", value: "#292e36" });

    // Metro source + layers added under label_city (first symbol after railway)
    const metroLayer = fakeMap.addedLayers.find((l) => l.spec.id === "metro-routes");
    expect(metroLayer?.beforeId).toBe("label_city");
    expect(metroLayer?.spec.paint?.["line-opacity"]).toBe(0.5);
    expect(fakeMap.addedLayers.find((l) => l.spec.id === "metro-stations")?.spec.paint?.["text-opacity"]).toBe(0.95);

    controller.dispose();
    expect(fakeMap.listenerCount("style.load")).toBe(0);
  });

  it("switches style live on scheme change and waits for style.load before re-applying light mood", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const controller = new MapSceneController({}, fakeEnv.env);

    controller.attach({ map: fakeMap.map }, baseState({ scheme: "dark" }));
    fakeMap.fire("style.load");
    fakeMap.paintCalls.length = 0;

    controller.update({ scheme: "light" });
    expect(fakeMap.styleCalls).toEqual([{ style: "https://tiles.openfreemap.org/styles/positron", options: { diff: false } }]);

    // While style is reloading, updates to choice do not apply prematurely.
    const choice: BaseLayerChoice = { ...DEFAULT_CHOICE, metro: true };
    controller.update({ choice });
    expect(fakeMap.layoutCalls.filter((c) => c.id === "metro-routes")).toHaveLength(0);

    fakeMap.fire("style.load");
    expect(fakeMap.paintCalls).toContainEqual({ id: "background", name: "background-color", value: "#f4f3ef" });
    expect(fakeMap.paintCalls).toContainEqual({ id: "water", name: "fill-color", value: "#cddde6" });
    expect(fakeMap.paintCalls).toContainEqual({ id: "park", name: "fill-color", value: "#e1ebdc" });
    expect(fakeMap.addedLayers.find((l) => l.spec.id === "metro-routes")?.spec.layout?.visibility).toBe("visible");

    controller.dispose();
  });

  it("dims metro opacity while a run is active and restores it when cleared", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const controller = new MapSceneController({}, fakeEnv.env);
    const player = new Player([], 1000);
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player, animated: false };

    controller.attach({ map: fakeMap.map }, baseState());
    fakeMap.fire("style.load");

    controller.update({ run, themedPrepared: run.prepared });
    expect(fakeMap.paintCalls.filter((c) => c.id === "metro-routes" && c.name === "line-opacity").at(-1)?.value).toBe(0.3);
    expect(fakeMap.paintCalls.filter((c) => c.id === "metro-stations" && c.name === "text-opacity").at(-1)?.value).toBe(0.78);

    controller.update({ run: null, themedPrepared: null });
    expect(fakeMap.paintCalls.filter((c) => c.id === "metro-routes" && c.name === "line-opacity").at(-1)?.value).toBe(0.5);
    expect(fakeMap.paintCalls.filter((c) => c.id === "metro-stations" && c.name === "text-opacity").at(-1)?.value).toBe(0.95);

    controller.dispose();
  });

  it("drives reveal and exploreFade to completion, announces drawing, and frames routes", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();
    const onDrawingRoutes = vi.fn();
    const onFrameRoutes = vi.fn();

    const controller = new MapSceneController({ onDrawingRoutes, onFrameRoutes }, fakeEnv.env);
    const player = new Player([], 1000);
    player.skipToEnd();
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: run.prepared }));

    expect(onDrawingRoutes).toHaveBeenLastCalledWith(true);
    expect(onFrameRoutes).toHaveBeenCalledTimes(1);
    expect(onFrameRoutes).toHaveBeenCalledWith(sampleResult);
    expect(fakeDeck.buildCalls.at(-1)?.reveal).toBe(0);

    // First rAF anchors revealStart at 16ms; 750ms later is mid-reveal (exploreFade complete at 400ms).
    fakeEnv.flushRaf(16);
    fakeEnv.flushRaf(750);
    const mid = fakeDeck.buildCalls.at(-1)!;
    expect(mid.reveal).toBeGreaterThan(0);
    expect(mid.reveal).toBeLessThan(1);
    expect(mid.exploreFade).toBe(1);

    // Finish reveal
    fakeEnv.flushRaf(1000);
    const done = fakeDeck.buildCalls.at(-1)!;
    expect(done.reveal).toBe(1);
    expect(onDrawingRoutes).toHaveBeenLastCalledWith(false);
    expect(fakeEnv.rafs.size).toBe(0);

    controller.dispose();
  });

  it("completes reveal immediately under reduced motion and runs exploreFade at 1", () => {
    const fakeEnv = makeFakeEnv({ reducedMotion: true });
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();
    const onDrawingRoutes = vi.fn();
    const onFrameRoutes = vi.fn();

    const controller = new MapSceneController({ onDrawingRoutes, onFrameRoutes }, fakeEnv.env);
    const player = new Player([], 1000);
    player.skipToEnd();
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: run.prepared }));

    expect(fakeDeck.buildCalls.at(-1)?.reveal).toBe(1);
    expect(fakeDeck.buildCalls.at(-1)?.exploreFade).toBe(1);
    expect(onDrawingRoutes).not.toHaveBeenCalledWith(true);
    expect(onFrameRoutes).toHaveBeenCalledTimes(1);
    expect(fakeEnv.rafs.size).toBe(0);

    controller.dispose();
  });

  it("paces playing frames with TimeSlicePacer, reports slow frames once, and resets watch on show", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();
    const onSlowFrames = vi.fn();

    const roads = {
      nodeLon: Float64Array.from([121.5, 121.55, 121.6]),
      nodeLat: Float64Array.from([25.0, 25.05, 25.1]),
      edgeFrom: Int32Array.from([0, 1]),
      edgeTo: Int32Array.from([1, 2]),
      coordOffsets: Uint32Array.from([0, 2, 4]),
      coords: Float64Array.from([121.5, 25.0, 121.55, 25.05, 121.55, 25.05, 121.6, 25.1]),
    };
    const playback = [
      {
        friendId: "a",
        color: "#00E5FF",
        stepCount: 3,
        settleNode: Int32Array.from([0, 1, 2]),
        settleStep: Int32Array.from([0, 1, 2]),
        settleDist: Float64Array.from([0, 100, 200]),
        settlePredEdge: Int32Array.from([-1, 0, 1]),
        discoverNode: Int32Array.from([0, 1, 2]),
        discoverStep: Int32Array.from([0, 1, 2]),
      },
    ];
    const prepared: PreparedRun = prepareRun(roads, playback);
    const slicedRun = slicePreparedRun(prepared, 1);
    const player = new Player(playback, 10000);
    player.play(0);

    const controller = new MapSceneController({ onSlowFrames }, fakeEnv.env);
    const run = { result: sampleResult, prepared, player, timeSliced: true };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: prepared, slicedRun }));
    expect(fakeDeck.buildCalls.at(-1)?.sliced?.activeChunks).toBe(1);

    // Visibility restore resets watch so returning from background doesn't trigger a stall.
    fakeEnv.setNow(5000);
    fakeEnv.fireShow();
    fakeEnv.setNow(5010);
    player.tick(5010);
    expect(onSlowFrames).not.toHaveBeenCalled();

    // Advance past WARMUP_MS (1000ms), then trigger 3 slow frames (> 150ms for low-tier).
    fakeEnv.setNow(6100);
    player.tick(6100);
    fakeEnv.setNow(6300);
    player.tick(6300);
    fakeEnv.setNow(6500);
    player.tick(6500);
    fakeEnv.setNow(6700);
    player.tick(6700);

    expect(onSlowFrames).toHaveBeenCalledTimes(1);
    expect(onSlowFrames).toHaveBeenCalledWith("slow");

    controller.dispose();
    expect(fakeEnv.showListenerCount()).toBe(0);
  });

  it("redraws on labelResult/highlight changes without refitting or resetting reveal", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();
    const onFrameRoutes = vi.fn();

    const controller = new MapSceneController({ onFrameRoutes }, fakeEnv.env);
    const player = new Player([], 1000);
    player.skipToEnd();
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: run.prepared }));
    fakeEnv.flushRaf(16);
    fakeEnv.flushRaf(2000);
    expect(onFrameRoutes).toHaveBeenCalledTimes(1);
    const callsBefore = fakeDeck.buildCalls.length;

    const renamed = { ...sampleResult, run_id: "r1-renamed" };
    controller.update({ labelResult: renamed, highlightedFriendId: "a" });
    expect(fakeDeck.buildCalls.length).toBe(callsBefore + 1);
    expect(fakeDeck.buildCalls.at(-1)?.result).toBe(renamed);
    expect(fakeDeck.buildCalls.at(-1)?.highlightedFriendId).toBe("a");
    expect(fakeDeck.buildCalls.at(-1)?.reveal).toBe(1);
    expect(onFrameRoutes).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("re-renders on map move only when the visible label set changes", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const controller = new MapSceneController({}, fakeEnv.env);
    const player = new Player([], 1000);
    player.skipToEnd();
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player, keepResultVisible: true };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: run.prepared }));
    // Initial draw already happened; run exploreFade to finish.
    fakeEnv.flushRaf(500);
    const settledCount = fakeDeck.buildCalls.length;

    // Move with identical label set -> skipped.
    fakeMap.fire("move");
    fakeEnv.flushRaf(16);
    expect(fakeDeck.buildCalls.length).toBe(settledCount);

    // Move with changed label set -> redrawn.
    fakeDeck.setLabelSet(["meeting", "route-a"]);
    fakeMap.fire("move");
    fakeEnv.flushRaf(16);
    expect(fakeDeck.buildCalls.length).toBe(settledCount + 1);

    controller.dispose();
    expect(fakeMap.listenerCount("move")).toBe(0);
  });

  it("ignores stale rAF callbacks when getCurrentRun has already changed", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const player1 = new Player([], 1000);
    player1.skipToEnd();
    const run1 = { result: sampleResult, prepared: emptyPreparedRun(), player: player1 };

    const player2 = new Player([], 1000);
    const run2 = { result: sampleResult, prepared: emptyPreparedRun(), player: player2 };

    let currentRun: typeof run1 | null = run1;
    const controller = new MapSceneController({ getCurrentRun: () => currentRun }, fakeEnv.env);

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run: run1, themedPrepared: run1.prepared }));
    const callsBefore = fakeDeck.buildCalls.length;
    expect(fakeEnv.rafs.size).toBeGreaterThan(0);

    // Simulate React commit changing ref synchronously before effect cleanup/update.
    currentRun = run2;
    fakeEnv.flushRaf(16);

    expect(fakeDeck.buildCalls.length).toBe(callsBefore);
    expect(fakeEnv.rafs.size).toBe(0);

    controller.dispose();
  });

  it("warms up shaders while idle and cancels when a run starts", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const controller = new MapSceneController({}, fakeEnv.env);
    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState());

    fakeEnv.advanceTimers(600);
    fakeEnv.flushIdles();
    expect(fakeOverlay.propsHistory.at(-1)?.map((l) => l.id)).toEqual(["warm-0"]);

    fakeEnv.flushIdles();
    expect(fakeOverlay.propsHistory.at(-1)?.map((l) => l.id)).toEqual(["warm-1"]);

    fakeEnv.flushIdles();
    expect(fakeOverlay.propsHistory.at(-1)).toEqual([]);

    controller.dispose();
  });

  it("cancels pending shader warmup when a run starts", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const controller = new MapSceneController({}, fakeEnv.env);
    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState());

    fakeEnv.advanceTimers(600);
    expect(fakeEnv.idles.size).toBe(1);

    const player = new Player([], 1000);
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player };
    controller.update({ run, themedPrepared: run.prepared });
    expect(fakeEnv.idles.size).toBe(0);

    controller.dispose();
  });

  it("paints search spread ring immediately under reduced motion and clears when search ends", () => {
    const fakeEnv = makeFakeEnv({ reducedMotion: true });
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const controller = new MapSceneController({}, fakeEnv.env);
    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ searching: true }));

    expect(fakeDeck.spreadCalls).toHaveLength(1);
    expect(fakeOverlay.propsHistory.at(-1)?.map((l) => l.id)).toEqual(["search-spread"]);

    controller.update({ searching: false });
    expect(fakeOverlay.propsHistory.at(-1)).toEqual([]);

    controller.dispose();
  });

  it("dispose is idempotent and clears active drawing state, listeners, and frames", () => {
    const fakeEnv = makeFakeEnv();
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();
    const onDrawingRoutes = vi.fn();

    const controller = new MapSceneController({ onDrawingRoutes }, fakeEnv.env);
    const player = new Player([], 1000);
    player.skipToEnd();
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player };

    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState({ run, themedPrepared: run.prepared }));
    expect(onDrawingRoutes).toHaveBeenLastCalledWith(true);

    controller.dispose();
    expect(onDrawingRoutes).toHaveBeenLastCalledWith(false);
    expect(fakeEnv.rafs.size).toBe(0);
    expect(fakeEnv.showListenerCount()).toBe(0);
    expect(fakeMap.listenerCount("style.load")).toBe(0);
    expect(fakeMap.listenerCount("move")).toBe(0);

    // Second dispose is a safe no-op.
    expect(() => controller.dispose()).not.toThrow();
  });

  it("skips redundant applyChoice on run change and omits forced timeout on warmup requestIdleCallback", () => {
    const fakeEnv = makeFakeEnv();
    const idleOpts: unknown[] = [];
    fakeEnv.env.requestIdleCallback = (cb, opts) => {
      idleOpts.push(opts);
      const id = fakeEnv.idles.size + 100;
      fakeEnv.idles.set(id, cb);
      return id;
    };
    const fakeMap = makeFakeMap();
    const fakeDeck = makeFakeDeck();
    const fakeOverlay = makeFakeOverlay();

    const controller = new MapSceneController({}, fakeEnv.env);
    controller.attach({ map: fakeMap.map, overlay: fakeOverlay.overlay, deck: fakeDeck.deck }, baseState());
    fakeMap.fire("style.load");
    fakeEnv.advanceTimers(600);
    expect(idleOpts).toEqual([undefined]);

    fakeMap.layoutCalls.length = 0;
    const player = new Player([], 1000);
    const run = { result: sampleResult, prepared: emptyPreparedRun(), player, animated: false };
    controller.update({ run, themedPrepared: run.prepared });
    // Only metro visibility updates; base-layer visibility does not re-run when choice is unchanged.
    expect(fakeMap.layoutCalls.filter((c) => c.id === "water" || c.id === "park" || c.id === "railway_dashline")).toEqual(
      [],
    );

    controller.dispose();
  });
});
