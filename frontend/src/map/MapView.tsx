import { Info, Layers, Minus, Plus, Scan } from "lucide-react";
import { maplibregl } from "./maplibreSetup";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import { APP_VERSION } from "../changelog";
import type { Player } from "../animation/player";
import type { Friend } from "../components/friends";
import type { MetroRoute, SolveOk, ViewBox } from "../types/api";
import {
  INITIAL_CAMERA_MEMORY,
  boundsOf,
  planCamera,
  type CameraEvent,
  type CameraMemory,
  type CameraMove,
  type LngLat,
} from "./camera";
import { FriendMarkers } from "./friendMarkers";
import { googleMapsIcon } from "./googleMapsIcon";
import type { PreparedRun } from "./prepare";
import { motionDuration } from "./motion";
import { routeBounds } from "./routeGeometry";
import {
  BASE_GROUPS,
  loadChoice,
  saveChoice,
  type BaseGroup,
  type BaseLayerChoice,
} from "./baseLayers";
import "./mapLayers.css";
import { TAIWAN_ISLAND } from "./island";
import { baseStyleUrl } from "./style";
import { recolorPreparedRun } from "./prepare";
import { useColorScheme, useThemePreference, type ThemePreference } from "../theme";
import { markDismissTap, isDismissTap } from "./dismissGuard";
import { lowGraphics, type SlowFrames } from "./graphicsTier";
import { slicePreparedRun } from "./timeSlice";
import { MapSceneController, type SceneMap } from "./mapSceneController";

export interface MapRun {
  result: SolveOk;
  prepared: PreparedRun;
  player: Player;
  /** Title on the meeting pin; undefined shows meetingTitle(result). */
  endLabel?: string;
  /** False for a result without its search animation (no GPU, or frames were too slow). */
  animated?: boolean;
  /** Keep the solved routes, pin, and panel visible throughout (manual replay, bailout, reload). */
  keepResultVisible?: boolean;
  /** Split search geometry into small chunks activated within a per-frame budget. */
  timeSliced?: boolean;
}

interface Props {
  /** Draggable markers to show (friends, or the destination and the people leaving from it). */
  markers: Friend[];
  run: MapRun | null;
  onMapClick: (lng: number, lat: number) => void;
  onMoveMarker: (id: string, lng: number, lat: number) => void;
  /** Final drop after a drag; when set this runs instead of onMoveMarker on dragend. */
  onPlaceMarker?: (id: string, lng: number, lat: number) => void;
  /** A drag ended outside Taiwan island and was put back. */
  onOffIsland?: () => void;
  /** Padding for fitting a run's region, so overlapping UI (sheet, card) doesn't hide it. */
  fitPadding?: FitPadding;
  /** Result whose names label the routes (e.g. after a rename); defaults to run.result. */
  labelResult?: SolveOk;
  /** Current user's friend id (room mode), kept highlighted in spotlight mode (> 10 friends). */
  ownFriendId?: string | null;
  /** Friend hovered/selected in the inspector, highlighted on the map in spotlight mode. */
  highlightedFriendId?: string | null;
  /** Fired when the pointer enters or leaves a friend marker pin on the map. */
  onHoverMarker?: (id: string | null) => void;
  /** Fired when a user right-clicks (desktop) or long-presses (mobile) a friend pin. */
  onMarkerMenu?: (id: string, pos: { x: number; y: number }) => void;
  /** Unread changelog version badge dot on the map info button. */
  hasUnreadUpdate?: boolean;
  /** Opens the changelog dialog from the map info popover. */
  onOpenChangelog?: () => void;
  /** Opens the flippable onboarding walkthrough cards from the map info popover. */
  onOpenOnboarding?: () => void;
  /** Plans a camera move whenever `seq` changes. */
  camera?: CameraRequest | null;
  /** A map click waiting for confirmation; shows a popup there. */
  pending?: { lng: number; lat: number } | null;
  /** Button text in that popup, e.g. 「在這裡加人」. */
  pendingLabel?: string;
  onConfirmPending?: () => void;
  onCancelPending?: () => void;
  /** Filled with a reader of the visible bounds once the map exists; cleared on cleanup. */
  viewboxRef?: MutableRefObject<(() => ViewBox | null) | null>;
  /** Reasons a marker cannot be used, keyed by friend id. */
  markerWarnings?: Record<string, string>;
  /** Friend ids that stay visible but cannot be dragged. Omit when every pin is yours. */
  lockedFriendIds?: ReadonlySet<string>;
  /** 捷運 routes. Empty until they load; the layer toggle still shows. */
  metroRoutes?: MetroRoute[];
  /** True while a finished search is still drawing its routes. */
  onDrawingRoutes?: (drawing: boolean) => void;
  /** True while the route is still being computed. The search spreads across the view. */
  searching?: boolean;
  /** Frames of the search animation came too slowly to keep drawing it. */
  onSlowFrames?: (kind: SlowFrames) => void;
  /** 縣市, 區, and road of the selected point. A click opens Google Maps at its coordinates. */
  pointLabel?: { text: string; href: string; lon: number; lat: number } | null;
  /**
   * When set, the layers button and its menu render into this element.
   * Otherwise they sit inline in the map capsule.
   */
  layersHost?: HTMLElement | null;
  /**
   * When set, the whole control capsule renders into this element
   * instead of sitting on the map. Phone uses this for the … menu.
   */
  controlsHost?: HTMLElement | null;
}

export interface CameraRequest {
  event: "search-pick" | "search-fly" | "tab-switched" | "compute-started" | "room-entered";
  seq: number;
  /** Fly here immediately when ``event`` is ``search-fly``. */
  center?: [number, number];
}

export interface FitPadding {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const DEFAULT_FIT_PADDING: FitPadding = { top: 40, bottom: 40, left: 40, right: 40 };

function markerPoints(markers: Friend[]): LngLat[] {
  return markers.map((marker): LngLat => [marker.lng, marker.lat]);
}

/** Runs one camera move. A `none` move changes nothing. */
function executeMove(map: maplibregl.Map, move: CameraMove, base: FitPadding): void {
  if (move.kind === "none") return;
  if (move.kind === "center") {
    // Offset (not padding, which MapLibre keeps and adds to later fits) centres the point in the
    // part of the map the panel or sheet does not cover.
    const offset: [number, number] = [(base.left - base.right) / 2, (base.top - base.bottom) / 2];
    map.easeTo({ center: move.center, zoom: move.zoom, duration: motionDuration(move.duration), offset });
    return;
  }
  map.fitBounds(move.bounds, {
    padding: { ...base, top: base.top + move.extraTop },
    maxZoom: move.maxZoom,
    duration: motionDuration(move.duration),
  });
}

/** Plans `event`, stores the returned memory, then runs the move. */
function planAndRun(
  map: maplibregl.Map,
  memoryRef: MutableRefObject<CameraMemory>,
  event: CameraEvent,
  markers: Friend[],
  base: FitPadding,
): void {
  const planned = planCamera(memoryRef.current, event, { points: markerPoints(markers), zoom: map.getZoom() });
  memoryRef.current = planned.memory;
  executeMove(map, planned.move, base);
}

/** Value key for fit padding. App builds a new padding object on every render. */
function paddingKey(padding: FitPadding | undefined): string {
  if (!padding) return "";
  return `${padding.top},${padding.bottom},${padding.left},${padding.right}`;
}

/**
 * Canvas resolution cap. Phones report 3; at 3 the map and search canvases are 2.25x the
 * pixels of 2 for thin lines that look the same.
 */
function maxPixelRatio(): number {
  const cap = lowGraphics() ? 1.5 : 2;
  return Math.min(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1, cap);
}

/** deck.gl overlay resolution: cap at 1.5 on phones (44% fewer pixels shaded than 2, same visual line weight). */
function deckPixelRatio(): number {
  if (typeof window === "undefined") return 1;
  const dpr = window.devicePixelRatio || 1;
  const cap = window.innerWidth < 768 ? 1.5 : 2;
  return Math.min(dpr, cap);
}

/** Zoom-button ease, matching MapLibre's default ease. */
const ZOOM_MS = 500;
/** Locate re-fit. Shorter than a search-pick frame. */
const LOCATE_MS = 600;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Visible bounds as [west, south, east, north], or null when the map is gone or the clamped box is empty. */
function currentViewbox(map: maplibregl.Map | null): ViewBox | null {
  if (!map) return null;
  const bounds = map.getBounds();
  const west = clamp(bounds.getWest(), TAIWAN_ISLAND.minLng, TAIWAN_ISLAND.maxLng);
  const south = clamp(bounds.getSouth(), TAIWAN_ISLAND.minLat, TAIWAN_ISLAND.maxLat);
  const east = clamp(bounds.getEast(), TAIWAN_ISLAND.minLng, TAIWAN_ISLAND.maxLng);
  const north = clamp(bounds.getNorth(), TAIWAN_ISLAND.minLat, TAIWAN_ISLAND.maxLat);
  if (west >= east || south >= north) return null;
  return [west, south, east, north];
}

export default function MapView({
  markers,
  run,
  onMapClick,
  onMoveMarker,
  onPlaceMarker,
  onOffIsland,
  fitPadding,
  labelResult,
  ownFriendId = null,
  highlightedFriendId = null,
  onHoverMarker,
  onMarkerMenu,
  hasUnreadUpdate = false,
  onOpenChangelog,
  onOpenOnboarding,
  camera,
  pending,
  pendingLabel,
  onConfirmPending,
  onCancelPending,
  viewboxRef,
  markerWarnings,
  lockedFriendIds,
  layersHost = null,
  controlsHost = null,
  metroRoutes = [],
  onDrawingRoutes,
  searching = false,
  pointLabel = null,
  onSlowFrames,
}: Props) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const sceneRef = useRef<MapSceneController | null>(null);
  const markersRef = useRef<FriendMarkers | null>(null);
  const pendingPopupRef = useRef<maplibregl.Popup | null>(null);
  const clickRef = useRef(onMapClick);
  clickRef.current = onMapClick;
  const placeRef = useRef(onPlaceMarker);
  placeRef.current = onPlaceMarker;
  const refuseRef = useRef(onOffIsland);
  refuseRef.current = onOffIsland;
  const lastClickRef = useRef<{ ms: number; x: number; y: number } | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const confirmRef = useRef(onConfirmPending);
  confirmRef.current = onConfirmPending;
  const cancelRef = useRef(onCancelPending);
  cancelRef.current = onCancelPending;
  /** Set while a close is caused by confirm or by `pending` becoming null, so that close does not cancel. */
  const ignoreCloseRef = useRef(false);
  // Read when a move is fitted. Padding changes are compared by value below.
  const fitPaddingRef = useRef(fitPadding);
  fitPaddingRef.current = fitPadding;
  const memoryRef = useRef<CameraMemory>(INITIAL_CAMERA_MEMORY);
  const markersDataRef = useRef(markers);
  markersDataRef.current = markers;
  const runDataRef = useRef(run);
  runDataRef.current = run;
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const onDrawingRef = useRef(onDrawingRoutes);
  onDrawingRef.current = onDrawingRoutes;
  const onSlowRef = useRef(onSlowFrames);
  onSlowRef.current = onSlowFrames;
  const pointMarkerRef = useRef<maplibregl.Marker | null>(null);
  const pointTextRef = useRef<HTMLSpanElement | null>(null);
  const pulseMarkerRef = useRef<maplibregl.Marker | null>(null);
  const pointLabelText = pointLabel?.text;
  const pointLabelHref = pointLabel?.href;
  const pointLabelLon = pointLabel?.lon;
  const pointLabelLat = pointLabel?.lat;
  const stablePointLabel = useMemo(
    () =>
      pointLabelText !== undefined &&
      pointLabelHref !== undefined &&
      pointLabelLon !== undefined &&
      pointLabelLat !== undefined
        ? { text: pointLabelText, href: pointLabelHref, lon: pointLabelLon, lat: pointLabelLat }
        : null,
    [pointLabelText, pointLabelHref, pointLabelLon, pointLabelLat],
  );
  const paddingKeySeen = useRef<string | null>(null);
  const paddingNow = paddingKey(fitPadding);
  const onHoverMarkerRef = useRef(onHoverMarker);
  onHoverMarkerRef.current = onHoverMarker;
  const onMarkerMenuRef = useRef(onMarkerMenu);
  onMarkerMenuRef.current = onMarkerMenu;
  const scheme = useColorScheme();
  const themedPrepared = useMemo(() => (run ? recolorPreparedRun(run.prepared, scheme) : null), [run, scheme]);
  const slicedRun = useMemo(
    () => (run?.timeSliced && themedPrepared ? slicePreparedRun(themedPrepared) : null),
    [run?.timeSliced, themedPrepared],
  );
  const [choice, setChoice] = useState<BaseLayerChoice>(() => loadChoice());
  const [mapLoaded, setMapLoaded] = useState(false);
  const [attribOpen, setAttribOpen] = useState(false);
  const [zoomStop, setZoomStop] = useState({ min: false, max: false });
  const attribRootRef = useRef<HTMLDivElement>(null);
  const attribBodyRef = useRef<HTMLDivElement>(null);
  const attribNodeRef = useRef<HTMLElement | null>(null);

  // Create the map once and attach the imperative scene controller.
  useEffect(() => {
    if (!container.current) return;
    ignoreCloseRef.current = false;
    let alive = true;
    const wideDesktop = typeof window !== "undefined" && window.innerWidth > 960;
    const compactPhone = typeof window !== "undefined" && window.innerWidth < 768;
    const map = new maplibregl.Map({
      container: container.current,
      style: baseStyleUrl(scheme),
      center: wideDesktop ? [121.62, 23.78] : [120.98, 23.18],
      zoom: wideDesktop ? 7.25 : 6.75,
      attributionControl: false,
      pixelRatio: maxPixelRatio(),
      doubleClickZoom: false,
      fadeDuration: compactPhone ? 80 : 120,
      maxTileCacheSize: compactPhone ? 36 : 96,
      maxTileCacheZoomLevels: 4,
      refreshExpiredTiles: false,
      collectResourceTiming: false,
    });
    const scene = new MapSceneController({
      onDrawingRoutes: (drawing) => onDrawingRef.current?.(drawing),
      onSlowFrames: (kind) => onSlowRef.current?.(kind),
      onFrameRoutes: (result) => {
        const activeMap = mapRef.current;
        if (!activeMap) return;
        // The search covered the whole region; the result is the routes, so frame those as they draw on.
        planAndRun(
          activeMap,
          memoryRef,
          { type: "result-ready", bounds: routeBounds(result) },
          markersDataRef.current,
          fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
        );
      },
      getCurrentRun: () => runDataRef.current,
    });
    scene.attach(
      { map: map as unknown as SceneMap },
      {
        run: runDataRef.current,
        themedPrepared,
        slicedRun,
        labelResult,
        pointLabel: stablePointLabel,
        ownFriendId,
        highlightedFriendId,
        fitPadding: fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
        markers: markersDataRef.current,
        scheme,
        choice,
        metroRoutes,
        searching,
      },
    );
    sceneRef.current = scene;
    map.on("load", () => {
      if (alive) setMapLoaded(true);
    });
    // The basemap names a few sprites it does not ship (e.g. circle-11): a blank one ends the warning.
    map.on("styleimagemissing", (event: { id: string }) => {
      if (map.hasImage(event.id)) return;
      map.addImage(event.id, { width: 1, height: 1, data: new Uint8Array(4) });
    });
    const syncZoom = () => {
      const min = map.getZoom() <= map.getMinZoom();
      const max = map.getZoom() >= map.getMaxZoom();
      setZoomStop((prev) => (prev.min === min && prev.max === max ? prev : { min, max }));
    };
    map.on("zoom", syncZoom);
    syncZoom();
    // Pins that share a spot fan out by screen distance, so re-check when the zoom settles.
    map.on("zoomend", () => markersRef.current?.spread());
    // Text links only. The capsule's own button folds and opens them.
    map.addControl(new maplibregl.AttributionControl({ compact: false }));
    const attrib = map.getContainer().querySelector(".maplibregl-ctrl-attrib");
    if (attrib instanceof HTMLElement) {
      attribNodeRef.current = attrib;
      const attribToggle = attrib.querySelector(".maplibregl-ctrl-attrib-button");
      attribToggle?.setAttribute("hidden", "");
      attribToggle?.setAttribute("aria-hidden", "true");
      if (attribBodyRef.current && attrib.parentElement !== attribBodyRef.current) {
        attribBodyRef.current.appendChild(attrib);
      }
    }
    const pendingPopup = new maplibregl.Popup({ closeButton: true, closeOnClick: false, offset: 12 });
    pendingPopup.on("close", () => {
      if (ignoreCloseRef.current) return;
      cancelRef.current?.();
    });
    // deck.gl loads after the map: placing friends does not need it.
    void import("./deckRuntime").then((rt) => {
      if (!alive) return;
      const overlay = new rt.MapLibreOverlay({
        interleaved: false,
        useDevicePixels: deckPixelRatio(),
        layers: [],
      });
      map.addControl(overlay);
      sceneRef.current?.update({ overlay, deck: rt });
    });
    map.on("click", (e: maplibregl.MapMouseEvent) => {
      if (pendingRef.current != null) {
        cancelRef.current?.();
        return;
      }
      if (isDismissTap()) return;
      const now = performance.now();
      const prev = lastClickRef.current;
      lastClickRef.current = { ms: now, x: e.point.x, y: e.point.y };
      // Ignore the second click of a fast double-click so it never drops two stacked pins.
      if (prev && now - prev.ms < 350 && Math.hypot(e.point.x - prev.x, e.point.y - prev.y) < 24) {
        return;
      }
      clickRef.current(e.lngLat.lng, e.lngLat.lat);
    });
    // Programmatic moves have no originalEvent, so only a person's pan or zoom counts.
    map.on("movestart", (event) => {
      if (!event.originalEvent) return;
      planAndRun(
        map,
        memoryRef,
        { type: "user-moved-map" },
        markersDataRef.current,
        fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
      );
    });
    mapRef.current = map;
    pendingPopupRef.current = pendingPopup;
    markersRef.current = new FriendMarkers(
      map,
      onMoveMarker,
      () => refuseRef.current?.(),
      (id, lng, lat) => placeRef.current?.(id, lng, lat),
      (id) => onHoverMarkerRef.current?.(id),
      (id, pos) => onMarkerMenuRef.current?.(id, pos),
    );
    if (viewboxRef) viewboxRef.current = () => currentViewbox(mapRef.current);
    return () => {
      alive = false;
      if (viewboxRef) viewboxRef.current = null;
      ignoreCloseRef.current = true;
      sceneRef.current?.dispose();
      sceneRef.current = null;
      pointMarkerRef.current?.remove();
      pointMarkerRef.current = null;
      pointTextRef.current = null;
      pulseMarkerRef.current?.remove();
      pulseMarkerRef.current = null;
      markersRef.current?.destroy();
      markersRef.current = null;
      pendingPopupRef.current = null;
      mapRef.current = null;
      map.off("zoom", syncZoom);
      map.remove();
    };
    // Created once; onMoveMarker is kept current by the effect below and scene state by scene.update().
    // eslint-disable-next-line react-hooks/exhaustive-deps -- map is created once; updates flow through scene.update() and marker handlers
  }, []);

  // Confirmation popup for a click that is waiting. A close from confirm or from `pending` clearing does not cancel.
  useEffect(() => {
    const map = mapRef.current;
    const popup = pendingPopupRef.current;
    if (!map || !popup) return;
    if (pending == null) {
      if (popup.isOpen()) {
        ignoreCloseRef.current = true;
        popup.remove();
      }
      ignoreCloseRef.current = false;
      return;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "primary";
    button.textContent = pendingLabel ?? "";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      ignoreCloseRef.current = true;
      confirmRef.current?.();
    });
    popup.setLngLat([pending.lng, pending.lat]).setDOMContent(button);
    if (!popup.isOpen()) popup.addTo(map);
  }, [pending, pendingLabel]);

  // 縣市, 區, and the road, sitting on that point. The pin marks it as a Google Maps link.
  // Reuse the existing DOM markers via setLngLat() and in-place content updates to avoid churn.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !stablePointLabel) {
      pointMarkerRef.current?.remove();
      pointMarkerRef.current = null;
      pointTextRef.current = null;
      pulseMarkerRef.current?.remove();
      pulseMarkerRef.current = null;
      return;
    }
    let marker = pointMarkerRef.current;
    let text = pointTextRef.current;
    if (!marker || !text) {
      const link = document.createElement("a");
      link.className = "map-point-label";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      text = document.createElement("span");
      link.append(googleMapsIcon(), text);
      link.title = "在 Google 地圖開啟";
      link.addEventListener("pointerdown", (event) => event.stopPropagation());
      link.addEventListener("mousedown", (event) => event.stopPropagation());
      link.addEventListener("click", (event) => event.stopPropagation());
      marker = new maplibregl.Marker({ element: link, anchor: "bottom", offset: [0, -40] })
        .setLngLat([stablePointLabel.lon, stablePointLabel.lat])
        .addTo(map);
      pointMarkerRef.current = marker;
      pointTextRef.current = text;
    } else {
      marker.setLngLat([stablePointLabel.lon, stablePointLabel.lat]);
    }
    const link = marker.getElement() as HTMLAnchorElement;
    if (link.getAttribute("href") !== stablePointLabel.href) {
      link.href = stablePointLabel.href;
    }
    const ariaLabel = `${stablePointLabel.text}，Google 地圖`;
    if (link.getAttribute("aria-label") !== ariaLabel) {
      link.setAttribute("aria-label", ariaLabel);
    }
    if (text.dataset.labelText !== stablePointLabel.text) {
      text.dataset.labelText = stablePointLabel.text;
      const parts = stablePointLabel.text.split(" ");
      if (parts.length > 1) {
        const main = document.createElement("strong");
        main.textContent = parts[0] ?? "";
        const sub = document.createElement("span");
        sub.className = "map-point-label__sub";
        sub.textContent = ` · ${parts.slice(1).join(" ")}`;
        text.replaceChildren(main, sub);
      } else {
        text.textContent = stablePointLabel.text;
      }
    }
    if (!pulseMarkerRef.current) {
      const pulseEl = document.createElement("div");
      pulseEl.className = "meeting-pulse-ring";
      pulseEl.setAttribute("aria-hidden", "true");
      pulseMarkerRef.current = new maplibregl.Marker({ element: pulseEl, anchor: "center" })
        .setLngLat([stablePointLabel.lon, stablePointLabel.lat])
        .addTo(map);
    } else {
      pulseMarkerRef.current.setLngLat([stablePointLabel.lon, stablePointLabel.lat]);
    }
  }, [stablePointLabel]);

  // Escape cancels only while a confirmation is open.
  useEffect(() => {
    if (pending == null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      cancelRef.current?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending]);

  // Plan when seq changes. Markers and the run are read from refs so only seq retriggers.
  useEffect(() => {
    const map = mapRef.current;
    const request = cameraRef.current;
    if (!map || !request) return;
    // A tab that already has a run is framed by the run effect.
    if (request.event === "tab-switched" && runDataRef.current) return;
    if (request.event === "search-fly" && request.center !== undefined) {
      const offset: [number, number] = [
        ((fitPaddingRef.current ?? DEFAULT_FIT_PADDING).left -
          (fitPaddingRef.current ?? DEFAULT_FIT_PADDING).right) /
          2,
        ((fitPaddingRef.current ?? DEFAULT_FIT_PADDING).top -
          (fitPaddingRef.current ?? DEFAULT_FIT_PADDING).bottom) /
          2,
      ];
      map.easeTo({
        center: request.center,
        zoom: Math.max(map.getZoom(), 13),
        duration: motionDuration(800),
        offset,
      });
      return;
    }
    const event: CameraEvent =
      request.event === "search-pick"
        ? { type: "point-added", source: "search" }
        : request.event === "compute-started"
          ? { type: "compute-started" }
          : request.event === "room-entered"
            ? { type: "room-entered" }
            : { type: "tab-switched" };
    planAndRun(
      map,
      memoryRef,
      event,
      markersDataRef.current,
      fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
    );
  }, [camera?.seq]);

  // Replay the last automatic move when the map resizes or the fit-padding numbers change.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        planAndRun(
          map,
          memoryRef,
          { type: "viewport-resized" },
          markersDataRef.current,
          fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
        );
      }, 250);
    };
    map.on("resize", schedule);
    if (paddingKeySeen.current !== null && paddingKeySeen.current !== paddingNow) schedule();
    paddingKeySeen.current = paddingNow;
    return () => {
      window.clearTimeout(timer);
      map.off("resize", schedule);
    };
  }, [paddingNow]);

  // Close attribution popover on outside tap or Escape.
  useEffect(() => {
    if (!attribOpen) return;
    const onDown = (event: globalThis.PointerEvent) => {
      if (attribRootRef.current?.contains(event.target as Node)) return;
      markDismissTap();
      setAttribOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAttribOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [attribOpen]);

  // Remember the base-layer choice.
  useEffect(() => {
    saveChoice(choice);
  }, [choice]);

  // Resize when chrome panels grow or shrink, only when dimensions actually changed.
  useEffect(() => {
    const el = container.current;
    const map = mapRef.current;
    if (!el || !map) return;
    if (typeof ResizeObserver === "undefined") {
      map.resize?.();
      return;
    }
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    let raf = 0;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const w = rect ? Math.round(rect.width) : el.clientWidth;
      const h = rect ? Math.round(rect.height) : el.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      raf ||= requestAnimationFrame(() => {
        raf = 0;
        map.resize?.();
      });
    });
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    markersRef.current?.setMoveHandler(onMoveMarker);
    markersRef.current?.setPlaceHandler(onPlaceMarker ?? null);
    markersRef.current?.setRefuseHandler(() => onOffIsland?.());
    markersRef.current?.setHoverHandler((id) => onHoverMarkerRef.current?.(id));
    markersRef.current?.setMenuHandler((id, pos) => onMarkerMenuRef.current?.(id, pos));
  }, [onMoveMarker, onPlaceMarker, onOffIsland]);

  useEffect(() => {
    markersRef.current?.setHighlighted(highlightedFriendId ?? null);
  }, [highlightedFriendId]);

  useEffect(() => {
    markersRef.current?.sync(markers, markerWarnings ?? {}, lockedFriendIds);
  }, [markers, markerWarnings, lockedFriendIds]);

  useEffect(() => {
    const meetingPt = run?.result?.meeting
      ? ([run.result.meeting.lon, run.result.meeting.lat] as [number, number])
      : null;
    const pt: [number, number] | null = meetingPt ?? (stablePointLabel ? [stablePointLabel.lon, stablePointLabel.lat] : null);
    markersRef.current?.setAvoidPoint(pt);
  }, [run, stablePointLabel]);

  // Push declarative scene props into the imperative MapSceneController.
  useEffect(() => {
    sceneRef.current?.update({
      run,
      themedPrepared,
      slicedRun,
      labelResult,
      pointLabel: stablePointLabel,
      ownFriendId,
      highlightedFriendId,
      fitPadding: fitPadding ?? DEFAULT_FIT_PADDING,
      markers,
      scheme,
      choice,
      metroRoutes,
      searching,
    });
  }, [
    run,
    themedPrepared,
    slicedRun,
    labelResult,
    stablePointLabel,
    ownFriendId,
    highlightedFriendId,
    fitPadding,
    markers,
    scheme,
    choice,
    metroRoutes,
    searching,
  ]);

  // The phone menu portals the capsule into another node, so park the attribution there again.
  useLayoutEffect(() => {
    const node = attribNodeRef.current;
    const body = attribBodyRef.current;
    if (node && body && node.parentElement !== body) body.appendChild(node);
  });

  const layers = (
    <BaseLayerControl
      choice={choice}
      hosted={layersHost != null}
      labeled={controlsHost != null}
      onToggle={(key, on) => setChoice((c) => ({ ...c, [key]: on }))}
    />
  );
  const locate = () => {
    const map = mapRef.current;
    if (!map || markers.length === 0) return;
    map.fitBounds(boundsOf(markerPoints(markers)), {
      padding: fitPaddingRef.current ?? DEFAULT_FIT_PADDING,
      maxZoom: 14,
      duration: motionDuration(LOCATE_MS),
    });
  };

  const menu = controlsHost != null;
  const capsule = (
    <div className={menu ? "map-capsule map-capsule--menu" : "map-capsule"}>
        <button
          type="button"
          aria-label="放大"
          title="放大"
          disabled={zoomStop.max}
          onClick={() => mapRef.current?.zoomIn({ duration: motionDuration(ZOOM_MS) })}
        >
          <Plus aria-hidden />
          {menu && (
            <span className="map-capsule__label" aria-hidden="true">
              放大
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label="縮小"
          title="縮小"
          disabled={zoomStop.min}
          onClick={() => mapRef.current?.zoomOut({ duration: motionDuration(ZOOM_MS) })}
        >
          <Minus aria-hidden />
          {menu && (
            <span className="map-capsule__label" aria-hidden="true">
              縮小
            </span>
          )}
        </button>
        {layersHost ? createPortal(layers, layersHost) : layers}
        <button type="button" aria-label="對準標記" title="對準標記" disabled={markers.length === 0} onClick={locate}>
          <Scan aria-hidden />
          {menu && (
            <span className="map-capsule__label" aria-hidden="true">
              對準標記
            </span>
          )}
        </button>
        <div className="map-attrib" ref={attribRootRef}>
          <button
            type="button"
            className="map-capsule__info"
            aria-label="地圖出處"
            title="地圖出處"
            aria-expanded={attribOpen}
            aria-controls="map-attribution"
            onClick={() => setAttribOpen((open) => !open)}
          >
            <Info aria-hidden />
            {hasUnreadUpdate && <span className="map-info-dot" aria-hidden />}
            {menu && (
              <span className="map-capsule__label" aria-hidden="true">
                地圖出處
              </span>
            )}
          </button>
          <div id="map-attribution" className="map-attrib__body" hidden={!attribOpen}>
            <div ref={attribBodyRef} />
            <p className="map-attrib__author">
              網站製作 ·{" "}
              <a
                href="https://tommypan.com/?utm_source=yuenajian&utm_medium=map_info"
                target="_blank"
                rel="noopener"
              >
                Tommy Pan ↗
              </a>
            </p>
            <div className="map-attrib__version">
              <span>約哪見 v{APP_VERSION}</span>
              <span className="map-attrib__links">
                {onOpenOnboarding && (
                  <button
                    type="button"
                    className="map-attrib__changelog"
                    onClick={() => {
                      setAttribOpen(false);
                      onOpenOnboarding();
                    }}
                  >
                    使用說明
                  </button>
                )}
                {onOpenChangelog && (
                  <button
                    type="button"
                    className="map-attrib__changelog"
                    onClick={() => {
                      setAttribOpen(false);
                      onOpenChangelog();
                    }}
                  >
                    更新紀錄
                  </button>
                )}
                <a
                  className="map-attrib__changelog"
                  href="https://forms.gle/UAqCehRz3uKode969"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  問題回報 ↗
                </a>
              </span>
            </div>
          </div>
        </div>
      </div>
  );

  return (
    <div className="map-wrap">
      <div ref={container} className="map" />
      {!mapLoaded && (
        <p className="map-loading" role="status">
          地圖載入中…
        </p>
      )}
      {controlsHost ? createPortal(capsule, controlsHost) : capsule}
    </div>
  );
}

/** Layers button with a checklist of base-map layer groups. */
function BaseLayerControl({
  choice,
  hosted,
  labeled = false,
  onToggle,
}: {
  choice: BaseLayerChoice;
  hosted: boolean;
  labeled?: boolean;
  onToggle: (key: BaseGroup | "metroStationNames", on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [themePref, setThemePref] = useThemePreference();
  const root = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Close on a press anywhere outside the control or on Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) {
        markDismissTap();
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className={hosted ? "map-layers map-layers--hosted" : "map-layers"}>
      <button
        ref={buttonRef}
        type="button"
        className="map-layers__button"
        aria-expanded={open}
        aria-controls="map-layers-panel"
        aria-label="地圖圖層"
        title="地圖圖層"
        onClick={() => setOpen((o) => !o)}
      >
        <Layers aria-hidden />
        {labeled && (
          <span className="map-capsule__label" aria-hidden="true">
            地圖圖層
          </span>
        )}
      </button>
      {open && (
        <div id="map-layers-panel" className="map-layers__panel" role="group" aria-label="底圖圖層">
          <div className="map-layers__theme-row">
            <span className="map-layers__theme-label">外觀主題</span>
            <div className="map-layers__theme-seg" role="group" aria-label="外觀主題">
              {(
                [
                  { id: "light", label: "淺色" },
                  { id: "dark", label: "深色" },
                  { id: "system", label: "自動" },
                ] as { id: ThemePreference; label: string }[]
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={themePref === item.id}
                  onClick={() => setThemePref(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          {BASE_GROUPS.filter((g) => g.key !== "metro").map((g) => (
            <label key={g.key} className="map-layers__item">
              <input type="checkbox" checked={choice[g.key]} onChange={(e) => onToggle(g.key, e.target.checked)} />
              {g.label}
            </label>
          ))}
          <div className="map-layers__nest">
            <label className="map-layers__item">
              <input type="checkbox" checked={choice.metro} onChange={(e) => onToggle("metro", e.target.checked)} />
              捷運
            </label>
            <label
              className={
                choice.metro
                  ? "map-layers__item map-layers__item--child"
                  : "map-layers__item map-layers__item--child is-disabled"
              }
            >
              <input
                type="checkbox"
                checked={choice.metro && choice.metroStationNames}
                disabled={!choice.metro}
                onChange={(e) => onToggle("metroStationNames", e.target.checked)}
              />
              站名
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
