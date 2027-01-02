// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useReducer, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Player } from "../animation/player";
import type { PanelView } from "../chrome/model";
import type { MapRun } from "../map/MapView";
import { emptyPreparedRun } from "../map/prepare";
import {
  forgetRoomSolve,
  loadRoomSolve,
  saveRoomSolve,
  type SavedRoomSolve,
} from "../rooms/roomSolveStorage";
import type { SolveOk } from "../types/api";
import { initialSession, sessionReducer } from "./session";
import { useRoomSolveSync } from "./useRoomSolveSync";

function makeSolveOk(runId = "run-1"): SolveOk {
  return {
    status: "ok",
    run_id: runId,
    objective: "minimax",
    region_bbox: [121.4, 24.9, 121.6, 25.1],
    meeting: { node_id: 1, lat: 25.04, lon: 121.52, county: "臺北市", district: "中正區", name: "台北車站" },
    friends: [
      {
        friend_id: "f1",
        name: "小美",
        color: "#e11d48",
        mode: "car",
        snapped_lon: 121.51,
        snapped_lat: 25.04,
        snap_distance_m: 10,
        distance_m: 1200,
        duration_s: 120,
        path: [
          [121.51, 25.04],
          [121.52, 25.04],
        ],
        visited_nodes: 20,
        explored_edges: 35,
        execution_time_ms: 4,
      },
      {
        friend_id: "f2",
        name: "阿明",
        color: "#2563eb",
        mode: "car",
        snapped_lon: 121.54,
        snapped_lat: 25.05,
        snap_distance_m: 12,
        distance_m: 1500,
        duration_s: 150,
        path: [
          [121.54, 25.05],
          [121.52, 25.04],
        ],
        visited_nodes: 25,
        explored_edges: 40,
        execution_time_ms: 5,
      },
    ],
    total_distance_m: 2700,
    max_distance_m: 1500,
    total_duration_s: 270,
    max_duration_s: 150,
    tie_note: "",
    nearby_places: [],
    shops: [],
    notes: [],
  };
}

function makeResultOnlyRun(result: SolveOk, endLabel?: string, keepResultVisible = false): MapRun {
  const player = new Player([], 6000);
  player.skipToEnd();
  return { result, prepared: emptyPreparedRun(), player, endLabel, animated: false, keepResultVisible };
}

function renderSyncHarness() {
  return renderHook(() => {
    const [session, dispatch] = useReducer(sessionReducer<MapRun>, undefined, initialSession);
    const sessionRef = useRef(session);
    sessionRef.current = session;
    const [shopPick, setShopPick] = useState<{ runId: string; placeId: string } | null>(null);
    const [meetingPanelView, setMeetingPanelView] = useState<PanelView>("edit");
    const sync = useRoomSolveSync({
      roomCode: session.room.code,
      roomSelfId: session.room.selfId,
      meeting: session.meeting,
      shopPick,
      sessionRef,
      dispatch,
      resultOnlyRun: makeResultOnlyRun,
      setShopPick,
      setMeetingPanelView,
    });
    return {
      session,
      dispatch,
      shopPick,
      setShopPick,
      meetingPanelView,
      dispatchRoomAction: sync.dispatchRoomAction,
    };
  });
}

describe("useRoomSolveSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("debounces room solve saves by 250ms and skips re-saving on friend rename", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = renderSyncHarness();

    act(() => {
      result.current.dispatchRoomAction({
        type: "roomEntered",
        code: "1234",
        selfId: "f1",
        friends: [
          { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.04, mode: "car" },
          { id: "f2", slot: 1, name: "阿華", color: "#FF2BD6", lng: 121.54, lat: 25.05, mode: "car" },
        ],
      });
    });

    expect(setItem).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(setItem).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(loadRoomSolve("1234")).toEqual({
      categories: [],
      objective: "minimax",
      result: null,
      selectedShopId: null,
      previous: null,
      friendPoints: [],
    });

    setItem.mockClear();
    act(() => {
      result.current.dispatch({ type: "renameFriend", tab: "meeting", id: "f1", name: "小明改名" });
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(setItem).not.toHaveBeenCalled();
  });

  it("restores saved solve, selected shop, staleness, and result view on roomEntered", () => {
    const solveOk = makeSolveOk("run-restored");
    const saved: SavedRoomSolve = {
      categories: ["cafe"],
      objective: "min_sum",
      result: solveOk,
      selectedShopId: "shop-42",
      previous: {
        objective: "minimax",
        total_distance_m: 3000,
        max_distance_m: 1600,
        total_duration_s: 300,
        max_duration_s: 160,
      },
      friendPoints: [
        { id: "f1", lng: 121.51, lat: 25.04 },
        { id: "f2", lng: 121.54, lat: 25.05 },
      ],
    };
    saveRoomSolve("5678", saved);

    const { result } = renderSyncHarness();
    act(() => {
      result.current.dispatchRoomAction({
        type: "roomEntered",
        code: "5678",
        selfId: "f1",
        friends: [
          { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.04, mode: "car" },
          { id: "f2", slot: 1, name: "阿華", color: "#FF2BD6", lng: 121.58, lat: 25.09, mode: "car" },
        ],
      });
    });

    expect(result.current.meetingPanelView).toBe("result");
    expect(result.current.shopPick).toEqual({ runId: "run-restored", placeId: "shop-42" });
    expect(result.current.session.meeting.categories).toEqual(["cafe"]);
    expect(result.current.session.meeting.objective).toBe("min_sum");
    expect(result.current.session.meeting.run?.result.run_id).toBe("run-restored");
    expect(result.current.session.meeting.stale).toBe(true);
    expect(result.current.session.meeting.previous).toEqual(saved.previous);
  });

  it("cancels pending save, forgets stored solve, and returns to edit view on roomLeft", () => {
    saveRoomSolve("4321", {
      categories: ["restaurant"],
      objective: "minimax",
      result: null,
      selectedShopId: null,
      previous: null,
      friendPoints: [],
    });

    const { result } = renderSyncHarness();
    act(() => {
      result.current.dispatchRoomAction({
        type: "roomEntered",
        code: "4321",
        selfId: "f1",
        friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.04, mode: "car" }],
      });
    });
    act(() => {
      result.current.dispatch({ type: "setCategories", categories: ["cafe"] });
      result.current.dispatchRoomAction({ type: "roomLeft" });
    });

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(loadRoomSolve("4321")).toBeNull();
    expect(result.current.meetingPanelView).toBe("edit");
  });

  it("flushes a pending save immediately on pagehide and visibilitychange hidden", () => {
    const { result } = renderSyncHarness();
    act(() => {
      result.current.dispatchRoomAction({
        type: "roomEntered",
        code: "2468",
        selfId: "f1",
        friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.04, mode: "car" }],
      });
    });
    expect(loadRoomSolve("2468")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(loadRoomSolve("2468")?.categories).toEqual([]);

    act(() => {
      result.current.dispatch({ type: "setCategories", categories: ["cafe"] });
    });
    expect(loadRoomSolve("2468")?.categories).toEqual([]);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(loadRoomSolve("2468")?.categories).toEqual(["cafe"]);
  });

  it("preserves cached result and friendPoints while solving a new run", () => {
    const solveOk = makeSolveOk("run-cached");
    const { result } = renderSyncHarness();

    act(() => {
      result.current.dispatchRoomAction({
        type: "roomEntered",
        code: "9001",
        selfId: "f1",
        friends: [
          { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.04, mode: "car" },
          { id: "f2", slot: 1, name: "阿華", color: "#FF2BD6", lng: 121.54, lat: 25.05, mode: "car" },
        ],
      });
      result.current.dispatch({ type: "runStarted", tab: "meeting", token: 1 });
      result.current.dispatch({ type: "runSucceeded", tab: "meeting", token: 1, run: makeResultOnlyRun(solveOk) });
      result.current.dispatch({ type: "runSettled", tab: "meeting", token: 1 });
      result.current.setShopPick({ runId: "run-cached", placeId: "shop-9" });
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(loadRoomSolve("9001")?.result?.run_id).toBe("run-cached");
    expect(loadRoomSolve("9001")?.selectedShopId).toBe("shop-9");

    act(() => {
      result.current.dispatch({ type: "runStarted", tab: "meeting", token: 2 });
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const saved = loadRoomSolve("9001");
    expect(saved?.result?.run_id).toBe("run-cached");
    expect(saved?.selectedShopId).toBe("shop-9");
    expect(saved?.friendPoints).toEqual([
      { id: "f1", lng: 121.51, lat: 25.04 },
      { id: "f2", lng: 121.54, lat: 25.05 },
    ]);

    forgetRoomSolve("9001");
  });
});
