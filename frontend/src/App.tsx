import { startTransition, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { usePlayer } from "./animation/usePlayer";
import { getApi } from "./api/client";
import { sheetReducer } from "./components/sheet";
import {
  destinationMarker,
  fixedSummary,
  toFixedSolveRequest,
} from "./components/destination";
import { formatKm } from "./components/format";
import { travelTimeText } from "./components/resultView";
import { hasUnreadUpdate, markUpdateSeen } from "./changelog";
import ChangelogDialog from "./components/ChangelogDialog";
import FriendActionMenu, { type FriendMenuRequest } from "./components/FriendActionMenu";
import type { DemoPreset } from "./components/demoPresets";
import OnboardingCards, { hasSeenOnboarding, markOnboardingSeen } from "./components/OnboardingCards";
import { friendPlaced, withFriendNames } from "./components/friends";
import { locateUserPosition } from "./components/locateUserPosition";
import type { StepMode } from "./components/PlaybackControls";
import { defaultTarget, suggestionCenter, type SearchTarget } from "./components/search";
import type { ShopCategoryId } from "./components/shopCategories";
import { roomCodeFromPath } from "./rooms/roomLink";
import { useRoom } from "./rooms/useRoom";
import { onTaiwanIsland } from "./map/island";
import { initialSession, sessionReducer, type Mode } from "./components/session";
import { useGooglePlaceId } from "./components/useGooglePlaceId";
import { usePlacementChecks } from "./components/usePlacementChecks";
import { useRoomSolveSync, type ShopPick } from "./components/useRoomSolveSync";
import { useSolveRunner } from "./components/useSolveRunner";
import { OBJECTIVE_LABEL, effectiveMeetingObjective } from "./components/objective";
import { applySelectedShop } from "./components/shops";
import DesktopChrome from "./chrome/DesktopChrome";
import PhoneChrome from "./chrome/PhoneChrome";
import { fitPadding } from "./chrome/fitPadding";
import { graphStatusText, type ChromeModel, type PanelView } from "./chrome/model";
import MapView, { type CameraRequest, type MapRun } from "./map/MapView";
import { scrollBehavior } from "./map/motion";
import { selectedPointLabel } from "./map/pointLabel";
import { meetingTitle } from "./map/routeGeometry";
import type { GraphStatus, MetroRoute, Objective, TravelMode, ViewBox } from "./types/api";
import "./styles.css";

const GPS_ONLY_ROOM_MESSAGE = "此房間僅限 GPS 定位，請按「用我的位置」";

function objectiveLabel(objective: Objective): string {
  return OBJECTIVE_LABEL[objective];
}

const PHONE_QUERY = "(max-width: 960px)";

function matchesPhone(): boolean {
  return typeof window !== "undefined" && window.matchMedia(PHONE_QUERY).matches;
}

/** True while the viewport is phone-sized; follows resizes and rotations. */
function useIsPhone(): boolean {
  const [isPhone, setIsPhone] = useState(matchesPhone);
  useEffect(() => {
    const mql = window.matchMedia(PHONE_QUERY);
    const onChange = () => setIsPhone(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return isPhone;
}

export default function App() {
  const isPhone = useIsPhone();
  const isPhoneRef = useRef(isPhone);
  isPhoneRef.current = isPhone;
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window === "undefined" ? 844 : window.innerHeight,
  );
  useEffect(() => {
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [sheetSize, dispatchSheet] = useReducer(sheetReducer, "collapsed");
  const [controlsHost, setControlsHost] = useState<HTMLElement | null>(null);
  const [session, dispatch] = useReducer(sessionReducer<MapRun>, undefined, initialSession);
  /** Mirrors session so a solve can tell, after an await, that its tab has moved on. */
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [stepMode, setStepMode] = useState<StepMode>("node");
  const [categoryDraft, setCategoryDraft] = useState<ShopCategoryId[] | null>(null);
  const expandAfterApplyRef = useRef(false);
  const [graph, setGraph] = useState<GraphStatus | "unreachable" | null>(null);
  const [metroRoutes, setMetroRoutes] = useState<MetroRoute[]>([]);
  /** Camera planner request; seq makes a repeat of the same kind of event run again. */
  const [camera, setCamera] = useState<CameraRequest | null>(null);
  const [drawingRoutes, setDrawingRoutes] = useState(false);
  /** Mirrors whether any placement warning blocks solving; synced by usePlacementChecks. */
  const placementBlockedRef = useRef(false);
  /** Desktop right card. Collapsed, it is not on the map. */
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [highlightedFriendId, setHighlightedFriendId] = useState<string | null>(null);
  const [friendMenu, setFriendMenu] = useState<FriendMenuRequest | null>(null);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(
    () => !hasSeenOnboarding() && roomCodeFromPath(window.location.pathname) === null,
  );
  const openOnboarding = () => setOnboardingOpen(true);
  const closeOnboarding = () => {
    markOnboardingSeen();
    setOnboardingOpen(false);
  };
  const [unreadUpdate, setUnreadUpdate] = useState(() => hasUnreadUpdate());
  const openChangelog = () => {
    markUpdateSeen();
    setUnreadUpdate(false);
    setChangelogOpen(true);
  };
  const dismissUpdate = () => {
    markUpdateSeen();
    setUnreadUpdate(false);
  };
  const [pendingDemoSeq, setPendingDemoSeq] = useState(0);
  const onLoadDemo = (preset: DemoPreset) => {
    if (sessionRef.current.room.selfId !== null) return;
    setCategoryDraft(null);
    setShopPick(null);
    setHighlightedFriendId(null);
    dispatch({
      type: "loadDemo",
      friends: preset.friends,
      categories: [...preset.categories],
    });
    if (isPhone) dispatchSheet({ type: "set", size: "half" });
    setPendingDemoSeq((seq) => seq + 1);
  };
  const [panelView, setPanelView] = useState<Record<Mode, PanelView>>({ meeting: "edit", fixed: "edit" });
  const modeRef = useRef<Mode>(session.mode);
  modeRef.current = session.mode;
  const onResultReady = useCallback((tab: Mode) => {
    setPanelView((prev) => ({ ...prev, [tab]: "result" }));
  }, []);
  const onComputeStarted = useCallback(() => {
    setCamera((prev) => ({ event: "compute-started", seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const onAnimationStart = useCallback(() => {
    if (isPhoneRef.current) dispatchSheet({ type: "set", size: "collapsed" });
  }, []);
  const solveRunner = useSolveRunner({
    session,
    sessionRef,
    modeRef,
    placementBlockedRef,
    dispatch,
    onResultReady,
    onComputeStarted,
    onAnimationStart,
  });
  const { resultOnlyRun } = solveRunner;
  useEffect(() => {
    if (pendingDemoSeq === 0) return;
    if (sessionRef.current.meeting.friends.filter(friendPlaced).length < 2) return;
    void solveRunner.solveMeeting();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once per demo click after state commits
  }, [pendingDemoSeq]);
  const viewboxRef = useRef<(() => ViewBox | null) | null>(null);
  const [shopPick, setShopPick] = useState<ShopPick>(null);
  const setMeetingPanelView = useCallback((view: PanelView) => {
    setPanelView((prev) => ({ ...prev, meeting: view }));
  }, []);
  const { dispatchRoomAction } = useRoomSolveSync({
    roomCode: session.room.code,
    roomSelfId: session.room.selfId,
    meeting: session.meeting,
    shopPick,
    sessionRef,
    dispatch,
    resultOnlyRun,
    setShopPick,
    setMeetingPanelView,
  });
  const roomPath = useMemo(() => roomCodeFromPath(window.location.pathname), []);
  const [roomOpen, setRoomOpen] = useState(() => roomPath !== null && roomPath !== "invalid");
  const roomApi = useRoom(
    dispatchRoomAction,
    session.room.code,
    session.room.selfId,
    () => {
      const [lng, lat] = suggestionCenter(viewboxRef.current?.() ?? null);
      return { lng, lat };
    },
    roomPath,
    session.room.hostId,
    session.room.locationMode,
    { onOpenChange: setRoomOpen },
  );

  const mode = session.mode;
  const active = session[mode];
  const friends = mode === "fixed" ? session.fixed.friends : session.meeting.friends;
  const gpsOnlyRoom = mode === "meeting" && session.room.selfId !== null && session.room.locationMode === "gps";
  const lockedFriendIds = useMemo(() => {
    const selfId = session.room.selfId;
    if (selfId === null) return undefined;
    const locked = new Set<string>();
    for (const friend of session.meeting.friends) {
      if (gpsOnlyRoom || friend.id !== selfId) locked.add(friend.id);
    }
    return locked;
  }, [session.room.selfId, session.meeting.friends, gpsOnlyRoom]);
  const destination = session.fixed.destination;
  const objective = session.meeting.objective;
  const notice = active.notice;
  const error = active.error;
  const solving = active.solving;
  const run = active.run;
  const lastRemoved = mode === "meeting" ? session.meeting.lastRemoved : session.fixed.lastRemoved;

  useEffect(() => {
    setPanelView((prev) => {
      const nextMeeting: PanelView = session.meeting.run === null ? "edit" : prev.meeting;
      const nextFixed: PanelView = session.fixed.run === null ? "edit" : prev.fixed;
      if (nextMeeting === prev.meeting && nextFixed === prev.fixed) return prev;
      return { meeting: nextMeeting, fixed: nextFixed };
    });
  }, [session.meeting.run, session.fixed.run]);

  usePlayer(run?.player ?? null);

  useEffect(() => {
    getApi()
      .then((api) => api.graphStatus())
      .then(setGraph)
      .catch(() => setGraph("unreachable"));
  }, []);

  useEffect(() => {
    let alive = true;
    getApi()
      .then((api) => api.metroRoutes())
      .then((routes) => {
        if (alive) setMetroRoutes(routes);
      })
      .catch(() => {
        if (alive) setMetroRoutes([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const onMode = (m: Mode) => {
    if (m === mode) return;
    const leaving = session[mode].run?.player;
    if (leaving && (leaving.status === "playing" || leaving.status === "paused")) leaving.skipToEnd();
    if (m !== "meeting") setRoomOpen(false);
    solveRunner.clearAnimationError();
    setCategoryDraft(null);
    dispatch({ type: "setMode", mode: m });
    setCamera((prev) => ({ event: "tab-switched", seq: (prev?.seq ?? 0) + 1 }));
  };

  const onAddFriend = (lng: number, lat: number, name?: string, direct?: boolean) => {
    dispatch({ type: "addFriend", lng, lat, name, direct });
  };

  const moveIfSelf = roomApi.moveIfSelf;
  const commitSelfPosition = roomApi.commitSelfPosition;
  const currentPanelView = panelView[mode];
  const {
    searchNote,
    offIsland,
    showPlacementMessage,
    onOffIsland,
    snapPlace,
    mergePlacementCheck,
    onMoveFriend,
    onPlaceFriend,
    onFixedMove,
    onPlaceFixed,
    onDragRefusedOffIsland,
    warnings,
    placementBlocked,
    summaryLine,
  } = usePlacementChecks({
    session,
    sessionRef,
    mode,
    panelView: currentPanelView,
    placementBlockedRef,
    dispatch,
    moveIfSelf,
    commitSelfPosition,
  });

  // First click places the destination; later clicks add a friend. `name` only names that friend.
  const onFixedMapClick = (lng: number, lat: number, name?: string, direct?: boolean) => {
    dispatch({ type: "fixedClick", lng, lat, name, direct });
  };

  const onResetDestination = () => {
    dispatch({ type: "resetDestination" });
  };

  const fixedMarkers = useMemo(() => [...destinationMarker(destination), ...friends], [destination, friends]);

  const isGpsOnlyMeetingRoom = () =>
    modeRef.current === "meeting" &&
    sessionRef.current.room.selfId !== null &&
    sessionRef.current.room.locationMode === "gps";

  // A search pick is named and applied immediately. Map clicks stay unnamed and wait for confirmation.
  // A pick within 2 km of a road is moved onto that road; any snap error places the original point.
  const onMapClick = (lng: number, lat: number) => {
    if (isGpsOnlyMeetingRoom()) {
      showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
      return;
    }
    void (async () => {
      if (!onTaiwanIsland(lng, lat)) {
        showPlacementMessage("off-island");
        return;
      }
      const placed = await snapPlace("map", lng, lat);
      if (isGpsOnlyMeetingRoom()) {
        showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
        return;
      }
      if (!onTaiwanIsland(placed.lng, placed.lat)) {
        showPlacementMessage("off-island");
        return;
      }
      const tab = modeRef.current;
      if (tab === "fixed") onFixedMapClick(placed.lng, placed.lat, undefined, true);
      else {
        onAddFriend(placed.lng, placed.lat, undefined, sessionRef.current[tab].run !== null ? undefined : true);
        const selfId = sessionRef.current.room.selfId;
        if (selfId !== null) {
          commitSelfPosition(placed.lng, placed.lat);
          mergePlacementCheck("meeting", selfId, placed.lng, placed.lat, placed.result);
        }
      }
      showPlacementMessage(placed.message);
    })();
  };

  const onSearchPick = async (lng: number, lat: number, name: string, target: SearchTarget, fromGps = false) => {
    if (!fromGps && isGpsOnlyMeetingRoom()) {
      showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
      return;
    }
    if (!onTaiwanIsland(lng, lat)) {
      showPlacementMessage("off-island");
      return;
    }
    setCamera((prev) => ({
      event: "search-fly",
      center: [lng, lat],
      seq: (prev?.seq ?? 0) + 1,
    }));
    const pickMode = mode;
    const placed = await snapPlace("search", lng, lat);
    if (modeRef.current !== pickMode) return;
    if (!fromGps && isGpsOnlyMeetingRoom()) {
      showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
      return;
    }
    if (!onTaiwanIsland(placed.lng, placed.lat)) {
      showPlacementMessage("off-island");
      return;
    }
    if (target === "friend") {
      onAddFriend(placed.lng, placed.lat, name, true);
      commitSelfPosition(placed.lng, placed.lat);
      const selfId = sessionRef.current.room.selfId;
      if (selfId !== null) mergePlacementCheck("meeting", selfId, placed.lng, placed.lat, placed.result);
    } else dispatch({ type: "fixedClick", lng: placed.lng, lat: placed.lat, name, direct: true, as: target });
    setCamera((prev) => ({ event: "search-pick", seq: (prev?.seq ?? 0) + 1 }));
    showPlacementMessage(placed.message);
  };

  // Renaming keeps the current run (and any solve in flight); its names are overlaid below.
  const onRename = (id: string, name: string) => {
    dispatch({ type: "renameFriend", tab: mode, id, name });
    if (mode === "meeting") roomApi.renameIfSelf(id, name);
  };

  const onRemove = (id: string) => {
    dispatch({ type: "removeFriend", tab: mode, id });
  };

  const onChangeMode = (id: string, nextMode: TravelMode) => {
    dispatch({ type: "setFriendMode", tab: mode, id, mode: nextMode });
    if (mode === "meeting") roomApi.setModeIfSelf(id, nextMode);
  };

  const onObjective = (o: Objective) => {
    const meetingRun = session.meeting.run;
    dispatch({
      type: "setObjective",
      objective: o,
      ...(meetingRun
        ? {
            summary: {
              total_distance_m: meetingRun.result.total_distance_m,
              max_distance_m: meetingRun.result.max_distance_m,
              total_duration_s: meetingRun.result.total_duration_s ?? null,
              max_duration_s: meetingRun.result.max_duration_s ?? null,
            },
          }
        : {}),
    });
    if (panelView.meeting !== "edit" && session.meeting.friends.length >= 2 && meetingRun) {
      void solveRunner.solveMeeting(o);
    }
  };

  // Room seats that have not been placed yet are left out of the solve, so they do not count.
  const tooFew = friends.filter(friendPlaced).length < 2;
  const isFixed = mode === "fixed";

  const selectedShopId = shopPick !== null && run !== null && shopPick.runId === run.result.run_id ? shopPick.placeId : null;

  /** The run's result as shown, with the friends' current names and the chosen shop. */
  const shownResult = useMemo(() => {
    if (run === null) return null;
    const base = applySelectedShop(withFriendNames(run.result, friends), selectedShopId);
    const endLabel = run.endLabel?.trim();
    if (
      mode === "fixed" &&
      endLabel &&
      endLabel !== "目的地" &&
      endLabel !== "我的位置" &&
      !base.meeting.name?.trim()
    ) {
      return { ...base, meeting: { ...base.meeting, name: endLabel } };
    }
    return base;
  }, [run, friends, selectedShopId, mode]);

  const finished = run?.player.status === "finished";
  const pointGooglePlaceId = useGooglePlaceId(finished && shownResult ? shownResult.meeting : null);
  const pointLabel = useMemo(
    () =>
      finished && shownResult
        ? selectedPointLabel({ ...shownResult.meeting, googlePlaceId: pointGooglePlaceId })
        : null,
    [finished, shownResult, pointGooglePlaceId],
  );

  // On phones, bring the sheet to half once per run when its result appears, so the route draw-on is visible.
  const collapsedForRun = useRef<string | null>(null);
  useEffect(() => {
    const runId = run?.result.run_id ?? null;
    if (!run || !finished || runId === null || collapsedForRun.current === runId) return;
    collapsedForRun.current = runId;
    if (isPhone) {
      if (expandAfterApplyRef.current) {
        expandAfterApplyRef.current = false;
        dispatchSheet({ type: "set", size: "expanded" });
      } else {
        dispatchSheet({ type: "resultShown" });
      }
    }
  }, [run, finished, isPhone]);

  // On phones, a new error raises the sheet so the whole message is readable above the tab bar.
  const activeError = active.error;
  useEffect(() => {
    if (isPhone && activeError) dispatchSheet({ type: "resultShown" });
  }, [activeError, isPhone]);

  // Entering a room (a link, the join form, or F5 rejoining): show everyone in it.
  // On a phone the sheet drops to its short strip so the map is what you see.
  const roomSelfId = session.room.selfId;
  useEffect(() => {
    if (roomSelfId === null) return;
    if (isPhone && !sessionRef.current.meeting.run) dispatchSheet({ type: "set", size: "collapsed" });
    setCamera((prev) => ({ event: "room-entered", seq: (prev?.seq ?? 0) + 1 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per seat, not again when isPhone flips
  }, [roomSelfId]);

  const resultRef = useRef<HTMLDivElement>(null);
  const scrolledForRun = useRef<string | null>(null);
  useEffect(() => {
    const runId = run?.result.run_id ?? null;
    if (!run || !finished || runId === null || scrolledForRun.current === runId) return;
    if (currentPanelView !== "result" || resultRef.current === null) return;
    scrolledForRun.current = runId;
    resultRef.current.scrollIntoView({ block: "start", behavior: scrollBehavior() });
  }, [run, finished, currentPanelView]);

  // Dismiss the undo toast for the tab that is showing it.
  useEffect(() => {
    if (lastRemoved === null) return;
    const tab = mode;
    const timer = window.setTimeout(() => dispatch({ type: "dismissUndo", tab }), 8000);
    return () => window.clearTimeout(timer);
  }, [lastRemoved, mode]);

  const canRecalculate = !placementBlocked && (isFixed ? toFixedSolveRequest(friends, destination) !== null : !tooFew);

  const onRecalculate = () => {
    if (isFixed) return solveRunner.solveFixed();
    return solveRunner.solveMeeting();
  };

  const pendingLabel = mode === "meeting" || destination !== null ? "在這裡加人" : "放目的地";

  const summary =
    finished && isFixed && shownResult
      ? fixedSummary(shownResult)
      : finished && shownResult
        ? `集合點：${meetingTitle(shownResult)} · 總距離 ${formatKm(shownResult.total_distance_m)}`
        : isFixed
          ? `到指定地點 · ${friends.length} 人`
          : `找集合點 · ${friends.length} 位朋友`;

  const compareText = session.meeting.previous
    ? `改用「${objectiveLabel(session.meeting.previous.objective)}」時：最遠${travelTimeText(session.meeting.previous.max_duration_s, session.meeting.previous.max_distance_m)}（${formatKm(session.meeting.previous.max_distance_m)}），總距離 ${formatKm(session.meeting.previous.total_distance_m)}`
    : null;

  const effectiveObjective =
    mode === "meeting" ? effectiveMeetingObjective(session.meeting.friends.length, objective) : objective;

  const effectiveView: PanelView =
    run !== null && shownResult !== null && panelView[mode] === "result" ? "result" : "edit";

  const model: ChromeModel = {
    view: {
      mode,
      onMode,
      panel: effectiveView,
      onEditConditions: () => {
        if (mode === "meeting" && categoryDraft !== null) {
          dispatch({ type: "setCategories", categories: categoryDraft });
          setCategoryDraft(null);
        }
        setPanelView((prev) => ({ ...prev, [mode]: "edit" }));
      },
      onShowResult: () => {
        if (run !== null && shownResult !== null) {
          setPanelView((prev) => ({ ...prev, [mode]: "result" }));
          if (isPhone && sheetSize === "collapsed") dispatchSheet({ type: "resultShown" });
        }
      },
      sheetSize,
      onSheet: dispatchSheet,
      graphText: graphStatusText(graph),
      hasUnreadUpdate: unreadUpdate,
      onOpenChangelog: openChangelog,
      onDismissUpdate: dismissUpdate,
      onOpenOnboarding: openOnboarding,
      onLoadDemo,
    },
    search: {
      note: searchNote,
      offIsland,
      onOffIsland,
      onPick: onSearchPick,
      getViewbox: () => viewboxRef.current?.() ?? null,
      points: {
        hasDestination: destination !== null,
        friendCount: friends.length,
        inRoom: session.room.selfId !== null,
      },
      onUseMyLocation: () => {
        locateUserPosition({
          onStatus: showPlacementMessage,
          onLocate: (lng, lat) => {
            const target = defaultTarget(modeRef.current, {
              hasDestination: sessionRef.current.fixed.destination !== null,
              friendCount:
                modeRef.current === "meeting"
                  ? sessionRef.current.meeting.friends.length
                  : sessionRef.current.fixed.friends.length,
            });
            void onSearchPick(lng, lat, "我的位置", target, true);
          },
        });
      },
    },
    friends: {
      list: friends,
      onRename,
      onRemove,
      onChangeMode,
      warnings,
      notice,
      undo:
        lastRemoved !== null
          ? { name: lastRemoved.friend.name || "這位", onUndo: () => dispatch({ type: "undoRemove", tab: mode }) }
          : null,
      summaryLine,
      placementBlocked: placementBlocked && (isFixed ? toFixedSolveRequest(friends, destination) !== null : !tooFew),
      destination,
      onResetDestination,
      showOneMoreHint: mode === "meeting" && friends.length === 1,
      meetingFriendCount: session.meeting.friends.filter(friendPlaced).length,
      onCopyMeetingFriends: () => {
        dispatch({ type: "copyMeetingFriendsToFixed" });
      },
      highlightedId: highlightedFriendId,
      onHighlight: setHighlightedFriendId,
      onOpenMenu: (id, pos) => setFriendMenu({ friendId: id, x: pos.x, y: pos.y }),
    },
    solve: {
      isFixed,
      solving,
      canSolve: !tooFew && !placementBlocked,
      onSolve: () => void solveRunner.solveMeeting(),
      canFixed: toFixedSolveRequest(friends, destination) !== null && !placementBlocked,
      onFixedSolve: () => void solveRunner.solveFixed(),
      canRecalculate,
      onRecalculate,
      objective: effectiveObjective,
      onObjective,
      categories: session.meeting.categories,
      categoryDraft,
      onDraftCategories: (next) => {
        setCategoryDraft(next === null ? null : [...next]);
      },
      onToggleCategory: (id) => {
        setCategoryDraft(null);
        dispatch({ type: "toggleCategory", id });
        setShopPick(null);
      },
      onApplyCategories: (categories) => {
        setCategoryDraft(null);
        dispatch({ type: "setCategories", categories: [...categories] });
        setShopPick(null);
        if (isPhone && categories.length > 0) {
          expandAfterApplyRef.current = true;
          dispatchSheet({ type: "set", size: "expanded" });
        }
        queueMicrotask(() => {
          if (
            sessionRef.current.meeting.friends.filter(friendPlaced).length >= 2 &&
            !placementBlockedRef.current
          ) {
            void solveRunner.solveMeeting();
          }
        });
      },
      error,
      isNoShop: solveRunner.isNoShop,
      waitMessage: solveRunner.waitMessage,
      phase: solveRunner.solvePhase,
      waitSeconds: solveRunner.solveWaitSeconds,
      prepareProgress: solveRunner.prepareProgress,
      onCancel: solving ? solveRunner.cancelSolve : null,
      onRetry: solveRunner.showSolveRetry ? solveRunner.retrySolve : null,
      showRetry: solveRunner.showSolveRetry,
    },
    result: {
      run,
      shown: shownResult,
      stale: active.stale,
      finished,
      compareText,
      summary,
      ref: resultRef,
      selectedShopId,
      onSelectShop: (placeId) => {
        if (run !== null) {
          const runId = run.result.run_id;
          startTransition(() => setShopPick({ runId, placeId }));
        }
      },
      stepMode,
      onStepMode: setStepMode,
      onSkipToEnd: () => resultRef.current?.scrollIntoView({ block: "start", behavior: scrollBehavior() }),
      drawingRoutes,
      animated: run?.animated !== false,
      animationLoading: solveRunner.animationLoading,
      animationError: solveRunner.animationError,
      onLoadAnimation: () => void solveRunner.loadAnimation(),
      slowNote: solveRunner.slowNote,
      metroRoutes,
    },
    room: {
      panel: roomApi.panel,
      members: session.meeting.friends.length,
      open: roomOpen,
      onOpenChange: setRoomOpen,
      onOpenPanel: () => {
        roomApi.requestOpenRoom();
        setRoomOpen(true);
      },
    },
  };


  const inRoom = session.room.selfId !== null;
  const stableFitPadding = useMemo(
    () => fitPadding(isPhone, sheetSize, viewportHeight, inspectorOpen, isFixed, inRoom),
    [isPhone, sheetSize, viewportHeight, inspectorOpen, isFixed, inRoom],
  );
  const isAnimating = solving || drawingRoutes || run?.player.status === "playing";
  const mapMarkers = useMemo(
    () => (isFixed ? fixedMarkers : friends.filter(friendPlaced)),
    [isFixed, fixedMarkers, friends],
  );

  return (
    <div className={isAnimating ? "app is-animating" : "app"}>
      <MapView
        markers={mapMarkers}
        run={run}
        onMapClick={onMapClick}
        onMoveMarker={isFixed ? onFixedMove : onMoveFriend}
        onPlaceMarker={isFixed ? onPlaceFixed : onPlaceFriend}
        lockedFriendIds={isFixed ? undefined : lockedFriendIds}
        ownFriendId={isFixed ? null : session.room.selfId}
        highlightedFriendId={highlightedFriendId}
        onHoverMarker={setHighlightedFriendId}
        onMarkerMenu={(id, pos) => setFriendMenu({ friendId: id, x: pos.x, y: pos.y })}
        hasUnreadUpdate={unreadUpdate}
        onOpenChangelog={openChangelog}
        onOpenOnboarding={openOnboarding}
        onOffIsland={onDragRefusedOffIsland}
        fitPadding={stableFitPadding}
        controlsHost={isPhone ? controlsHost : null}
        labelResult={shownResult ?? undefined}
        camera={camera}
        searching={solving}
        onSlowFrames={solveRunner.onSlowFrames}
        onDrawingRoutes={setDrawingRoutes}
        viewboxRef={viewboxRef}
        markerWarnings={warnings}
        metroRoutes={metroRoutes}
        pending={active.pending}
        pendingLabel={pendingLabel}
        onConfirmPending={() => {
          void (async () => {
            const tab = modeRef.current;
            if (isGpsOnlyMeetingRoom()) {
              dispatch({ type: "cancelPending" });
              showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
              return;
            }
            const pending = sessionRef.current[tab].pending;
            if (pending === null) return;
            const placed = await snapPlace("pending", pending.lng, pending.lat);
            dispatch({ type: "cancelPending" });
            if (isGpsOnlyMeetingRoom()) {
              showPlacementMessage(GPS_ONLY_ROOM_MESSAGE);
              return;
            }
            if (!onTaiwanIsland(placed.lng, placed.lat)) {
              showPlacementMessage("off-island");
              return;
            }
            if (modeRef.current !== tab) return;
            if (tab === "fixed") onFixedMapClick(placed.lng, placed.lat, undefined, true);
            else onAddFriend(placed.lng, placed.lat, undefined, true);
            showPlacementMessage(placed.message);
          })();
        }}
        onCancelPending={() => dispatch({ type: "cancelPending" })}
        pointLabel={isPhone ? null : pointLabel}
      />
      {isPhone ? (
        <PhoneChrome model={model} onControlsHost={setControlsHost} />
      ) : (
        <DesktopChrome model={model} open={inspectorOpen} onToggle={() => setInspectorOpen((value) => !value)} />
      )}
      <ChangelogDialog open={changelogOpen} onClose={() => setChangelogOpen(false)} />
      <OnboardingCards open={onboardingOpen} onClose={closeOnboarding} onLoadDemo={onLoadDemo} />
      <FriendActionMenu
        request={friendMenu}
        friend={friendMenu ? (friends.find((f) => f.id === friendMenu.friendId) ?? null) : null}
        isPhone={isPhone}
        shared={!isFixed && session.room.selfId !== null}
        isMine={!isFixed && session.room.selfId !== null && friendMenu?.friendId === session.room.selfId}
        gpsOnly={!isFixed && session.room.selfId !== null && session.room.locationMode === "gps"}
        getViewbox={() => viewboxRef.current?.() ?? null}
        onClose={() => setFriendMenu(null)}
        onMoveToPlace={(id, lng, lat, name) => {
          onRename(id, name);
          if (isFixed) void onPlaceFixed(id, lng, lat);
          else void onPlaceFriend(id, lng, lat);
          setCamera((prev) => ({ event: "search-fly", seq: (prev?.seq ?? 0) + 1, center: [lng, lat] }));
        }}
        onLocateToMe={(id) => {
          locateUserPosition({
            onStatus: showPlacementMessage,
            onLocate: (lng, lat) => {
              if (!onTaiwanIsland(lng, lat)) {
                showPlacementMessage("off-island");
                return;
              }
              if (isFixed) void onPlaceFixed(id, lng, lat);
              else void onPlaceFriend(id, lng, lat);
              setCamera((prev) => ({ event: "search-fly", seq: (prev?.seq ?? 0) + 1, center: [lng, lat] }));
            },
          });
        }}
        onFocusOnMap={(id) => {
          const target = friends.find((f) => f.id === id);
          if (!target) return;
          setHighlightedFriendId(id);
          setCamera((prev) => ({
            event: "search-fly",
            seq: (prev?.seq ?? 0) + 1,
            center: [target.lng, target.lat],
          }));
        }}
        onRename={onRename}
        onRemove={onRemove}
      />
    </div>
  );
}
