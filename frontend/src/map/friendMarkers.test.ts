// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRIEND_COLORS } from "../components/friends";

const markerMockState: { factory: ((opts?: { element?: HTMLElement }) => unknown) | null } = { factory: null };
vi.mock("./maplibreSetup", () => ({
  maplibregl: {
    Marker: function MockMarker(opts?: { element?: HTMLElement }) {
      if (!markerMockState.factory) throw new Error("Marker mock not configured");
      return markerMockState.factory(opts);
    },
  },
}));
import {
  FriendMarkers,
  MULTI_TOUCH_COOLDOWN_MS,
  SPREAD_PX,
  TOUCH_DRAG_COMMIT_MS,
  avatarInitial,
  avatarLabels,
  isMultiTouchSuppressed,
  markerTextColor,
  markerTitle,
  spreadOffsets,
} from "./friendMarkers";

const DARK_TEXT = "#111318";
const WHITE_TEXT = "#ffffff";

/** WCAG 2 contrast ratio for a `#rrggbb` pair. */
function wcagContrast(background: string, text: string): number {
  const linear = (pair: string): number => {
    const channel = Number.parseInt(pair, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex: string): number =>
    0.2126 * linear(hex.slice(1, 3)) + 0.7152 * linear(hex.slice(3, 5)) + 0.0722 * linear(hex.slice(5, 7));
  const fill = luminance(background);
  const glyph = luminance(text);
  const lighter = Math.max(fill, glyph);
  const darker = Math.min(fill, glyph);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("markerTitle", () => {
  it("says the marker can be dragged when there is no warning", () => {
    expect(markerTitle("小明")).toBe("小明（可拖曳）");
  });

  it("puts the reason after the name when there is a warning", () => {
    expect(markerTitle("小明", "離道路太遠")).toBe("小明：離道路太遠");
  });

  it("says only the owner can move a locked pin", () => {
    expect(markerTitle("小華", undefined, true)).toBe("小華（只有本人能移動）");
  });
});

describe("avatarInitial", () => {
  it("uses the suffix of a default 朋友 name, not the shared 朋", () => {
    expect(avatarInitial("朋友A")).toBe("A");
    expect(avatarInitial("朋友B")).toBe("B");
  });

  it("uses the first character of a custom name", () => {
    expect(avatarInitial("小明")).toBe("小");
  });

  it("falls back to ? when the name is blank", () => {
    expect(avatarInitial("   ")).toBe("?");
  });

  it("disambiguates colliding initials with two characters", () => {
    const labels = avatarLabels([
      { id: "1", slot: 0, name: "小安", color: "#00E5FF", lng: 121.5, lat: 25 },
      { id: "2", slot: 1, name: "小美", color: "#FF2BD6", lng: 121.6, lat: 25.1 },
      { id: "3", slot: 2, name: "阿豪", color: "#A6FF00", lng: 121.55, lat: 25.05 },
    ]);
    expect(labels.get("1")).toBe("小安");
    expect(labels.get("2")).toBe("小美");
    expect(labels.get("3")).toBe("阿");
  });

  it("keeps 101 intact and trims leading separators when shared prefixes collide", () => {
    const labels = avatarLabels([
      { id: "1", slot: 0, name: "臺北車站", color: "#00C3D0", lng: 121.517, lat: 25.047 },
      { id: "2", slot: 1, name: "臺北101/世貿站", color: "#6155F5", lng: 121.563, lat: 25.033 },
    ]);
    expect(labels.get("1")).toBe("車站");
    expect(labels.get("2")).toBe("101");

    const sepLabels = avatarLabels([
      { id: "1", slot: 0, name: "中山/雙連", color: "#00C3D0", lng: 121.52, lat: 25.05 },
      { id: "2", slot: 1, name: "中山-ABCD", color: "#6155F5", lng: 121.52, lat: 25.06 },
    ]);
    expect(sepLabels.get("1")).toBe("雙連");
    expect(sepLabels.get("2")).toBe("ABC");
  });
});

describe("markerTextColor", () => {
  it("uses dark text and no shadow on the light marker colour", () => {
    expect(markerTextColor("#F1F3F5")).toEqual({ color: "#111318", shadow: "none" });
  });

  it("uses white text on dark friend colours", () => {
    expect(markerTextColor("#6155F5")).toEqual({
      color: "#ffffff",
      shadow: "0 1px 2px rgba(0, 0, 0, 0.55)",
    });
  });

  it("keeps text contrast at or above 4.5:1 for every friend colour and the light marker", () => {
    for (const background of [...FRIEND_COLORS, "#F1F3F5"]) {
      const chosen = markerTextColor(background).color;
      const ratio = wcagContrast(background, chosen);
      const best = Math.max(wcagContrast(background, DARK_TEXT), wcagContrast(background, WHITE_TEXT));
      if (best < 4.5) {
        expect(ratio, background).toBeCloseTo(best);
      } else {
        expect(ratio, background).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("isMultiTouchSuppressed", () => {
  it("suppresses marker drags during 2+ touches and within the release cooldown", () => {
    expect(isMultiTouchSuppressed(0, -1, 1000)).toBe(false);
    expect(isMultiTouchSuppressed(1, -1, 1000)).toBe(false);
    expect(isMultiTouchSuppressed(2, -1, 1000)).toBe(true);
    expect(isMultiTouchSuppressed(3, 900, 1000)).toBe(true);
    // Right after lifting one finger, still suppressed during cooldown.
    expect(isMultiTouchSuppressed(1, 1000, 1000 + MULTI_TOUCH_COOLDOWN_MS - 1)).toBe(true);
    // Once cooldown expires with < 2 touches, single-finger dragging works again.
    expect(isMultiTouchSuppressed(1, 1000, 1000 + MULTI_TOUCH_COOLDOWN_MS)).toBe(false);
    expect(isMultiTouchSuppressed(0, 1000, 1000 + MULTI_TOUCH_COOLDOWN_MS)).toBe(false);
  });
});

describe("spreadOffsets", () => {
  const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  it("leaves markers that are already apart where they are", () => {
    const out = spreadOffsets([
      { id: "a", x: 100, y: 100 },
      { id: "b", x: 200, y: 100 },
    ]);
    expect(out.size).toBe(0);
  });

  it("fans out pins on the same spot about 48px apart, own pin on top", () => {
    const out = spreadOffsets(
      [
        { id: "a", x: 100, y: 100 },
        { id: "b", x: 100, y: 100 },
        { id: "me", x: 101, y: 100 },
      ],
      "me",
    );
    expect(out.size).toBe(3);
    const [me, a, b] = [out.get("me")!, out.get("a")!, out.get("b")!];
    expect(me[0]).toBe(0);
    expect(me[1]).toBeLessThan(0);
    for (const [p, q] of [[me, a], [a, b], [b, me]] as const) {
      expect(dist(p, q)).toBeGreaterThanOrEqual(SPREAD_PX - 1);
      expect(dist(p, q)).toBeLessThanOrEqual(SPREAD_PX + 1);
    }
  });

  it("puts two pins on one spot 48px apart", () => {
    const out = spreadOffsets([
      { id: "a", x: 0, y: 0 },
      { id: "b", x: 0, y: 0 },
    ]);
    expect(dist(out.get("a")!, out.get("b")!)).toBe(SPREAD_PX);
  });
});

describe("FriendMarkers staggered multi-touch pinch revert", () => {
  afterEach(() => {
    markerMockState.factory = null;
    vi.useRealTimers();
  });

  it("reverts to the pre-drag resting lng/lat even when MapLibre mutates lngLat before dragstart", () => {
    vi.useFakeTimers();
    const handlers = new Map<string, (() => void)[]>();
    let lngLat = { lng: 120.98, lat: 23.91 };
    let offset = { x: 0, y: 0 };
    let draggable = true;
    let fakeEl: HTMLElement = document.createElement("div");

    const fakeMarker = {
      setLngLat(next: [number, number]) {
        lngLat = { lng: next[0], lat: next[1] };
        return fakeMarker;
      },
      getLngLat() {
        return lngLat;
      },
      getOffset() {
        return offset;
      },
      setOffset(next: [number, number]) {
        offset = { x: next[0], y: next[1] };
        return fakeMarker;
      },
      addTo() {
        return fakeMarker;
      },
      remove() {
        return fakeMarker;
      },
      getElement() {
        return fakeEl;
      },
      isDraggable() {
        return draggable;
      },
      setDraggable(next: boolean) {
        draggable = next;
        return fakeMarker;
      },
      on(event: string, fn: () => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
        return fakeMarker;
      },
    };
    const emit = (event: string) => {
      for (const fn of handlers.get(event) ?? []) fn();
    };
    const dispatchTouch = (type: string, count: number) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: Array.from({ length: count }, () => ({})) });
      document.dispatchEvent(event);
    };

    markerMockState.factory = (opts) => {
      if (opts?.element) fakeEl = opts.element;
      return fakeMarker;
    };

    const fakeMap = {
      project: () => ({ x: 100, y: 100, add: (p: { x: number; y: number }) => ({ x: 100 + p.x, y: 100 + p.y }) }),
      unproject: () => ({ lng: lngLat.lng, lat: lngLat.lat }),
    };

    const onMove = vi.fn();
    const onPlace = vi.fn();
    const manager = new FriendMarkers(fakeMap as never, onMove, () => {}, onPlace);
    manager.sync([{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 120.98, lat: 23.91 }]);

    // 1. Finger 1 lands on marker.
    dispatchTouch("touchstart", 1);
    // 2. MapLibre GL mutates _lngLat to the dragged point BEFORE firing dragstart!
    lngLat = { lng: 121.21, lat: 23.85 };
    emit("dragstart");
    emit("drag");
    // Before TOUCH_DRAG_COMMIT_MS elapses, no onMove state mutation has been emitted yet.
    expect(onMove).not.toHaveBeenCalled();

    // 3. Finger 2 lands within grace window -> zero onMove calls, pin snaps straight back to home!
    dispatchTouch("touchstart", 2);
    expect(lngLat).toEqual({ lng: 120.98, lat: 23.91 });
    expect(onMove).not.toHaveBeenCalled();
    expect(draggable).toBe(false);

    // 4. Lingering drag event during pinch must NOT visually slide marker even while draggable is false.
    lngLat = { lng: 121.3, lat: 23.8 };
    emit("drag");
    expect(lngLat).toEqual({ lng: 120.98, lat: 23.91 });

    // 5. Finger 2 lifts first, then finger 1 lifts, then MapLibre fires dragend.
    dispatchTouch("touchend", 1);
    dispatchTouch("touchend", 0);
    // Re-sync during cooldown must keep dragging locked.
    manager.sync([{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 120.98, lat: 23.91 }]);
    expect(draggable).toBe(false);
    emit("dragend");

    expect(lngLat).toEqual({ lng: 120.98, lat: 23.91 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onPlace).not.toHaveBeenCalled();

    // 6. After cooldown expires, single-finger dragging is restored.
    vi.advanceTimersByTime(MULTI_TOUCH_COOLDOWN_MS);
    expect(draggable).toBe(true);

    // 7. Late staggered pinch (after TOUCH_DRAG_COMMIT_MS): onMove emits, then reverts to resting home.
    dispatchTouch("touchstart", 1);
    lngLat = { lng: 121.21, lat: 23.85 };
    emit("dragstart");
    emit("drag");
    vi.advanceTimersByTime(TOUCH_DRAG_COMMIT_MS);
    expect(onMove).toHaveBeenCalledWith("f1", 121.21, 23.85);
    dispatchTouch("touchstart", 2);
    expect(lngLat).toEqual({ lng: 120.98, lat: 23.91 });
    expect(onMove).toHaveBeenLastCalledWith("f1", 120.98, 23.91);
    dispatchTouch("touchend", 1);
    dispatchTouch("touchend", 0);
    emit("dragend");
    expect(onPlace).not.toHaveBeenCalled();

    manager.destroy();
  });

  it("skips spread() in sync() when only friend name changes", () => {
    const fakeEl = document.createElement("div");
    let lngLat = { lng: 121.5, lat: 25.04 };
    let offset = { x: 0, y: 0 };
    const marker = {
      setLngLat(next: [number, number]) {
        lngLat = { lng: next[0], lat: next[1] };
        return marker;
      },
      getLngLat: () => lngLat,
      getOffset: () => offset,
      setOffset(next: [number, number]) {
        offset = { x: next[0], y: next[1] };
        return marker;
      },
      addTo: () => marker,
      remove: () => marker,
      getElement: () => fakeEl,
      isDraggable: () => true,
      setDraggable: () => marker,
      on: () => marker,
    };
    markerMockState.factory = () => marker;
    const project = vi.fn(() => ({ x: 100, y: 100 }));
    const fakeMap = { project, unproject: () => lngLat };
    const manager = new FriendMarkers(fakeMap as never, vi.fn());

    manager.sync([{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.5, lat: 25.04 }]);
    expect(project).toHaveBeenCalledTimes(1);

    manager.sync([{ id: "f1", slot: 0, name: "阿明", color: "#00E5FF", lng: 121.5, lat: 25.04 }]);
    expect(project).toHaveBeenCalledTimes(1);

    manager.sync([{ id: "f1", slot: 0, name: "阿明", color: "#00E5FF", lng: 121.51, lat: 25.04 }]);
    expect(project).toHaveBeenCalledTimes(2);

    manager.destroy();
  });
});
