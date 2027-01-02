import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject } from "react";
import { Player } from "../animation/player";
import { getApi, type Api } from "../api/client";
import { ApiError, runErrorMessage, solveFailureMessage } from "../api/errors";
import { classifyFunnelMode, trackFunnelEvent } from "../api/metrics";
import { destinationName, toFixedSolveRequest } from "./destination";
import { friendPlaced, toFriendInputs } from "./friends";
import { effectiveMeetingObjective } from "./objective";
import type { Mode, Session, SessionAction } from "./session";
import { SOLVE_TIMEOUT_MS, solveProgressLabel, type SolvePhase } from "./solveProgress";
import { lowGraphics, markLowGraphics, type SlowFrames } from "../map/graphicsTier";
import type { MapRun } from "../map/MapView";
import { emptyPreparedRun, type PreparedRun } from "../map/prepare";
import { prepareRunAsync } from "../map/prepareRunClient";
import { currentColorScheme } from "../theme";
import type { Objective, SolveOk, SolveRequest } from "../types/api";
import type { FriendPlayback } from "../types/playback";

const DEFAULT_ANIMATION_MS = 6000;

export interface UseSolveRunnerOptions {
  session: Session<MapRun>;
  sessionRef: MutableRefObject<Session<MapRun>>;
  modeRef: MutableRefObject<Mode>;
  placementBlockedRef: MutableRefObject<boolean>;
  dispatch: Dispatch<SessionAction<MapRun>>;
  onResultReady: (tab: Mode) => void;
  onComputeStarted: () => void;
  onAnimationStart: () => void;
}

export interface SolveRunner {
  resultOnlyRun: (result: SolveOk, endLabel?: string, keepResultVisible?: boolean) => MapRun;
  solveMeeting: (objectiveOverride?: Objective) => Promise<void>;
  solveFixed: () => Promise<void>;
  loadAnimation: () => Promise<void>;
  onSlowFrames: (kind: SlowFrames) => void;
  cancelSolve: () => void;
  retrySolve: () => void;
  clearAnimationError: () => void;
  waitMessage: string | null;
  solvePhase: SolvePhase;
  solveWaitSeconds: number;
  prepareProgress: number | null;
  showSolveRetry: boolean;
  isNoShop: boolean;
  slowNote: boolean;
  animationLoading: number | null;
  animationError: string | null;
}

/** Fetches a run's roads and playback and prepares them for the map. */
async function fetchPreparedAnimation(
  api: Api,
  result: SolveOk,
  onProgress: (pct: number) => void,
  isCurrent: () => boolean,
): Promise<{ playback: FriendPlayback[]; prepared: PreparedRun } | null> {
  // Both desktop and phone use lighter geometry (LNGLAT_OFFSETS ~1cm precision, sub-pixel
  // simplification, no redundant background roads layer) so panning and playback stay fast.
  const scheme = currentColorScheme();
  if (api.loadPreparedRun) {
    const loaded = await api.loadPreparedRun(result.run_id, result.region_bbox, onProgress, {
      lite: true,
      skipRoads: true,
      scheme,
    });
    return isCurrent() ? loaded : null;
  }
  const [roads, pb] = await Promise.all([api.roads(result.run_id), api.playback(result.run_id)]);
  if (!isCurrent()) return null;
  const prepared = await prepareRunAsync(roads, pb, result.region_bbox, onProgress, {
    lite: true,
    skipRoads: true,
    scheme,
  });
  return isCurrent() ? { playback: pb, prepared } : null;
}

/**
 * Owns solve lifecycle for both meeting and fixed-destination modes:
 * AbortController, timeout, cancellation, retry, superseded-run tracking,
 * elapsed wait timer, and on-demand search animation loading / slow-frame fallback.
 */
export function useSolveRunner({
  session,
  sessionRef,
  modeRef,
  placementBlockedRef,
  dispatch,
  onResultReady,
  onComputeStarted,
  onAnimationStart,
}: UseSolveRunnerOptions): SolveRunner {
  /** Monotonic id of each run. A tab stores the one it is waiting on. */
  const counterRef = useRef(0);
  /** Latest run started per tab. A failure is hidden only when a newer run replaced it. */
  const latestRunRef = useRef<Record<Mode, number>>({ meeting: 0, fixed: 0 });
  /** Run object dispatched via runSucceeded, waiting for React to commit it before switching to result view. */
  const pendingReadyRunRef = useRef<Record<Mode, MapRun | null>>({ meeting: null, fixed: null });
  const solveAbortRef = useRef<AbortController | null>(null);
  const cancelledControllerRef = useRef<AbortController | null>(null);
  const solveOwnerRef = useRef<Mode | null>(null);

  const onResultReadyRef = useRef(onResultReady);
  onResultReadyRef.current = onResultReady;
  const onComputeStartedRef = useRef(onComputeStarted);
  onComputeStartedRef.current = onComputeStarted;
  const onAnimationStartRef = useRef(onAnimationStart);
  onAnimationStartRef.current = onAnimationStart;

  const [waitSeconds, setWaitSeconds] = useState(0);
  const [solvePhase, setSolvePhase] = useState<SolvePhase>("idle");
  const [prepareProgress, setPrepareProgress] = useState<number | null>(null);
  const [showSolveRetry, setShowSolveRetry] = useState(false);
  const [noShopTabs, setNoShopTabs] = useState<Record<Mode, boolean>>({ meeting: false, fixed: false });

  const [animationLoadingState, setAnimationLoadingState] = useState<{
    tab: Mode;
    run: MapRun;
    pct: number;
  } | null>(null);
  const animationLoadingRef = useRef<{ tab: Mode; run: MapRun } | null>(null);
  const [animationErrorState, setAnimationErrorState] = useState<{
    tab: Mode;
    run: MapRun;
    message: string;
  } | null>(null);
  const [slowNote, setSlowNote] = useState(false);

  useEffect(() => {
    if (solvePhase !== "computing") {
      setWaitSeconds(0);
      return;
    }
    const started = performance.now();
    const id = window.setInterval(() => {
      setWaitSeconds(Math.floor((performance.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [solvePhase]);

  const { run: meetingRun, token: meetingToken } = session.meeting;
  const { run: fixedRun, token: fixedToken } = session.fixed;
  useEffect(() => {
    const slots = [
      { tab: "meeting" as const, run: meetingRun, token: meetingToken },
      { tab: "fixed" as const, run: fixedRun, token: fixedToken },
    ];
    for (const slot of slots) {
      const pending = pendingReadyRunRef.current[slot.tab];
      if (pending === null) continue;
      if (slot.run === pending) {
        pendingReadyRunRef.current[slot.tab] = null;
        onResultReadyRef.current(slot.tab);
      } else if (slot.token === 0) {
        pendingReadyRunRef.current[slot.tab] = null;
      }
    }
  }, [meetingRun, meetingToken, fixedRun, fixedToken]);

  /** The result alone, already finished: routes and pins, no search to draw. */
  const resultOnlyRun = useCallback((result: SolveOk, endLabel?: string, keepResultVisible = false): MapRun => {
    const player = new Player([], DEFAULT_ANIMATION_MS);
    player.skipToEnd();
    return { result, prepared: emptyPreparedRun(), player, endLabel, animated: false, keepResultVisible };
  }, []);

  const superseded = useCallback((tab: Mode, token: number) => latestRunRef.current[tab] !== token, []);

  const beginRun = useCallback(
    (tab: Mode): number => {
      const token = ++counterRef.current;
      latestRunRef.current[tab] = token;
      pendingReadyRunRef.current[tab] = null;
      setSlowNote(false);
      setNoShopTabs((prev) => (prev[tab] ? { ...prev, [tab]: false } : prev));
      setAnimationErrorState((prev) => (prev && prev.tab === tab ? null : prev));
      dispatch({ type: "runStarted", tab, token });
      onComputeStartedRef.current();
      return token;
    },
    [dispatch],
  );

  const runSolve = useCallback(
    async (tab: Mode, req: SolveRequest, endLabel?: string): Promise<void> => {
      setShowSolveRetry(false);
      solveAbortRef.current?.abort();
      cancelledControllerRef.current = null;
      solveOwnerRef.current = tab;
      setSolvePhase("computing");
      setPrepareProgress(null);
      const token = beginRun(tab);
      const controller = new AbortController();
      solveAbortRef.current = controller;
      const timeout = window.setTimeout(() => controller.abort(), SOLVE_TIMEOUT_MS);
      try {
        const api = await getApi();
        const res = await api.solve(req, { signal: controller.signal });
        if (res.status !== "ok") {
          if (superseded(tab, token)) return;
          setNoShopTabs((prev) => ({ ...prev, [tab]: res.status === "no_shop" }));
          dispatch({ type: "runFailed", tab, token, error: solveFailureMessage(res) });
          return;
        }
        if (superseded(tab, token)) return;
        trackFunnelEvent({
          event: "solve_ok",
          mode: classifyFunnelMode(req.friends.map((f) => f.mode)),
          room: tab === "meeting" && sessionRef.current.room.selfId !== null,
        });
        const run = resultOnlyRun(res, endLabel);
        pendingReadyRunRef.current[tab] = run;
        dispatch({ type: "runSucceeded", tab, token, run });
      } catch (e) {
        if (superseded(tab, token)) return;
        if (e instanceof DOMException && e.name === "AbortError") {
          if (cancelledControllerRef.current !== controller) {
            dispatch({
              type: "runFailed",
              tab,
              token,
              error: `計算超過 ${SOLVE_TIMEOUT_MS / 1000} 秒，請稍後再試`,
            });
            setShowSolveRetry(true);
          }
          return;
        }
        if (!(e instanceof ApiError)) console.error(e);
        dispatch({ type: "runFailed", tab, token, error: runErrorMessage(e) });
      } finally {
        window.clearTimeout(timeout);
        if (solveAbortRef.current === controller) {
          solveAbortRef.current = null;
          solveOwnerRef.current = null;
          setSolvePhase("idle");
          setPrepareProgress(null);
        }
        if (cancelledControllerRef.current === controller) cancelledControllerRef.current = null;
        dispatch({ type: "runSettled", tab, token });
      }
    },
    [beginRun, dispatch, resultOnlyRun, sessionRef, superseded],
  );

  const solveMeeting = useCallback(
    async (objectiveOverride?: Objective): Promise<void> => {
      const meeting = sessionRef.current.meeting;
      if (meeting.friends.filter(friendPlaced).length < 2 || placementBlockedRef.current) return;
      const objective = effectiveMeetingObjective(
        meeting.friends.length,
        objectiveOverride ?? meeting.objective,
      );
      await runSolve("meeting", {
        friends: toFriendInputs(meeting.friends),
        objective,
        categories: meeting.categories,
      });
    },
    [placementBlockedRef, runSolve, sessionRef],
  );

  const solveFixed = useCallback(async (): Promise<void> => {
    const fixed = sessionRef.current.fixed;
    const req = toFixedSolveRequest(fixed.friends, fixed.destination);
    if (req === null || placementBlockedRef.current) return;
    await runSolve("fixed", req, destinationName(fixed.destination));
  }, [placementBlockedRef, runSolve, sessionRef]);

  const cancelSolve = useCallback(() => {
    const controller = solveAbortRef.current;
    cancelledControllerRef.current = controller;
    const tab = solveOwnerRef.current ?? modeRef.current;
    controller?.abort();
    solveAbortRef.current = null;
    solveOwnerRef.current = null;
    setSolvePhase("idle");
    setPrepareProgress(null);
    const token = sessionRef.current[tab].token;
    if (token !== 0) dispatch({ type: "runSettled", tab, token });
  }, [dispatch, modeRef, sessionRef]);

  const retrySolve = useCallback(() => {
    setShowSolveRetry(false);
    if (modeRef.current === "fixed") void solveFixed();
    else void solveMeeting();
  }, [modeRef, solveFixed, solveMeeting]);

  /** 播放搜尋動畫 on a result-only run: load the search and play it, the result stays meanwhile. */
  const loadAnimation = useCallback(async (): Promise<void> => {
    const tab = modeRef.current;
    const from = sessionRef.current[tab].run;
    if (from === null || from.animated !== false) return;
    if (
      animationLoadingRef.current !== null &&
      animationLoadingRef.current.tab === tab &&
      animationLoadingRef.current.run === from
    ) {
      return;
    }
    animationLoadingRef.current = { tab, run: from };
    setAnimationLoadingState({ tab, run: from, pct: 0 });
    setAnimationErrorState((prev) => (prev && prev.tab === tab && prev.run === from ? null : prev));
    try {
      const api = await getApi();
      const loaded = await fetchPreparedAnimation(
        api,
        from.result,
        (pct) => {
          setAnimationLoadingState((prev) =>
            prev && prev.tab === tab && prev.run === from ? { tab, run: from, pct } : prev,
          );
        },
        () => sessionRef.current[tab].run === from,
      );
      if (loaded === null) return;
      const player = new Player(loaded.playback, DEFAULT_ANIMATION_MS);
      player.play(performance.now());
      setSlowNote(false);
      onAnimationStartRef.current();
      dispatch({
        type: "runReplaced",
        tab,
        from,
        run: {
          ...from,
          prepared: loaded.prepared,
          player,
          animated: true,
          keepResultVisible: true,
          timeSliced: lowGraphics(),
        },
      });
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      if (sessionRef.current[tab].run === from) {
        setAnimationErrorState({ tab, run: from, message: runErrorMessage(e) });
      }
    } finally {
      if (animationLoadingRef.current?.tab === tab && animationLoadingRef.current?.run === from) {
        animationLoadingRef.current = null;
      }
      setAnimationLoadingState((prev) => (prev && prev.tab === tab && prev.run === from ? null : prev));
    }
  }, [dispatch, modeRef, sessionRef]);

  /** Frames came far too slowly: jump to the result and stop drawing the search. */
  const onSlowFrames = useCallback(
    (kind: SlowFrames) => {
      // Steadily slow frames say this device cannot draw it; one stall only stops this run.
      if (kind === "slow") markLowGraphics();
      const tab = modeRef.current;
      const from = sessionRef.current[tab].run;
      if (from === null || from.animated === false) return;
      setSlowNote(true);
      dispatch({ type: "runReplaced", tab, from, run: resultOnlyRun(from.result, from.endLabel, true) });
    },
    [dispatch, modeRef, resultOnlyRun, sessionRef],
  );

  const clearAnimationError = useCallback(() => {
    setAnimationErrorState(null);
  }, []);

  const activeRun = session[session.mode].run;
  const animationLoading =
    activeRun !== null &&
    animationLoadingState !== null &&
    animationLoadingState.tab === session.mode &&
    animationLoadingState.run === activeRun
      ? animationLoadingState.pct
      : null;

  const animationError =
    activeRun !== null &&
    animationErrorState !== null &&
    animationErrorState.tab === session.mode &&
    animationErrorState.run === activeRun
      ? animationErrorState.message
      : null;

  const waitMessage = solveProgressLabel(solvePhase, waitSeconds, prepareProgress);

  return {
    resultOnlyRun,
    solveMeeting,
    solveFixed,
    loadAnimation,
    onSlowFrames,
    cancelSolve,
    retrySolve,
    clearAnimationError,
    waitMessage,
    solvePhase,
    solveWaitSeconds: waitSeconds,
    prepareProgress,
    showSolveRetry,
    isNoShop: noShopTabs[session.mode] && session[session.mode].error !== null,
    slowNote,
    animationLoading,
    animationError,
  };
}
