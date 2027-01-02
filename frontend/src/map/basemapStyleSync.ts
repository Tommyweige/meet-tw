import type { FeatureCollection } from "geojson";
import type { ColorScheme } from "../theme";
import type { MetroRoute } from "../types/api";
import { BASE_GROUPS, layerVisibility, type BaseLayerChoice } from "./baseLayers";
import type { MapSceneState, SceneMap } from "./mapSceneController";
import {
  METRO_LAYER_ID,
  METRO_LINE_OPACITY_ACTIVE,
  METRO_LINE_OPACITY_IDLE,
  METRO_SOURCE_ID,
  METRO_STATION_LAYER_ID,
  METRO_STATION_OPACITY_ACTIVE,
  METRO_STATION_OPACITY_IDLE,
  METRO_STATION_SOURCE_ID,
  metroBeforeId,
  metroGeoJSON,
  metroLayerSpec,
  metroStationGeoJSON,
  metroStationLayerSpec,
} from "./metro";
import { baseStyleUrl } from "./style";

/** Label expression: the local (Chinese) name only, Latin name as a fallback. */
const LOCAL_NAME = ["coalesce", ["get", "name"], ["get", "name:latin"]];

const metroLineCache = new WeakMap<MetroRoute[], FeatureCollection>();
const metroStationCache = new WeakMap<MetroRoute[], FeatureCollection>();

/** Show local names on every text label of the freshly loaded style, keeping highway route shields intact. */
function applyLocalNames(map: SceneMap): void {
  const layers = map.getStyle()?.layers ?? [];
  for (const layer of layers) {
    if (layer.type === "symbol" && layer.layout?.["text-field"] !== undefined && !layer.id.includes("shield")) {
      map.setLayoutProperty(layer.id, "text-field", LOCAL_NAME);
    }
  }
}

/** Lift Taiwan landmass vs ocean separation cleanly while keeping dark-mode roads quiet behind routes. */
function applyMapMood(map: SceneMap, scheme: ColorScheme): void {
  const layers = map.getStyle()?.layers;
  if (!layers) return;
  for (const layer of layers) {
    if (layer.type === "background") {
      map.setPaintProperty?.(layer.id, "background-color", scheme === "dark" ? "#22262b" : "#f4f3ef");
    } else if (layer.id === "water" && layer.type === "fill") {
      map.setPaintProperty?.(layer.id, "fill-color", scheme === "dark" ? "#0f1318" : "#cddde6");
    } else if (scheme === "dark" && layer.id.startsWith("aeroway_")) {
      if (layer.type === "line") map.setPaintProperty?.(layer.id, "line-color", "#2d333b");
      else if (layer.type === "fill") map.setPaintProperty?.(layer.id, "fill-color", "#2a3038");
    } else if (scheme === "dark" && layer.type === "line" && layer.id.startsWith("waterway")) {
      map.setPaintProperty?.(layer.id, "line-color", "#141a21");
    } else if (
      scheme === "light" &&
      layer.type === "fill" &&
      (layer.id === "park" || layer.id.startsWith("landcover_") || layer.id.startsWith("landuse_"))
    ) {
      map.setPaintProperty?.(layer.id, "fill-color", "#e1ebdc");
    } else if (scheme === "dark" && layer.type === "line") {
      if (layer.id === "highway_motorway_inner" || layer.id === "highway_major_inner") {
        map.setPaintProperty?.(layer.id, "line-color", "#292e36");
      } else if (layer.id === "highway_motorway_casing" || layer.id === "highway_major_casing") {
        map.setPaintProperty?.(layer.id, "line-color", "rgba(96, 104, 114, 0.5)");
      } else if (layer.id === "highway_motorway_subtle" || layer.id === "highway_major_subtle") {
        map.setPaintProperty?.(layer.id, "line-color", "rgba(84, 92, 102, 0.48)");
      } else if (layer.id === "highway_minor") {
        map.setPaintProperty?.(layer.id, "line-color", "#2b3038");
      }
    } else if (
      scheme === "dark" &&
      layer.type === "symbol" &&
      (layer.id.startsWith("label_city") || layer.id.startsWith("place_city"))
    ) {
      map.setPaintProperty?.(layer.id, "text-color", "#d8dde3");
      map.setPaintProperty?.(layer.id, "text-halo-color", "rgba(15, 19, 24, 0.92)");
    } else if (
      scheme === "light" &&
      layer.type === "symbol" &&
      (layer.id.startsWith("label_city") || layer.id.startsWith("place_city"))
    ) {
      map.setPaintProperty?.(layer.id, "text-color", "#2c3138");
      map.setPaintProperty?.(layer.id, "text-halo-color", "rgba(255, 255, 255, 0.92)");
      map.setPaintProperty?.(layer.id, "text-halo-width", 1.8);
    }
  }
}

function sameChoice(a: BaseLayerChoice | null, b: BaseLayerChoice): boolean {
  if (a === null) return false;
  if (a.metroStationNames !== b.metroStationNames) return false;
  for (const { key } of BASE_GROUPS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function applyChoice(map: SceneMap, choice: BaseLayerChoice): void {
  const ids = (map.getStyle()?.layers ?? []).map((l) => l.id);
  for (const [id, v] of Object.entries(layerVisibility(ids, choice))) {
    map.setLayoutProperty(id, "visibility", v);
  }
}

/** Add a GeoJSON source once, then refresh its data. Visibility of an existing layer is applyChoice's job. */
function upsertGeoJSON(
  map: SceneMap,
  sourceId: string,
  data: FeatureCollection,
  addLayer: () => void,
): void {
  const source = map.getSource(sourceId);
  if (source?.type === "geojson") {
    source.setData(data);
    return;
  }
  if (data.features.length === 0) return;
  map.addSource(sourceId, { type: "geojson", data });
  addLayer();
}

function cachedMetroLines(routes: MetroRoute[]): FeatureCollection {
  let data = metroLineCache.get(routes);
  if (!data) {
    data = metroGeoJSON(routes);
    metroLineCache.set(routes, data);
  }
  return data;
}

function cachedMetroStations(routes: MetroRoute[]): FeatureCollection {
  let data = metroStationCache.get(routes);
  if (!data) {
    data = metroStationGeoJSON(routes);
    metroStationCache.set(routes, data);
  }
  return data;
}

/** Add or refresh the 捷運 lines and their station names. */
function syncMetro(
  map: SceneMap,
  choice: BaseLayerChoice,
  routes: MetroRoute[],
  scheme: ColorScheme,
  hasActiveRoutes: boolean,
): void {
  const lineVisibility = choice.metro ? "visible" : "none";
  const nameVisibility = choice.metro && choice.metroStationNames ? "visible" : "none";
  upsertGeoJSON(map, METRO_SOURCE_ID, cachedMetroLines(routes), () => {
    map.addLayer(metroLayerSpec(lineVisibility, hasActiveRoutes), metroBeforeId(map.getStyle()?.layers ?? []));
  });
  upsertGeoJSON(map, METRO_STATION_SOURCE_ID, cachedMetroStations(routes), () => {
    map.addLayer(metroStationLayerSpec(nameVisibility, scheme, hasActiveRoutes));
  });
}

function setMetroVisibility(map: SceneMap, choice: BaseLayerChoice): void {
  if (map.getLayer?.(METRO_LAYER_ID)) {
    map.setLayoutProperty(METRO_LAYER_ID, "visibility", choice.metro ? "visible" : "none");
  }
  if (map.getLayer?.(METRO_STATION_LAYER_ID)) {
    map.setLayoutProperty(
      METRO_STATION_LAYER_ID,
      "visibility",
      choice.metro && choice.metroStationNames ? "visible" : "none",
    );
  }
}

function setMetroOpacity(map: SceneMap, active: boolean): void {
  if (map.getLayer?.(METRO_LAYER_ID)) {
    map.setPaintProperty?.(
      METRO_LAYER_ID,
      "line-opacity",
      active ? METRO_LINE_OPACITY_ACTIVE : METRO_LINE_OPACITY_IDLE,
    );
  }
  if (map.getLayer?.(METRO_STATION_LAYER_ID)) {
    map.setPaintProperty?.(
      METRO_STATION_LAYER_ID,
      "text-opacity",
      active ? METRO_STATION_OPACITY_ACTIVE : METRO_STATION_OPACITY_IDLE,
    );
  }
}

/**
 * Synchronizes MapLibre basemap style, local name labels, mood palette, base-layer visibility,
 * and metro GeoJSON sources/layers (visibility and active-route opacity).
 */
export class BasemapStyleSync {
  private map: SceneMap | null = null;
  private styleReady = false;
  private appliedScheme: ColorScheme | null = null;
  private appliedChoice: BaseLayerChoice | null = null;
  private styleLoadHandler: (() => void) | null = null;

  constructor(private readonly getState: () => MapSceneState | null) {}

  attach(map: SceneMap, initialState: MapSceneState): void {
    this.dispose();
    this.map = map;
    this.appliedScheme = initialState.scheme;
    this.appliedChoice = null;
    this.styleReady = false;

    const onStyleLoad = () => {
      const state = this.getState();
      if (!this.map || !state || !this.appliedScheme) return;
      this.styleReady = true;
      applyLocalNames(this.map);
      applyMapMood(this.map, this.appliedScheme);
      applyChoice(this.map, state.choice);
      this.appliedChoice = { ...state.choice };
      syncMetro(this.map, state.choice, state.metroRoutes, state.scheme, state.run !== null);
    };
    this.styleLoadHandler = onStyleLoad;
    this.map.on("style.load", onStyleLoad);
  }

  update(prev: MapSceneState, next: MapSceneState, statePatch: Partial<MapSceneState>): void {
    const map = this.map;
    if (!map) return;

    // Live basemap scheme change.
    if (this.appliedScheme !== next.scheme) {
      this.appliedScheme = next.scheme;
      this.appliedChoice = null;
      this.styleReady = false;
      map.setStyle?.(baseStyleUrl(next.scheme), { diff: false });
      return;
    }

    if (!this.styleReady) return;

    const choiceChanged = !sameChoice(this.appliedChoice, next.choice);
    if (statePatch.choice !== undefined && choiceChanged) {
      applyChoice(map, next.choice);
      this.appliedChoice = { ...next.choice };
      syncMetro(map, next.choice, next.metroRoutes, next.scheme, next.run !== null);
    }
    if (statePatch.metroRoutes !== undefined && statePatch.metroRoutes !== prev.metroRoutes) {
      syncMetro(map, next.choice, next.metroRoutes, next.scheme, next.run !== null);
    }
    if (statePatch.run !== undefined && statePatch.run !== prev.run) {
      if (!sameChoice(this.appliedChoice, next.choice)) {
        applyChoice(map, next.choice);
        this.appliedChoice = { ...next.choice };
      }
      setMetroVisibility(map, next.choice);
      setMetroOpacity(map, next.run !== null);
    }
  }

  dispose(): void {
    if (this.map && this.styleLoadHandler) {
      this.map.off("style.load", this.styleLoadHandler);
    }
    this.styleLoadHandler = null;
    this.map = null;
    this.styleReady = false;
    this.appliedScheme = null;
    this.appliedChoice = null;
  }
}
