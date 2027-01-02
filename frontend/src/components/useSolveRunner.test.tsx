// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useReducer, useRef, type Dispatch, type MutableRefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../api/client";
import type { Api } from "../api/client";
import type { MapRun } from "../map/MapView";
import * as graphicsTier from "../map/graphicsTier";
import { emptyPreparedRun } from "../map/prepare";
import { initialSession, sessionReducer, type Mode, type Session, type SessionAction } from "./session";
import { SOLVE_TIMEOUT_MS } from "./solveProgress";
import { useSolveRunner } from "./useSolveRunner";
import type { SolveOk } from "../types/api";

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

function seedMeetingFriends(base: Session<MapRun>): Session<MapRun> {
  let s = sessionReducer(base, { type: "addFriend", lng: 121.51, lat: 25.04, name: "小美", direct: true });
  s = sessionReducer(s, { type: "addFriend", lng: 121.54, lat: 25.05, name: "阿明", direct: true });
  return s;
}

function seedFixedReady(base: Session<MapRun>): Session<MapRun> {
  let s = sessionReducer(base, { type: "setMode", mode: "fixed" });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.52, lat: 25.04, name: "台北車站", direct: true });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.54, lat: 25.05, name: "阿明", direct: true });
  return s;
}

interface HarnessOptions {
  init?: (s: Session<MapRun>) => Session<MapRun>;
  onResultReady?: (tab: Mode) => void;
  onComputeStarted?: () => void;
  onAnimationStart?: () => void;
}

function setupRunner(opts: HarnessOptions = {}) {
  const onResultReady = opts.onResultReady ?? vi.fn();
  const onComputeStarted = opts.onComputeStarted ?? vi.fn();
  const onAnimationStart = opts.onAnimationStart ?? vi.fn();

  const hook = renderHook(() => {
    const [session, dispatch] = useReducer(
      sessionReducer<MapRun>,
      undefined,
      () => (opts.init ? opts.init(initialSession<MapRun>()) : initialSession<MapRun>()),
    );
    const sessionRef = useRef(session);
    sessionRef.current = session;
    const modeRef = useRef(session.mode);
    modeRef.current = session.mode;
    const placementBlockedRef = useRef(false);

    const runner = useSolveRunner({
      session,
      sessionRef,
      modeRef,
      placementBlockedRef,
      dispatch: dispatch as Dispatch<SessionAction<MapRun>>,
      onResultReady,
      onComputeStarted,
      onAnimationStart,
    });

    return {
      session,
      dispatch,
      placementBlockedRef: placementBlockedRef as MutableRefObject<boolean>,
      runner,
    };
  });

  return { ...hook, onResultReady, onComputeStarted, onAnimationStart };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useSolveRunner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("solves a meeting run, produces a result-only MapRun, and notifies result ready", async () => {
    const res = makeSolveOk("meet-1");
    const solve = vi.fn().mockResolvedValue(res);
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result, onResultReady, onComputeStarted } = setupRunner({ init: seedMeetingFriends });

    await act(async () => {
      await result.current.runner.solveMeeting();
    });

    expect(solve).toHaveBeenCalledTimes(1);
    expect(onComputeStarted).toHaveBeenCalledTimes(1);
    expect(onResultReady).toHaveBeenCalledWith("meeting");
    expect(result.current.session.meeting.solving).toBe(false);
    expect(result.current.session.meeting.run?.result.run_id).toBe("meet-1");
    expect(result.current.session.meeting.run?.animated).toBe(false);
    expect(result.current.runner.solvePhase).toBe("idle");
    expect(result.current.runner.showSolveRetry).toBe(false);
  });

  it("solves a fixed-destination run with the destination endLabel", async () => {
    const res = makeSolveOk("fix-1");
    const solve = vi.fn().mockResolvedValue(res);
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result, onResultReady } = setupRunner({ init: seedFixedReady });

    await act(async () => {
      await result.current.runner.solveFixed();
    });

    expect(solve).toHaveBeenCalledTimes(1);
    expect(onResultReady).toHaveBeenCalledWith("fixed");
    expect(result.current.session.fixed.run?.result.run_id).toBe("fix-1");
    expect(result.current.session.fixed.run?.endLabel).toBe("台北車站");
  });

  it("aborts after SOLVE_TIMEOUT_MS, reports timeout error, enables retry, and retries active mode", async () => {
    vi.useFakeTimers();
    const okRes = makeSolveOk("retry-ok");
    let capturedSignal: AbortSignal | undefined;
    const solve = vi
      .fn()
      .mockImplementationOnce((_req: unknown, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      })
      .mockResolvedValueOnce(okRes);
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result } = setupRunner({ init: seedFixedReady });

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.runner.solveFixed();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SOLVE_TIMEOUT_MS);
      await pending;
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.session.fixed.error).toBe(`計算超過 ${SOLVE_TIMEOUT_MS / 1000} 秒，請稍後再試`);
    expect(result.current.runner.showSolveRetry).toBe(true);
    expect(result.current.runner.solvePhase).toBe("idle");

    await act(async () => {
      result.current.runner.retrySolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(solve).toHaveBeenCalledTimes(2);
    expect(result.current.runner.showSolveRetry).toBe(false);
    expect(result.current.session.fixed.run?.result.run_id).toBe("retry-ok");
  });

  it("cancels an in-flight solve without showing a timeout error or retry button", async () => {
    const d = deferred<SolveOk>();
    let capturedSignal: AbortSignal | undefined;
    const solve = vi.fn().mockImplementation((_req: unknown, options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      options?.signal?.addEventListener("abort", () => {
        d.reject(new DOMException("Aborted", "AbortError"));
      });
      return d.promise;
    });
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result } = setupRunner({ init: seedMeetingFriends });

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.runner.solveMeeting();
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.session.meeting.solving).toBe(true);

    await act(async () => {
      result.current.runner.cancelSolve();
      await pending;
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.session.meeting.solving).toBe(false);
    expect(result.current.session.meeting.error).toBeNull();
    expect(result.current.runner.showSolveRetry).toBe(false);
    expect(result.current.runner.solvePhase).toBe("idle");
  });

  it("ignores a superseded run when a newer solve starts before the first settles", async () => {
    const first = deferred<SolveOk>();
    const second = deferred<SolveOk>();
    let firstSignal: AbortSignal | undefined;

    const solve = vi
      .fn()
      .mockImplementationOnce((_req: unknown, options?: { signal?: AbortSignal }) => {
        firstSignal = options?.signal;
        options?.signal?.addEventListener("abort", () => {
          first.reject(new DOMException("Aborted", "AbortError"));
        });
        return first.promise;
      })
      .mockImplementationOnce(() => second.promise);
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result } = setupRunner({ init: seedMeetingFriends });

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.runner.solveMeeting();
    });
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      p2 = result.current.runner.solveMeeting();
    });
    await act(async () => {
      await p1;
    });

    expect(firstSignal?.aborted).toBe(true);
    expect(result.current.session.meeting.error).toBeNull();
    expect(result.current.runner.showSolveRetry).toBe(false);
    expect(result.current.runner.solvePhase).toBe("computing");

    await act(async () => {
      second.resolve(makeSolveOk("run-2"));
      await p2;
    });

    expect(result.current.session.meeting.run?.result.run_id).toBe("run-2");
    expect(result.current.runner.solvePhase).toBe("idle");
  });

  it("loads search animation on demand, deduplicates concurrent calls, and handles slow frames", async () => {
    const res = makeSolveOk("anim-1");
    const solve = vi.fn().mockResolvedValue(res);
    const loadDeferred = deferred<{ playback: never[]; prepared: ReturnType<typeof emptyPreparedRun> }>();
    const loadPreparedRun = vi.fn().mockImplementation(
      (_id: string, _bbox: unknown, onProgress: (pct: number) => void) => {
        onProgress(42);
        return loadDeferred.promise;
      },
    );
    vi.spyOn(client, "getApi").mockResolvedValue({ solve, loadPreparedRun } as unknown as Api);
    const markLowSpy = vi.spyOn(graphicsTier, "markLowGraphics").mockImplementation(() => {});

    const { result, onAnimationStart } = setupRunner({ init: seedMeetingFriends });

    await act(async () => {
      await result.current.runner.solveMeeting();
    });

    let l1!: Promise<void>;
    let l2!: Promise<void>;
    act(() => {
      l1 = result.current.runner.loadAnimation();
      l2 = result.current.runner.loadAnimation();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(loadPreparedRun).toHaveBeenCalledTimes(1);
    expect(result.current.runner.animationLoading).toBe(42);

    await act(async () => {
      loadDeferred.resolve({ playback: [], prepared: emptyPreparedRun() });
      await Promise.all([l1, l2]);
    });

    expect(onAnimationStart).toHaveBeenCalledTimes(1);
    expect(result.current.runner.animationLoading).toBeNull();
    expect(result.current.session.meeting.run?.animated).toBe(true);
    expect(result.current.session.meeting.run?.keepResultVisible).toBe(true);

    act(() => {
      result.current.runner.onSlowFrames("slow");
    });

    expect(markLowSpy).toHaveBeenCalledTimes(1);
    expect(result.current.runner.slowNote).toBe(true);
    expect(result.current.session.meeting.run?.animated).toBe(false);
    expect(result.current.session.meeting.run?.keepResultVisible).toBe(true);
  });

  it("reports animation loading errors on the active run and clears them when requested", async () => {
    const res = makeSolveOk("anim-err");
    const solve = vi.fn().mockResolvedValue(res);
    const loadPreparedRun = vi.fn().mockRejectedValue(new Error("boom"));
    vi.spyOn(client, "getApi").mockResolvedValue({ solve, loadPreparedRun } as unknown as Api);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { result } = setupRunner({ init: seedMeetingFriends });

    await act(async () => {
      await result.current.runner.solveMeeting();
    });

    await act(async () => {
      await result.current.runner.loadAnimation();
    });

    expect(consoleSpy).toHaveBeenCalled();
    expect(result.current.runner.animationLoading).toBeNull();
    expect(result.current.runner.animationError).toBeTruthy();

    act(() => {
      result.current.runner.clearAnimationError();
    });
    expect(result.current.runner.animationError).toBeNull();
  });

  it("sets isNoShop only for the active tab on a no_shop response and clears it on retry or non-no_shop failure", async () => {
    const solve = vi
      .fn()
      .mockResolvedValueOnce({ status: "no_shop", message: "這幾類沒有大家都到得了的店" })
      .mockResolvedValueOnce({ status: "unreachable", message: "無法到達" })
      .mockResolvedValueOnce(makeSolveOk("after-noshop"));
    vi.spyOn(client, "getApi").mockResolvedValue({ solve } as unknown as Api);

    const { result } = setupRunner({ init: seedMeetingFriends });

    await act(async () => {
      await result.current.runner.solveMeeting();
    });
    expect(result.current.runner.isNoShop).toBe(true);

    // Switching tabs hides the other tab's no_shop state.
    act(() => {
      result.current.dispatch({ type: "setMode", mode: "fixed" });
    });
    expect(result.current.runner.isNoShop).toBe(false);

    act(() => {
      result.current.dispatch({ type: "setMode", mode: "meeting" });
    });
    expect(result.current.runner.isNoShop).toBe(true);

    // Non-no_shop failure clears isNoShop.
    await act(async () => {
      await result.current.runner.solveMeeting();
    });
    expect(result.current.runner.isNoShop).toBe(false);

    // Success leaves isNoShop false.
    await act(async () => {
      await result.current.runner.solveMeeting();
    });
    expect(result.current.runner.isNoShop).toBe(false);
  });
});
