import type { Layer } from "@deck.gl/core";
import type { FeatureCollection } from "geojson";
import { PaintPacer } from "../animation/paintPacer";
import type { Player } from "../animation/player";
import { UI_UPDATE_MS } from "../animation/uiThrottle";
import type { Friend } from "../components/friends";
import type { ColorScheme } from "../theme";
import type { MetroRoute, SolveOk } from "../types/api";
import type { BaseLayerChoice } from "./baseLayers";
import { BasemapStyleSync } from "./basemapStyleSync";
import type { Bounds } from "./camera";
import { lowGraphics, type SlowFrames } from "./graphicsTier";
import type { SceneInput } from "./layers";
import { motionDuration } from "./motion";
import type { PreparedRun } from "./prepare";
import type { LonLat, RouteLabel } from "./routeGeometry";
import { LAYER_FRAME_MS, RunSessionPlayer } from "./runSessionPlayer";
import { SPREAD_MS } from "./searchMotion";
import type { SlicedRun } from "./timeSlice";

export interface SceneFitPadding {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface SceneRun {
  result: SolveOk;
  prepared: PreparedRun;
  player: Player;
  endLabel?: string;
  animated?: boolean;
  keepResultVisible?: boolean;
  timeSliced?: boolean;
}

export interface ScenePointLabel {
  text: string;
  href: string;
  lon: number;
  lat: number;
}

export interface SceneMapLayer {
  id: string;
  type: string;
  layout?: Record<string, unknown>;
}

/** Minimal MapLibre-compatible surface required by MapSceneController. */
export interface SceneMap {
  getStyle(): { layers?: SceneMapLayer[] } | undefined;
  setStyle?(style: string, options?: { diff?: boolean }): unknown;
  setLayoutProperty(id: string, name: string, value: unknown): unknown;
  setPaintProperty?(id: string, name: string, value: unknown): unknown;
  getSource(id: string): { type: string; setData(data: FeatureCollection): unknown } | undefined;
  addSource(id: string, source: { type: "geojson"; data: FeatureCollection }): unknown;
  addLayer(layer: unknown, beforeId?: string): unknown;
  getLayer?(id: string): unknown;
  getBounds(): { getWest(): number; getSouth(): number; getEast(): number; getNorth(): number };
  project(point: [number, number]): { x: number; y: number };
  fitBounds(
    bounds: [[number, number], [number, number]],
    options: { padding: SceneFitPadding; maxZoom?: number; duration?: number },
  ): unknown;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface SceneOverlay {
  setProps(props: { layers: Layer[] }): unknown;
}

export interface SceneDeck {
  buildLayers(input: SceneInput): Layer[];
  visibleLabels(
    project: (p: LonLat) => [number, number],
    result: SolveOk,
    pinTitle: string,
    revealed: boolean,
    routes: RouteLabel[],
  ): Set<string>;
  cachedRouteLabels(result: SolveOk): RouteLabel[];
  warmupLayers(lite: boolean): Layer[];
  spreadLayers(markers: Friend[], elapsedMs: number, view: Bounds, scheme?: ColorScheme): Layer[];
}

export interface SceneTarget {
  map: SceneMap;
  overlay?: SceneOverlay | null;
  deck?: SceneDeck | null;
}

export interface MapSceneState {
  run: SceneRun | null;
  themedPrepared: PreparedRun | null;
  slicedRun: SlicedRun | null;
  labelResult?: SolveOk;
  pointLabel: ScenePointLabel | null;
  ownFriendId: string | null;
  highlightedFriendId: string | null;
  fitPadding: SceneFitPadding;
  markers: Friend[];
  scheme: ColorScheme;
  choice: BaseLayerChoice;
  metroRoutes: MetroRoute[];
  searching: boolean;
}

export type MapScenePatch = Partial<MapSceneState> & {
  overlay?: SceneOverlay | null;
  deck?: SceneDeck | null;
};

export interface MapSceneCallbacks {
  onDrawingRoutes?: (drawing: boolean) => void;
  onSlowFrames?: (kind: SlowFrames) => void;
  onFrameRoutes?: (result: SolveOk) => void;
  /** Synchronous read of the latest committed run so stale rAF callbacks bail before effect cleanup. */
  getCurrentRun?: () => SceneRun | null;
}

export interface SceneEnv {
  now(): number;
  requestAnimationFrame(cb: FrameRequestCallback): number;
  cancelAnimationFrame(id: number): void;
  setTimeout(cb: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  requestIdleCallback?(cb: () => void, opts?: { timeout: number }): number;
  cancelIdleCallback?(id: number): void;
  isHidden(): boolean;
  isLowGraphics(): boolean;
  motionDuration(ms: number): number;
  addVisibilityListener(onShow: () => void): () => void;
}

function defaultSceneEnv(): SceneEnv {
  const win = typeof window !== "undefined" ? (window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  }) : undefined;
  return {
    now: () => performance.now(),
    requestAnimationFrame: (cb) => requestAnimationFrame(cb),
    cancelAnimationFrame: (id) => cancelAnimationFrame(id),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestIdleCallback: win?.requestIdleCallback ? (cb, opts) => win.requestIdleCallback!(cb, opts) : undefined,
    cancelIdleCallback: win?.cancelIdleCallback ? (id) => win.cancelIdleCallback!(id) : undefined,
    isHidden: () => (typeof document !== "undefined" ? document.visibilityState === "hidden" : false),
    isLowGraphics: () => lowGraphics(),
    motionDuration,
    addVisibilityListener: (onShow) => {
      document.addEventListener("visibilitychange", onShow);
      window.addEventListener("pageshow", onShow);
      return () => {
        document.removeEventListener("visibilitychange", onShow);
        window.removeEventListener("pageshow", onShow);
      };
    },
  };
}

/**
 * Owns imperative MapLibre + deck.gl scene lifecycle (style mood, base layer choice, metro sync,
 * shader warmup, searching spread ring, reveal, exploreFade, paint/time-slice pacing, and frame watch).
 */
export class MapSceneController {
  private map: SceneMap | null = null;
  private overlay: SceneOverlay | null = null;
  private deck: SceneDeck | null = null;
  private state: MapSceneState | null = null;
  private warmed = false;
  private runPlayer: RunSessionPlayer | null = null;
  private stopWarmup: (() => void) | null = null;
  private stopSpread: (() => void) | null = null;
  private readonly styleSync = new BasemapStyleSync(() => this.state);

  constructor(
    private readonly callbacks: MapSceneCallbacks = {},
    private readonly env: SceneEnv = defaultSceneEnv(),
  ) {}

  attach(target: SceneTarget, initialState: MapSceneState): void {
    this.dispose();
    this.map = target.map;
    this.overlay = target.overlay ?? null;
    this.deck = target.deck ?? null;
    this.state = { ...initialState };
    this.styleSync.attach(target.map, initialState);
    this.reconcileDeck();
  }

  update(patch: MapScenePatch): void {
    if (!this.map || !this.state) return;
    const prev = this.state;
    const prevOverlay = this.overlay;
    const prevDeck = this.deck;

    const { overlay, deck, ...statePatch } = patch;
    if (overlay !== undefined) this.overlay = overlay;
    if (deck !== undefined) this.deck = deck;
    this.state = { ...prev, ...statePatch };
    const next = this.state;

    this.styleSync.update(prev, next, statePatch);

    const deckIdentityChanged =
      next.run !== prev.run || this.overlay !== prevOverlay || this.deck !== prevDeck;
    const searchChanged = next.searching !== prev.searching;
    const redrawPropChanged =
      next.labelResult !== prev.labelResult ||
      next.scheme !== prev.scheme ||
      next.themedPrepared !== prev.themedPrepared ||
      next.ownFriendId !== prev.ownFriendId ||
      next.highlightedFriendId !== prev.highlightedFriendId ||
      next.pointLabel !== prev.pointLabel;

    if (deckIdentityChanged || searchChanged) {
      this.reconcileDeck();
    } else if (redrawPropChanged) {
      this.runPlayer?.draw();
    }
  }

  dispose(): void {
    this.stopWarmup?.();
    this.stopWarmup = null;
    this.stopSpread?.();
    this.stopSpread = null;
    this.runPlayer?.dispose();
    this.runPlayer = null;
    this.styleSync.dispose();
    this.map = null;
    this.overlay = null;
    this.deck = null;
    this.state = null;
    this.warmed = false;
  }

  private reconcileDeck(): void {
    const map = this.map;
    const overlay = this.overlay;
    const deck = this.deck;
    const state = this.state;
    if (!map || !state) return;

    const { run, searching } = state;

    // Tear down any run session whose run, overlay, or deck changed.
    if (
      this.runPlayer &&
      (this.runPlayer.run !== run || this.runPlayer.overlay !== overlay || this.runPlayer.deck !== deck)
    ) {
      this.runPlayer.dispose();
      this.runPlayer = null;
    }

    if (!overlay || !deck) {
      this.stopWarmup?.();
      this.stopWarmup = null;
      this.stopSpread?.();
      this.stopSpread = null;
      return;
    }

    if (run) {
      this.stopWarmup?.();
      this.stopWarmup = null;
      this.stopSpread?.();
      this.stopSpread = null;
      if (!this.runPlayer) {
        this.runPlayer = new RunSessionPlayer({
          map,
          overlay,
          deck,
          run,
          getState: () => this.state,
          callbacks: this.callbacks,
          env: this.env,
        });
      }
      return;
    }

    // No active run.
    if (searching) {
      this.stopWarmup?.();
      this.stopWarmup = null;
      if (!this.stopSpread) {
        this.stopSpread = this.startSpread(map, overlay, deck);
      }
      return;
    }

    // Idle: stop spread and clear overlay, then warm up shaders if not yet done.
    if (this.stopSpread) {
      this.stopSpread();
      this.stopSpread = null;
    } else {
      overlay.setProps({ layers: [] });
    }
    if (!this.stopWarmup && !this.warmed && !this.env.isLowGraphics()) {
      this.stopWarmup = this.startWarmup(overlay, deck);
    }
  }

  private startWarmup(overlay: SceneOverlay, deck: SceneDeck): () => void {
    const layers = deck.warmupLayers(true);
    let idx = 0;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idle: number | null = null;
    const schedule = (fn: () => void) => {
      // No forced timeout so WebGL shader compilation never stalls early user taps.
      if (this.env.requestIdleCallback) idle = this.env.requestIdleCallback(fn);
      else timer = this.env.setTimeout(fn, 250);
    };
    const step = () => {
      if (cancelled || !this.state || this.state.run) return;
      if (idx >= layers.length) {
        this.warmed = true;
        this.stopWarmup = null;
        overlay.setProps({ layers: [] });
        return;
      }
      overlay.setProps({ layers: [layers[idx++]!] });
      schedule(step);
    };
    timer = this.env.setTimeout(() => schedule(step), 600);
    return () => {
      cancelled = true;
      if (timer !== null) this.env.clearTimeout(timer);
      if (idle !== null && this.env.cancelIdleCallback) this.env.cancelIdleCallback(idle);
    };
  }

  private startSpread(map: SceneMap, overlay: SceneOverlay, deck: SceneDeck): () => void {
    if (this.env.isLowGraphics()) {
      overlay.setProps({ layers: [] });
      return () => {};
    }
    const paint = (elapsedMs: number) => {
      if (!this.state) return;
      const bounds = map.getBounds();
      overlay.setProps({
        layers: deck.spreadLayers(
          this.state.markers,
          elapsedMs,
          [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
          this.state.scheme,
        ),
      });
    };
    if (this.env.motionDuration(SPREAD_MS) <= 0) {
      paint(SPREAD_MS);
      return () => {
        overlay.setProps({ layers: [] });
      };
    }
    const started = this.env.now();
    const spreadPacer = new PaintPacer(LAYER_FRAME_MS, UI_UPDATE_MS);
    let frame = this.env.requestAnimationFrame(function tick(this: MapSceneController, now: number) {
      if (!this.env.isHidden() && spreadPacer.frame(now)) paint(now - started);
      frame = this.env.requestAnimationFrame(tick.bind(this));
    }.bind(this));
    return () => {
      this.env.cancelAnimationFrame(frame);
      overlay.setProps({ layers: [] });
    };
  }
}
