import { describe, expect, it } from "vitest";
import type { SolveOk } from "../types/api";
import type { FriendPlayback } from "../types/playback";
import { COORDINATE_SYSTEM } from "@deck.gl/core";
import { TWIN_COPY, TWIN_KEPT, type Roads } from "../types/roads";
import {
  buildLayers,
  prepareRun,
  recolorPreparedRun,
  spotlightFriendIds,
  TREE_OPACITY_PLAYING,
  TREE_OPACITY_SETTLED,
} from "./layers";
import { slicePreparedRun } from "./timeSlice";
import { meetingTitle, trimPath } from "./routeGeometry";

// 3 nodes, 2 edges: e0 = 0->1, e1 = 1->2
const roads: Roads = {
  nodeLon: Float64Array.from([0, 1, 2]),
  nodeLat: Float64Array.from([0, 0, 0]),
  edgeFrom: Int32Array.from([0, 1]),
  edgeTo: Int32Array.from([1, 2]),
  coordOffsets: Uint32Array.from([0, 2, 4]),
  coords: Float64Array.from([0, 0, 1, 0, 1, 0, 2, 0]),
};

function playback(friendId: string, color: string, source: number, other: number, edge: number): FriendPlayback {
  return {
    friendId,
    color,
    stepCount: 2,
    settleNode: Int32Array.from([source, other]),
    settleStep: Int32Array.from([1, 2]),
    settleDist: Float64Array.from([0, 1]),
    settlePredEdge: Int32Array.from([-1, edge]),
    discoverNode: Int32Array.from([source, other]),
    discoverStep: Int32Array.from([0, 1]),
  };
}

const run = prepareRun(roads, [playback("a", "#ff0000", 0, 1, 0), playback("b", "#0000ff", 2, 1, 1)]);

const result: SolveOk = {
  status: "ok",
  run_id: "r1",
  objective: "min_sum",
  region_bbox: [0, 0, 2, 0],
  meeting: { node_id: 1, lon: 1, lat: 0, county: null, district: null },
  total_distance_m: 2,
  max_distance_m: 1,
  tie_note: "",
  friends: ["a", "b"].map((id, i) => ({
    friend_id: id,
    name: id,
    color: i === 0 ? "#ff0000" : "#0000ff",
    snapped_lon: i * 2,
    snapped_lat: 0,
    snap_distance_m: 0,
    distance_m: 1,
    path: [
      [i * 2, 0],
      [1, 0],
    ],
    visited_nodes: 2,
    explored_edges: 1,
    execution_time_ms: 1,
  })),
  nearby_places: [{ place_id: 1, name: "店", category: "餐廳", lon: 1, lat: 0.001, distance_m: 100 }],
  notes: [],
};

type Props = Record<string, unknown>;
type Layers = ReturnType<typeof buildLayers>;

function layers(
  finished: boolean,
  reveal = 1,
  endLabel?: string,
  exploreFade?: number,
  scheme: "light" | "dark" = "dark",
): Layers {
  return buildLayers({
    run: recolorPreparedRun(run, scheme),
    result,
    stepOf: () => 1,
    finished,
    reveal,
    exploreFade: exploreFade ?? (finished ? 1 : 0),
    endLabel,
    scheme,
  });
}

function props(all: Layers, id: string): Props {
  const layer = all.find((l) => l.id === id);
  if (!layer) throw new Error(`no layer ${id}`);
  return layer.props as unknown as Props;
}

/** Applies a data accessor to every datum of a layer. */
function mapData<T>(all: Layers, id: string, accessor: string): T[] {
  const p = props(all, id);
  return (p.data as unknown[]).map((d) => (p[accessor] as (d: unknown) => T)(d));
}

const SEARCH = ["roads", "tree-a", "tree-b", "frontier-a", "frontier-b"];

describe("buildLayers order", () => {
  it("draws roads, then every tree, then every frontier while playing, with no result layers", () => {
    expect(layers(false).map((l) => l.id)).toEqual(SEARCH);
  });

  it("draws no routes, labels or meeting pin while not finished, whatever reveal is", () => {
    expect(layers(false, 1).map((l) => l.id)).toEqual(SEARCH);
    expect(layers(false, 0.5).map((l) => l.id)).toEqual(SEARCH);
  });

  it("keeps routes, meeting pin, and labels visible while animating when showResult is true", () => {
    const ids = buildLayers({
      run,
      result,
      stepOf: () => 1,
      finished: false,
      reveal: 0,
      showResult: true,
    }).map((l) => l.id);
    expect(ids).toEqual([
      ...SEARCH,
      "route-casing",
      "route-core",
      "meeting-glow",
      "meeting",
      "meeting-star",
      "route-labels",
      "meeting-label",
    ]);
  });

  it("stacks the route casing and core, the meeting pin, then labels once fully revealed", () => {
    expect(layers(true, 1).map((l) => l.id)).toEqual([
      ...SEARCH,
      "route-casing",
      "route-core",
      "meeting-glow",
      "meeting",
      "meeting-star",
      "route-labels",
      "meeting-label",
    ]);
  });

  it("shows nothing at the meeting point and no route labels while still revealing", () => {
    expect(layers(true, 0.5).map((l) => l.id)).toEqual([...SEARCH, "route-casing", "route-core"]);
  });

  it("does not draw nearby places on the map", () => {
    expect(result.nearby_places.length).toBeGreaterThan(0);
    for (const reveal of [0, 0.5, 1]) {
      const ids = layers(true, reveal).map((l) => l.id);
      expect(ids).not.toContain("places");
      expect(ids).not.toContain("place-labels");
    }
    const titled = layers(true, 1, "終點").map((l) => l.id);
    expect(titled).not.toContain("places");
    expect(titled).not.toContain("place-labels");
    expect(titled).toContain("route-core");
    expect(titled).toContain("meeting");
  });
});

describe("buildLayers route draw-on", () => {
  it("draws only start points at reveal 0", () => {
    const paths = mapData<number[][]>(layers(true, 0), "route-core", "getPath");
    for (const p of paths) expect(p.length).toBeLessThanOrEqual(1);
    expect(paths.flat()).toEqual([
      [0, 0],
      [2, 0],
    ]);
  });

  it("draws complete paths at reveal 1", () => {
    expect(mapData(layers(true, 1), "route-core", "getPath")).toEqual(result.friends.map((f) => f.path));
  });

  it("draws each route as one opaque line, with no additive bloom that would wash the basemap", () => {
    const all = layers(true);
    expect(all.some((l) => l.id === "route-glow")).toBe(false);
    const casing = props(all, "route-casing");
    expect(casing).toMatchObject({ widthUnits: "pixels", capRounded: true, jointRounded: true, getWidth: 9 });
    const core = props(all, "route-core");
    expect(core).toMatchObject({ widthUnits: "pixels", capRounded: true, jointRounded: true, getWidth: 4.5 });
    const parameters = (core.parameters ?? {}) as { blendColorDstFactor?: string };
    expect(parameters.blendColorDstFactor).not.toBe("one");
    const colors = mapData<number[]>(all, "route-core", "getColor");
    expect(colors[0]?.slice(0, 3)).toEqual([255, 0, 0]);
    for (const c of colors) expect(c[3]).toBe(255);
  });
  it("uses alpha blending instead of additive blending on the light basemap and contrasting chips", () => {
    const light = layers(true, 1, undefined, 1, "light");
    const tree = props(light, "tree-a");
    expect((tree.parameters as { blendColorDstFactor?: string }).blendColorDstFactor).toBe("one-minus-src-alpha");
    expect(props(light, "meeting-label").getBackgroundColor).toEqual([255, 255, 255, 242]);
    expect(props(light, "meeting-label").getColor).toEqual([17, 19, 24, 255]);
    expect(props(light, "route-casing").getColor).toEqual([255, 255, 255, 250]);
  });
});

describe("buildLayers search fade", () => {
  const opacities = (all: Layers, prefix: string) =>
    all.filter((l) => l.id.startsWith(prefix)).map((l) => l.props.opacity as number);
  const playing = opacities(layers(false), "tree-");

  it("keeps the playing tree opacity whatever reveal is", () => {
    expect(playing).toHaveLength(2);
    for (const reveal of [0, 0.5, 1]) expect(opacities(layers(false, reveal), "tree-")).toEqual(playing);
  });

  it("starts the finished fade at the playing tree opacity", () => {
    expect(opacities(layers(true, 0, undefined, 0), "tree-")).toEqual(playing);
  });

  it("dims settled roads to 15% once results are shown", () => {
    const trees = layers(true, 1).filter((l) => l.id.startsWith("tree-"));
    expect(trees).toHaveLength(2);
    for (const t of trees) {
      expect(t.props.opacity).toBeCloseTo(TREE_OPACITY_SETTLED, 5);
      expect(t.props.visible).toBe(true);
    }
  });

  it("eases exploration trees from playing strength to settled after results", () => {
    const mid = layers(true, 0, undefined, 0.5).filter((l) => l.id.startsWith("tree-"));
    expect(mid[0]?.props.opacity).toBeGreaterThan(TREE_OPACITY_SETTLED);
    expect(mid[0]?.props.opacity).toBeLessThan(TREE_OPACITY_PLAYING);
    expect(mid[0]?.props.visible).toBe(true);
  });

  it("hides the frontiers once finished but not while playing", () => {
    const visible = (all: Layers) => all.filter((l) => l.id.startsWith("frontier-")).map((l) => l.props.visible);
    for (const o of opacities(layers(false), "frontier-")) expect(o).toBeGreaterThan(0);
    expect(visible(layers(false))).toEqual([true, true]);
    for (const reveal of [0, 0.5, 1]) {
      const done = opacities(layers(true, reveal), "frontier-");
      expect(done).toHaveLength(2);
      for (const o of done) expect(o).toBe(0);
      expect(visible(layers(true, reveal))).toEqual([false, false]);
    }
  });
});

describe("buildLayers labels", () => {
  it("labels every route in its friend colour once fully revealed", () => {
    const all = layers(true, 1);
    expect(mapData<string>(all, "route-labels", "getText")).toHaveLength(2);
    expect(mapData<number[]>(all, "route-labels", "getColor").map((c) => c.slice(0, 3))).toEqual([
      [255, 0, 0],
      [0, 0, 255],
    ]);
    expect(props(all, "route-labels")).toMatchObject({ characterSet: "auto", background: true });
  });

  it("titles the meeting pin with meetingTitle by default", () => {
    expect(mapData(layers(true, 1), "meeting-label", "getText")).toEqual([meetingTitle(result)]);
  });

  it("titles the meeting pin with the given endLabel", () => {
    expect(mapData(layers(true, 1, "終點"), "meeting-label", "getText")).toEqual(["終點"]);
  });

  it("shows every label when no projection is given", () => {
    const all = layers(true, 1);
    expect(mapData(all, "route-labels", "getText")).toHaveLength(2);
    expect(mapData(all, "meeting-label", "getText")).toHaveLength(1);
  });

  it("prefers the meeting label over route labels", () => {
    // Meeting far away; both route labels stacked on one spot; the place hangs into the route label's chip.
    // Friend pins (lon 0 and 2) are far away too, so only the labels compete.
    const pin = (lon: number, lat: number) => (lon === 0 || lon === 2) && lat === 0;
    const project = ([lon, lat]: [number, number]): [number, number] =>
      lon === 1 && lat === 0 ? [1e6, 1e6] : pin(lon, lat) ? [-1e6, -1e6] : lat === 0.001 ? [0, 30] : [0, 0];
    const all = buildLayers({ run, result, stepOf: () => 1, finished: true, reveal: 1, endLabel: "終點", project });
    expect(mapData(all, "meeting-label", "getText")).toEqual(["終點"]);
    expect(mapData(all, "route-labels", "getText")).toHaveLength(1);
    expect(all.some((l) => l.id === "place-labels")).toBe(false);

    // Meeting chip (centred 32px above its pin) reaches down over the route labels' chips.
    const stacked = ([lon, lat]: [number, number]): [number, number] =>
      lon === 1 && lat === 0 ? [0, 48] : pin(lon, lat) ? [-1e6, -1e6] : lat === 0.001 ? [0, 30] : [0, 0];
    const all2 = buildLayers({ run, result, stepOf: () => 1, finished: true, reveal: 1, endLabel: "終點", project: stacked });
    expect(mapData(all2, "meeting-label", "getText")).toEqual(["終點"]);
    expect(mapData(all2, "route-labels", "getText")).toEqual([]);
  });

  it("never draws a route label over a friend's marker", () => {
    // Everything far apart except friend a's pin, which sits right under the route labels.
    const project = ([lon, lat]: [number, number]): [number, number] =>
      lon === 1 && lat === 0 ? [1e6, 1e6] : lon === 2 && lat === 0 ? [-1e6, -1e6] : lon === 0 && lat === 0 ? [0, 30] : [0, 0];
    const all = buildLayers({ run, result, stepOf: () => 1, finished: true, reveal: 1, endLabel: "終點", project });
    expect(mapData(all, "route-labels", "getText")).toEqual([]);
  });

  it("draws route labels at 13.5px and the meeting label at 16px", () => {
    const all = layers(true, 1);
    expect(props(all, "route-labels")).toMatchObject({ getSize: 13.5, backgroundPadding: [10, 4] });
    expect(props(all, "meeting-label")).toMatchObject({ getSize: 16, backgroundPadding: [9, 5] });
  });

  it("hangs each route label below its midpoint, clear of the end markers", () => {
    const p = props(layers(true, 1), "route-labels");
    expect(p.getAlignmentBaseline).toBe("top");
    const raw = p.getPixelOffset;
    const offset = (typeof raw === "function" ? (raw as () => number[])() : raw) as number[];
    expect(offset[1]).toBeGreaterThanOrEqual(20);
  });
});

describe("overlapping searches", () => {
  it("adds settled roads and shifts each friend to a different side of the street", () => {
    const all = layers(false);
    const trees = all.filter((layer) => layer.id.startsWith("tree-"));
    expect(trees.map((layer) => (layer.props as { getOffset?: number }).getOffset)).toEqual([-0.5, 0.5]);
    for (const tree of trees) {
      expect(tree.props.parameters).toMatchObject({
        blendColorSrcFactor: "src-alpha",
        blendColorDstFactor: "one",
      });
    }
  });

  it("shifts the route cores the same way and keeps casing concentric with core", () => {
    const all = layers(true, 1);
    const coreOffsets = mapData<number>(all, "route-core", "getOffset");
    const casingOffsets = mapData<number>(all, "route-casing", "getOffset");
    expect(coreOffsets).toEqual([-0.5, 0.5]);
    const coreWidth = props(all, "route-core").getWidth as number;
    const casingWidth = props(all, "route-casing").getWidth as number;
    casingOffsets.forEach((off, i) => {
      expect(off * casingWidth).toBeCloseTo((coreOffsets[i] ?? 0) * coreWidth, 6);
    });
  });

  it("bounds sideways route offsets even for 10 overlapping friends", () => {
    const tenResult: SolveOk = {
      ...result,
      friends: Array.from({ length: 10 }, (_, i) => ({
        ...result.friends[0]!,
        friend_id: `f${i}`,
        name: `朋友${i}`,
        path: [
          [121.5 + i * 0.001, 25.04],
          [121.55, 25.04],
        ],
      })),
    };
    const all = buildLayers({ run, result: tenResult, stepOf: () => 1, finished: true, reveal: 1 });
    const coreOffsets = mapData<number>(all, "route-core", "getOffset");
    const casingOffsets = mapData<number>(all, "route-casing", "getOffset");
    const coreWidth = props(all, "route-core").getWidth as number;
    const casingWidth = props(all, "route-casing").getWidth as number;
    for (let i = 0; i < 10; i++) {
      expect(Math.abs((coreOffsets[i] ?? 0) * coreWidth)).toBeLessThanOrEqual(coreWidth + 1e-6);
      expect((casingOffsets[i] ?? 0) * casingWidth).toBeCloseTo((coreOffsets[i] ?? 0) * coreWidth, 6);
    }
  });

  it("hides the analysis roads once the routes are fully drawn", () => {
    expect(props(layers(false), "roads").visible).toBe(true);
    expect(props(layers(true, 0), "roads").visible).toBe(true);
    expect(props(layers(true, 1), "roads").visible).toBe(false);
    expect(props(layers(true, 1), "roads").opacity).toBe(0);
  });

  it("fades road colour toward the analysis boundary and keeps the centre", () => {
    const wide: Roads = {
      nodeLon: Float64Array.from([0, 0.4, 5, 5.1]),
      nodeLat: Float64Array.from([5, 5, 5, 5]),
      edgeFrom: Int32Array.from([0, 2]),
      edgeTo: Int32Array.from([1, 3]),
      coordOffsets: Uint32Array.from([0, 2, 4]),
      coords: Float64Array.from([0, 5, 0.4, 5, 5, 5, 5.1, 5]),
    };
    const prepared = prepareRun(wide, [], [0, 0, 10, 10]);
    expect(prepared.roads.length).toBe(2);
    expect(Array.from(prepared.roads.attributes.getPath?.value as Float64Array)).toEqual([
      0, 5, 0.4, 5, 5, 5, 5.1, 5,
    ]);
    const colors = prepared.roads.attributes.getColor?.value as Uint8Array;
    expect(colors[3]).toBeLessThan(8);
    expect(colors[11]).toBe(40);
  });

  it("fades a visited road that runs into the clip and keeps one in the centre solid", () => {
    const wide: Roads = {
      nodeLon: Float64Array.from([0, 0.4, 5, 5.1]),
      nodeLat: Float64Array.from([5, 5, 5, 5]),
      edgeFrom: Int32Array.from([0, 2]),
      edgeTo: Int32Array.from([1, 3]),
      coordOffsets: Uint32Array.from([0, 2, 4]),
      coords: Float64Array.from([0, 5, 0.4, 5, 5, 5, 5.1, 5]),
    };
    const prepared = prepareRun(
      wide,
      [
        {
          friendId: "a",
          color: "#ff00aa",
          stepCount: 3,
          settleNode: Int32Array.from([0, 1, 2]),
          settleStep: Int32Array.from([1, 2, 3]),
          settleDist: Float64Array.from([0, 1, 2]),
          settlePredEdge: Int32Array.from([-1, 0, 1]),
          discoverNode: Int32Array.from([0]),
          discoverStep: Int32Array.from([0]),
        },
      ],
      [0, 0, 10, 10],
    );
    const tree = prepared.friends[0]?.tree.attributes.getColor?.value as Uint8Array;
    expect(tree[3]).toBeLessThan(40);
    expect(tree[11]).toBe(255);
    expect(prepared.friends[0]?.tree.length).toBe(2);
    expect(Array.from(prepared.friends[0]?.tree.attributes.getPath?.value as Float64Array)).toEqual([
      0, 5, 0.4, 5, 5, 5, 5.1, 5,
    ]);
  });

  it("keeps a bent road as one path instead of a stack of separate pieces", () => {
    const bent: Roads = {
      nodeLon: Float64Array.from([0, 1, 2]),
      nodeLat: Float64Array.from([0, 0.4, 0]),
      edgeFrom: Int32Array.from([0]),
      edgeTo: Int32Array.from([2]),
      coordOffsets: Uint32Array.from([0, 3]),
      coords: Float64Array.from([121.56, 25.03, 121.565, 25.034, 121.57, 25.033]),
    };
    const prepared = prepareRun(bent, [], [121.5, 25.0, 121.6, 25.1]);
    expect(prepared.roads.length).toBe(1);
    expect(Array.from(prepared.roads.startIndices)).toEqual([0]);
    expect(Array.from(prepared.roads.attributes.getPath?.value as Float64Array)).toEqual([
      121.56, 25.03, 121.565, 25.034, 121.57, 25.033,
    ]);
  });
});

describe("additive blending", () => {
  // With source factor ONE, alpha and layer opacity are ignored: hidden or translucent glows still add full colour.
  it("weights every additive layer by source alpha so opacity is respected", () => {
    const all = layers(true, 1);
    for (const id of ["frontier-a", "frontier-b"]) {
      expect(props(all, id).parameters).toMatchObject({
        blend: true,
        blendColorOperation: "add",
        blendColorSrcFactor: "src-alpha",
        blendColorDstFactor: "one",
        blendAlphaOperation: "add",
        blendAlphaSrcFactor: "src-alpha",
        blendAlphaDstFactor: "one",
      });
    }
  });
});

describe("trimPath", () => {
  it("treats a NaN fraction as 0 and returns only the start point", () => {
    const path: [number, number][] = [
      [0, 0],
      [1, 0],
      [2, 0],
    ];
    expect(trimPath(path, Number.NaN)).toEqual([[0, 0]]);
  });
});

describe("phone (lite) runs", () => {
  const bbox: [number, number, number, number] = [0, -1, 2, 1];
  const lite = prepareRun(roads, [playback("a", "#ff0000", 0, 1, 0)], bbox, undefined, {
    lite: true,
    twinFlags: Uint8Array.from([0, 0]),
  });

  it("keeps every road and tree edge", () => {
    expect(lite.roads.length).toBe(run.roads.length);
    expect(lite.friends[0]!.tree.length).toBe(run.friends[0]!.tree.length);
    expect(lite.friends[0]!.frontier.length).toBe(run.friends[0]!.frontier.length);
  });

  it("stores 32-bit offsets from the region centre and draws them as such", () => {
    expect(lite.roads.coordinateOrigin).toEqual([1, 0, 0]);
    expect(Array.from(lite.roads.attributes.getPath!.value)).toEqual([-1, 0, 0, 0, 0, 0, 1, 0]);
    expect(lite.friends[0]!.frontier.attributes.getPosition!.value).toBeInstanceOf(Float32Array);
    const layers = buildLayers({ run: lite, result, stepOf: () => 1, finished: false, reveal: 0 });
    for (const id of ["roads", "tree-a", "frontier-a"]) {
      const props = layers.find((l) => l.id === id)!.props as { coordinateOrigin?: number[]; coordinateSystem?: unknown };
      expect(props.coordinateOrigin).toEqual([1, 0, 0]);
      expect(props.coordinateSystem).toBe(COORDINATE_SYSTEM.LNGLAT_OFFSETS);
    }
  });

  it("draws a two-way road once, as strong as the two stacked copies", () => {
    const twoWay = prepareRun(roads, [], bbox, undefined, { lite: true, twinFlags: Uint8Array.from([TWIN_KEPT, TWIN_COPY]) });
    expect(twoWay.roads.length).toBe(1);
    const full = prepareRun(roads, [], bbox);
    // vertex 1 sits at the region centre, clear of the edge fade
    const alpha = (full.roads.attributes.getColor!.value[7] as number) / 255;
    expect(alpha).toBeGreaterThan(0);
    expect(twoWay.roads.attributes.getColor!.value[7]).toBe(Math.round(255 * (1 - (1 - alpha) ** 2)));
  });
});

describe("desktop runs", () => {
  it("keep 64-bit absolute positions", () => {
    expect(run.roads.coordinateOrigin).toBeUndefined();
    expect(run.roads.attributes.getPath!.value).toBeInstanceOf(Float64Array);
  });
});

describe("spotlight mode (> 10 friends)", () => {
  const twelveResult: SolveOk = {
    ...result,
    friends: Array.from({ length: 12 }, (_, i) => ({
      ...result.friends[0]!,
      friend_id: `f${i}`,
      name: `朋友${i}`,
      distance_m: (i + 1) * 1000,
      path: [
        [121.5 + i * 0.002, 25.04],
        [121.55, 25.04],
      ],
    })),
  };

  it("stays off for <= 10 friends and highlights only own + hovered above 10", () => {
    expect(spotlightFriendIds(result)).toBeNull();
    expect([...spotlightFriendIds(twelveResult)!]).toEqual([]);
    const ids = spotlightFriendIds(twelveResult, "f2", "f5");
    expect(ids).not.toBeNull();
    expect([...ids!].sort()).toEqual(["f2", "f5"]);
  });

  it("emits route-dim under route-casing/route-core and only labels spotlighted friends", () => {
    const all = buildLayers({
      run,
      result: twelveResult,
      stepOf: () => 1,
      finished: true,
      reveal: 1,
      ownFriendId: "f1",
    });
    const ids = all.map((l) => l.id);
    expect(ids).toContain("route-dim");
    const dimCount = (props(all, "route-dim").data as unknown[]).length;
    const focusCount = (props(all, "route-core").data as unknown[]).length;
    expect(dimCount).toBe(11);
    expect(focusCount).toBe(1);
    expect(mapData<string>(all, "route-labels", "getText")).toHaveLength(1);
    const dimProps = props(all, "route-dim");
    const casingProps = props(all, "route-casing");
    const coreProps = props(all, "route-core");
    expect(dimProps.getWidth).toBe(2.6);
    expect(casingProps.getWidth).toBe(9);
    expect(coreProps.getWidth).toBe(4.5);
    const coreOffsets = mapData<number>(all, "route-core", "getOffset");
    const casingOffsets = mapData<number>(all, "route-casing", "getOffset");
    expect(casingOffsets[0]! * 9).toBeCloseTo(coreOffsets[0]! * 4.5, 6);
    const dimOffsets = mapData<number>(all, "route-dim", "getOffset");
    const firstDimDatum = (dimProps.data as { offset: number }[])[0]!;
    expect(dimOffsets[0]! * 2.6).toBeCloseTo(firstDimDatum.offset * 4.5, 6);
  });
});

describe("sliced search layers", () => {
  it("emits chunked tree and frontier layers capped by activeChunks and hides roads", () => {
    const sliced = slicePreparedRun(run, 1);
    const all = buildLayers({
      run,
      result,
      stepOf: () => 1,
      finished: false,
      reveal: 0,
      sliced: { run: sliced, activeChunks: 1 },
    });
    expect(all.map((l) => l.id)).toEqual(["roads", "tree-a-c0", "tree-b-c0", "frontier-a-c0", "frontier-b-c0"]);
    expect(props(all, "roads").visible).toBe(false);
    expect(props(all, "roads").opacity).toBe(0);
    expect(props(all, "tree-a-c0").getOffset).toBe(-0.5);
    expect(props(all, "tree-b-c0").getOffset).toBe(0.5);
    expect(props(all, "frontier-a-c0").visible).toBe(true);

    const finished = buildLayers({
      run,
      result,
      stepOf: () => 1,
      finished: true,
      reveal: 1,
      sliced: { run: sliced, activeChunks: 2 },
    });
    expect(finished.filter((l) => l.id.startsWith("frontier-")).every((l) => l.props.visible === false)).toBe(true);
    for (const tree of finished.filter((l) => l.id.startsWith("tree-"))) {
      expect(tree.props.opacity).toBeCloseTo(TREE_OPACITY_SETTLED, 5);
    }
  });
});

describe("route cache stability", () => {
  it("reuses drawn route data when only friend names change and updates route labels", () => {
    const renamed: SolveOk = {
      ...result,
      friends: result.friends.map((f, i) => ({ ...f, name: i === 0 ? "阿明" : "阿華" })),
    };
    const first = buildLayers({ run, result, stepOf: () => 1, finished: true, reveal: 1 });
    const second = buildLayers({ run, result: renamed, stepOf: () => 1, finished: true, reveal: 1 });
    expect(props(second, "route-core").data).toBe(props(first, "route-core").data);
    expect(props(second, "route-core").updateTriggers).toEqual(props(first, "route-core").updateTriggers);
    const labelTexts = mapData<string>(second, "route-labels", "getText");
    expect(labelTexts[0]).toContain("阿明");
    expect(labelTexts[1]).toContain("阿華");
  });
});
