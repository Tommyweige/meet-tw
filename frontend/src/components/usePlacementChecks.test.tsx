// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useReducer, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../api/client";
import type { Api } from "../api/client";
import { ApiError } from "../api/errors";
import type { PanelView } from "../chrome/model";
import type { MapRun } from "../map/MapView";
import type { SnapCheckResult } from "../types/api";
import { initialSession, sessionReducer, type Mode, type Session } from "./session";
import { usePlacementChecks } from "./usePlacementChecks";

function okSnap(id: string, lng: number, lat: number, snapDistanceM = 12, island = 0): SnapCheckResult {
  return { id, ok: true, snapped_lng: lng, snapped_lat: lat, snap_distance_m: snapDistanceM, island };
}

function makeHarness(seed?: (s: Session<MapRun>) => Session<MapRun>) {
  const moveIfSelf = vi.fn();
  const commitSelfPosition = vi.fn();
  const hook = renderHook(() => {
    const [session, dispatch] = useReducer(sessionReducer<MapRun>, undefined, () => {
      const base = initialSession<MapRun>();
      return seed ? seed(base) : base;
    });
    const sessionRef = useRef(session);
    sessionRef.current = session;
    const placementBlockedRef = useRef(false);
    const [panelView, setPanelView] = useState<PanelView>("edit");
    const checks = usePlacementChecks({
      session,
      sessionRef,
      mode: session.mode,
      panelView,
      placementBlockedRef,
      dispatch,
      moveIfSelf,
      commitSelfPosition,
    });
    return { session, dispatch, checks, placementBlockedRef, setPanelView };
  });
  return { ...hook, moveIfSelf, commitSelfPosition };
}

function setOnline(online: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
}

describe("usePlacementChecks", () => {
  const snapCheck = vi.fn<Api["snapCheck"]>();

  beforeEach(() => {
    vi.useFakeTimers();
    setOnline(true);
    snapCheck.mockReset();
    snapCheck.mockImplementation(async (points) => points.map((p) => okSnap(p.id, p.lng, p.lat)));
    vi.spyOn(client, "getApi").mockResolvedValue({ snapCheck } as unknown as Api);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setOnline(true);
  });

  it("returns original coordinates without error when offline or when snapCheck fails", async () => {
    const { result } = makeHarness();

    setOnline(false);
    const offline = await result.current.checks.snapPlace("p1", 121.5654, 25.033);
    expect(offline).toEqual({ lng: 121.5654, lat: 25.033, message: null, result: null });
    expect(snapCheck).not.toHaveBeenCalled();

    setOnline(true);
    snapCheck.mockRejectedValueOnce(new ApiError("snap down"));
    const errored = await result.current.checks.snapPlace("p1", 121.5654, 25.033);
    expect(errored).toEqual({ lng: 121.5654, lat: 25.033, message: null, result: null });
  });

  it("commits self position once after snapping in onPlaceFriend", async () => {
    snapCheck.mockResolvedValueOnce([okSnap("f1", 121.566, 25.034, 80)]);
    const { result, moveIfSelf, commitSelfPosition } = makeHarness((base) =>
      sessionReducer(base, {
        type: "roomEntered",
        code: "1234",
        selfId: "f1",
        friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.55, lat: 25.03, mode: "car" }],
      }),
    );

    await act(async () => {
      await result.current.checks.onPlaceFriend("f1", 121.5654, 25.033);
    });

    expect(commitSelfPosition).toHaveBeenCalledTimes(1);
    expect(commitSelfPosition).toHaveBeenCalledWith(121.566, 25.034);
    expect(moveIfSelf).not.toHaveBeenCalled();
    expect(result.current.session.meeting.friends[0]).toMatchObject({ lng: 121.566, lat: 25.034 });
  });

  it("does not commit self position if snap lands off Taiwan island", async () => {
    snapCheck.mockResolvedValueOnce([okSnap("f1", 118.317, 24.449, 100)]);
    const { result, commitSelfPosition } = makeHarness((base) =>
      sessionReducer(base, {
        type: "roomEntered",
        code: "1234",
        selfId: "f1",
        friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.55, lat: 25.03, mode: "car" }],
      }),
    );

    await act(async () => {
      await result.current.checks.onPlaceFriend("f1", 121.5654, 25.033);
    });

    expect(commitSelfPosition).not.toHaveBeenCalled();
    expect(result.current.checks.offIsland).toBe(true);
  });

  it("rolls back meeting drag and notifies moveIfSelf when dropped off island", () => {
    const { result, moveIfSelf } = makeHarness((base) =>
      sessionReducer(base, {
        type: "roomEntered",
        code: "1234",
        selfId: "f1",
        friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.55, lat: 25.03, mode: "car" }],
      }),
    );

    act(() => {
      result.current.checks.onMoveFriend("f1", 121.56, 25.04);
    });
    expect(result.current.session.meeting.friends[0]).toMatchObject({ lng: 121.56, lat: 25.04 });

    moveIfSelf.mockClear();
    act(() => {
      result.current.checks.onDragRefusedOffIsland();
    });

    expect(result.current.session.meeting.friends[0]).toMatchObject({ lng: 121.55, lat: 25.03 });
    expect(moveIfSelf).toHaveBeenCalledWith("f1", 121.55, 25.03);
    expect(result.current.checks.offIsland).toBe(true);
  });

  it("rolls back fixed drag when dropped off island", () => {
    const { result } = makeHarness((base) => {
      let s = sessionReducer(base, { type: "setMode", mode: "fixed" });
      s = sessionReducer(s, { type: "fixedClick", lng: 121.52, lat: 25.04, name: "台北車站", direct: true });
      return s;
    });

    act(() => {
      result.current.checks.onFixedMove("destination", 121.55, 25.05);
    });
    expect(result.current.session.fixed.destination).toMatchObject({ lng: 121.55, lat: 25.05 });

    act(() => {
      result.current.checks.onDragRefusedOffIsland();
    });

    expect(result.current.session.fixed.destination).toMatchObject({ lng: 121.52, lat: 25.04 });
    expect(result.current.checks.offIsland).toBe(true);
  });

  it("debounces snapCheck by 300ms, flags off-road warnings, and re-checks when coming online", async () => {
    setOnline(false);
    const { result } = makeHarness((base) =>
      sessionReducer(base, { type: "addFriend", lng: 121.51, lat: 25.04, name: "小美", direct: true }),
    );

    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(snapCheck).not.toHaveBeenCalled();

    snapCheck.mockResolvedValueOnce([
      { id: result.current.session.meeting.friends[0]!.id, ok: false, snapped_lng: null, snapped_lat: null, snap_distance_m: null, island: null },
    ]);
    setOnline(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    await act(async () => {
      vi.advanceTimersByTime(299);
    });
    expect(snapCheck).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(snapCheck).toHaveBeenCalledTimes(1);
    expect(result.current.checks.placementBlocked).toBe(true);
    expect(result.current.placementBlockedRef.current).toBe(true);
    expect(Object.keys(result.current.checks.warnings)).toHaveLength(1);
  });

  it("auto-dismisses placement messages after 3500ms and clears searchNote on mode/panel change", () => {
    const { result } = makeHarness();

    act(() => {
      result.current.checks.showPlacementMessage("已移到附近道路");
    });
    expect(result.current.checks.searchNote).toBe("已移到附近道路");

    act(() => {
      result.current.setPanelView("result");
    });
    expect(result.current.checks.searchNote).toBeNull();

    act(() => {
      result.current.checks.onOffIsland(true);
    });
    expect(result.current.checks.offIsland).toBe(true);

    act(() => {
      vi.advanceTimersByTime(3500);
    });
    expect(result.current.checks.offIsland).toBe(false);
  });

  it("computes warnings using destination as reference island in fixed mode", async () => {
    const { result } = makeHarness((base) => {
      let s = sessionReducer(base, { type: "setMode", mode: "fixed" as Mode });
      s = sessionReducer(s, { type: "fixedClick", lng: 121.52, lat: 25.04, name: "台北車站", direct: true });
      s = sessionReducer(s, { type: "fixedClick", lng: 121.54, lat: 25.05, name: "阿明", direct: true });
      return s;
    });
    const friendId = result.current.session.fixed.friends[0]!.id;
    snapCheck.mockResolvedValueOnce([
      okSnap("destination", 121.52, 25.04, 10, 0),
      okSnap(friendId, 121.54, 25.05, 10, 1),
    ]);

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.checks.warnings[friendId]).toBe("和其他人不在同一塊路網，車子到不了");
    expect(result.current.checks.summaryLine).toBe("和其他人不在同一塊路網，車子到不了");
  });
});
