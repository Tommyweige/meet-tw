import { PaintPacer } from "../animation/paintPacer";
import { UI_UPDATE_MS } from "../animation/uiThrottle";
import { FrameWatch, LOW_TIER_SLOW_FRAME_MS, SLOW_FRAME_MS } from "./graphicsTier";
import type {
  MapSceneCallbacks,
  MapSceneState,
  SceneDeck,
  SceneEnv,
  SceneMap,
  SceneOverlay,
  SceneRun,
} from "./mapSceneController";
import { shouldAnnounceRouteDraw } from "./routeDraw";
import { meetingTitle, type LonLat } from "./routeGeometry";
import { TimeSlicePacer } from "./timeSlice";

/**
 * Search repaint interval while playing, before any back-off: about 30 fps on phones and desktops.
 * Phone runs are prepared lighter; a desktop that cannot keep up backs off towards UI_UPDATE_MS.
 */
export const LAYER_FRAME_MS = 1000 / 30 - 2;
const REVEAL_MS = 1500;
/** Exploration trees fade to settled opacity after results. */
const EXPLORE_FADE_MS = 400;

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

export interface RunSessionPlayerOptions {
  map: SceneMap;
  overlay: SceneOverlay;
  deck: SceneDeck;
  run: SceneRun;
  getState: () => MapSceneState | null;
  callbacks: MapSceneCallbacks;
  env: SceneEnv;
}

/**
 * Drives a single active run on deck.gl: paint pacing, time-slicing, frame watch,
 * route reveal, exploration fade, camera-move label throttling, and cleanup.
 */
export class RunSessionPlayer {
  readonly run: SceneRun;
  readonly overlay: SceneOverlay;
  readonly deck: SceneDeck;

  private readonly map: SceneMap;
  private readonly getState: () => MapSceneState | null;
  private readonly callbacks: MapSceneCallbacks;
  private readonly env: SceneEnv;

  private disposed = false;
  // Route draw-on progress: runs 0 -> 1 once the player finishes, back to 0 when it leaves finished.
  // When keepResultVisible is set (manual replay, FrameWatch bailout, reload), keep reveal at 1.
  private reveal: number;
  private revealStart: number | null = null;
  private exploreFade = 0;
  private exploreStart: number | null = null;
  private frame = 0;
  private exploreFrame = 0;
  private startFrame = 0;
  private moveFrame = 0;
  private routesFramed = false;
  private drawing = false;
  private wasPlaying: boolean;
  private slowFired = false;
  private lastLabelKey: string | null = null;

  private readonly pacer: PaintPacer;
  private readonly slicePacer: TimeSlicePacer | null;
  private readonly watch: FrameWatch;
  private readonly removeVisibility: () => void;
  private readonly unsubscribe: () => void;

  constructor(options: RunSessionPlayerOptions) {
    this.map = options.map;
    this.overlay = options.overlay;
    this.deck = options.deck;
    this.run = options.run;
    this.getState = options.getState;
    this.callbacks = options.callbacks;
    this.env = options.env;

    this.reveal = this.run.keepResultVisible ? 1 : 0;
    this.wasPlaying = this.run.player.status === "playing";
    this.pacer = new PaintPacer(LAYER_FRAME_MS, UI_UPDATE_MS);
    const initialSliced = this.getState()?.slicedRun ?? null;
    this.slicePacer = initialSliced ? new TimeSlicePacer(initialSliced.totalChunks) : null;
    this.watch = new FrameWatch(this.run.timeSliced ? LOW_TIER_SLOW_FRAME_MS : SLOW_FRAME_MS);

    this.removeVisibility = this.env.addVisibilityListener(() => this.watch.reset());
    this.map.on("move", this.onMove);

    if (this.run.player.status === "finished") {
      this.draw();
    } else if (this.run.keepResultVisible) {
      this.fitTo(this.run.result.region_bbox, 600);
      this.startFrame = this.env.requestAnimationFrame(() => {
        if (this.isStale()) return;
        this.draw();
      });
    } else {
      this.fitTo(this.run.result.region_bbox, 600);
      this.draw();
    }

    this.unsubscribe = this.run.player.subscribe(this.draw);
  }

  readonly draw = (): void => {
    if (this.isStale()) return;
    const { player, result, keepResultVisible } = this.run;
    const ms = keepResultVisible ? 0 : this.env.motionDuration(REVEAL_MS);
    if (player.status !== "finished") {
      this.cancelReveal();
    } else if (ms <= 0) {
      if (this.frame) this.env.cancelAnimationFrame(this.frame);
      this.frame = 0;
      const first = this.reveal === 0;
      this.reveal = 1;
      this.announce(false);
      if (first || (keepResultVisible && !this.routesFramed)) {
        this.routesFramed = true;
        this.callbacks.onFrameRoutes?.(result);
      }
    } else if (this.reveal < 1 && !this.frame) {
      this.announce(true);
      this.frame = this.env.requestAnimationFrame(this.tick);
      if (this.reveal === 0) this.callbacks.onFrameRoutes?.(result);
    }

    this.paintLayers(player.status === "finished" || player.status === "paused");

    if (player.status === "finished") {
      if (this.frame === 0 && this.exploreFrame === 0 && this.exploreFade < 1) {
        this.runExploreFade();
      }
    } else if (this.exploreFrame !== 0) {
      this.env.cancelAnimationFrame(this.exploreFrame);
      this.exploreFrame = 0;
    }
  };

  dispose(): void {
    this.disposed = true;
    if (this.startFrame) {
      this.env.cancelAnimationFrame(this.startFrame);
      this.startFrame = 0;
    }
    this.removeVisibility();
    this.unsubscribe();
    this.cancelReveal();
    if (this.exploreFrame) {
      this.env.cancelAnimationFrame(this.exploreFrame);
      this.exploreFrame = 0;
    }
    this.map.off("move", this.onMove);
    if (this.moveFrame) {
      this.env.cancelAnimationFrame(this.moveFrame);
      this.moveFrame = 0;
    }
  }

  private readonly projectToScreen = (p: LonLat): [number, number] => {
    const q = this.map.project(p);
    return q ? [q.x, q.y] : [0, 0];
  };

  private isStale(): boolean {
    const state = this.getState();
    if (this.disposed || !state) return true;
    const latest = this.callbacks.getCurrentRun ? this.callbacks.getCurrentRun() : state.run;
    return latest !== this.run;
  }

  private watchFrame(now: number): boolean {
    if (this.run.animated === false || this.slowFired) return this.slowFired;
    const slow = this.watch.frame(now, this.env.isHidden());
    if (slow !== null) {
      this.slowFired = true;
      this.callbacks.onSlowFrames?.(slow);
    }
    return this.slowFired;
  }

  private labelKeyNow(): string {
    const state = this.getState()!;
    const currentResult = state.labelResult ?? this.run.result;
    const pinTitle = state.pointLabel ? "" : (this.run.endLabel ?? meetingTitle(currentResult));
    const shown = this.deck.visibleLabels(
      this.projectToScreen,
      currentResult,
      pinTitle,
      true,
      this.deck.cachedRouteLabels(currentResult),
    );
    return [...shown].sort().join("|");
  }

  private updateExploreFade(now: number): void {
    if (this.run.player.status === "finished") {
      this.exploreStart ??= now;
      const fadeMs = this.env.motionDuration(EXPLORE_FADE_MS);
      this.exploreFade = fadeMs <= 0 ? 1 : Math.min(1, (now - this.exploreStart) / fadeMs);
    } else {
      this.exploreFade = 0;
      this.exploreStart = null;
    }
  }

  private paintLayers(force = false): void {
    if (this.isStale()) return;
    const state = this.getState()!;
    const { player, prepared, result } = this.run;
    const now = this.env.now();
    const playing = player.status === "playing";
    const justFinished = this.wasPlaying && player.status === "finished";
    this.wasPlaying = playing;

    if (playing || justFinished) {
      if (this.watchFrame(now)) return;
    }
    if (playing && !force && !this.pacer.frame(now)) return;
    if (force) this.pacer.painted(now);

    this.updateExploreFade(now);

    if (player.status === "finished" && this.reveal >= 1 && this.exploreFade >= 1) {
      this.lastLabelKey = this.labelKeyNow();
    } else {
      this.lastLabelKey = null;
    }

    const activeSliced = state.slicedRun;
    const activeChunks = this.slicePacer && activeSliced ? this.slicePacer.step(now) : undefined;
    this.overlay.setProps({
      layers: this.deck.buildLayers({
        run: state.themedPrepared ?? prepared,
        result: state.labelResult ?? result,
        stepOf: (id) => player.currentStep(id),
        finished: player.status === "finished",
        reveal: this.reveal,
        exploreFade: this.exploreFade,
        endLabel: state.pointLabel ? "" : this.run.endLabel,
        project: this.projectToScreen,
        scheme: state.scheme,
        showResult: player.status === "finished" || Boolean(this.run.keepResultVisible),
        ownFriendId: state.ownFriendId,
        highlightedFriendId: state.highlightedFriendId,
        ...(activeSliced && activeChunks !== undefined ? { sliced: { run: activeSliced, activeChunks } } : {}),
        hideSettledTrees: true,
        hideRoads: true,
      }),
    });
  }

  private readonly onMove = (): void => {
    if (this.moveFrame) return;
    this.moveFrame = this.env.requestAnimationFrame(() => {
      this.moveFrame = 0;
      if (this.isStale()) return;
      if (this.run.player.status === "playing") return;
      if (
        this.run.player.status === "finished" &&
        this.reveal >= 1 &&
        this.exploreFade >= 1 &&
        this.lastLabelKey !== null
      ) {
        if (this.labelKeyNow() === this.lastLabelKey) return;
      }
      this.paintLayers(false);
    });
  };

  private announce(next: boolean): void {
    if (this.drawing === next) return;
    this.drawing = next;
    this.callbacks.onDrawingRoutes?.(next);
  }

  private readonly tick = (now: number): void => {
    if (this.isStale()) return;
    this.watchFrame(now);
    this.revealStart ??= now;
    const ms = this.env.motionDuration(REVEAL_MS);
    this.reveal = ms <= 0 ? 1 : easeOutCubic(Math.min(1, (now - this.revealStart) / ms));
    this.announce(shouldAnnounceRouteDraw(true, this.reveal, ms));
    this.paintLayers(true);
    const fadeDone = this.env.motionDuration(EXPLORE_FADE_MS) <= 0 || this.exploreFade >= 1;
    this.frame = !this.isStale() && (this.reveal < 1 || !fadeDone) ? this.env.requestAnimationFrame(this.tick) : 0;
  };

  private cancelReveal(): void {
    if (this.frame) this.env.cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.revealStart = null;
    this.reveal = this.run.keepResultVisible ? 1 : 0;
    this.exploreFade = 0;
    this.exploreStart = null;
    this.lastLabelKey = null;
    this.announce(false);
  }

  private fitTo([minLon, minLat, maxLon, maxLat]: [number, number, number, number], duration: number): void {
    const padding = this.getState()?.fitPadding ?? { top: 40, bottom: 40, left: 40, right: 40 };
    this.map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      { padding, maxZoom: 14, duration: this.env.motionDuration(duration) },
    );
  }

  private readonly runExploreFade = (): void => {
    if (this.isStale()) {
      this.exploreFrame = 0;
      return;
    }
    if (this.run.player.status !== "finished" || this.frame !== 0) {
      this.exploreFrame = 0;
      return;
    }
    this.paintLayers(true);
    const now = this.env.now();
    this.exploreStart ??= now;
    const fadeMs = this.env.motionDuration(EXPLORE_FADE_MS);
    const done = fadeMs <= 0 || now - this.exploreStart >= fadeMs;
    this.exploreFrame = !this.isStale() && !done ? this.env.requestAnimationFrame(this.runExploreFade) : 0;
  };
}
