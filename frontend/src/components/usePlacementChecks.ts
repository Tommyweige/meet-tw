import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject } from "react";
import { getApi } from "../api/client";
import { ApiError } from "../api/errors";
import type { PanelView } from "../chrome/model";
import { onTaiwanIsland } from "../map/island";
import type { MapRun } from "../map/MapView";
import type { SnapCheckPoint, SnapCheckResult } from "../types/api";
import {
  fixedCheckPoints,
  meetingCheckPoints,
  pointWarnings,
  searchPlacement,
  toChecks,
  warningSummary,
  type Checks,
} from "./checks";
import { DESTINATION_ID, destinationName, type Destination } from "./destination";
import type { Friend } from "./friends";
import type { Mode, ObjectiveSummary, Session, SessionAction } from "./session";

const MESSAGE_AUTO_DISMISS_MS = 3500;
const SNAP_CHECK_DEBOUNCE_MS = 300;
const MAX_CHECK_POINTS = 11;

export interface SnapPlaceOutcome {
  lng: number;
  lat: number;
  message: string | null;
  result: SnapCheckResult | null;
}

type DragSnapshot =
  | {
      tab: "meeting";
      id: string;
      friends: Friend[];
      checks: Checks;
      stale: boolean;
      previous: ObjectiveSummary | null;
    }
  | {
      tab: "fixed";
      id: string;
      friends: Friend[];
      destination: Destination;
      checks: Checks;
      stale: boolean;
    };

export interface UsePlacementChecksOptions {
  session: Session<MapRun>;
  sessionRef: MutableRefObject<Session<MapRun>>;
  mode: Mode;
  panelView: PanelView;
  placementBlockedRef: MutableRefObject<boolean>;
  dispatch: Dispatch<SessionAction<MapRun>>;
  moveIfSelf: (id: string, lng: number, lat: number) => void;
  commitSelfPosition: (lng: number, lat: number) => void;
}

export interface PlacementChecks {
  searchNote: string | null;
  offIsland: boolean;
  showPlacementMessage: (next: "off-island" | string | null) => void;
  onOffIsland: (refused: boolean) => void;
  snapPlace: (id: string, lng: number, lat: number) => Promise<SnapPlaceOutcome>;
  mergePlacementCheck: (
    tab: Mode,
    id: string,
    lng: number,
    lat: number,
    result: SnapCheckResult | null,
  ) => void;
  onMoveFriend: (id: string, lng: number, lat: number) => void;
  onPlaceFriend: (id: string, lng: number, lat: number) => Promise<void>;
  onFixedMove: (id: string, lng: number, lat: number) => void;
  onPlaceFixed: (id: string, lng: number, lat: number) => Promise<void>;
  onDragRefusedOffIsland: () => void;
  warnings: Record<string, string>;
  placementBlocked: boolean;
  summaryLine: string | null;
}

/**
 * Owns placement snapping, drag rollback snapshots, transient placement messages,
 * debounced /api/snap/check validation, and derived warning / blocked state.
 */
export function usePlacementChecks({
  session,
  sessionRef,
  mode,
  panelView,
  placementBlockedRef,
  dispatch,
  moveIfSelf,
  commitSelfPosition,
}: UsePlacementChecksOptions): PlacementChecks {
  /** Monotonic id of each placement check, separate from the run counter. */
  const checkCounter = useRef(0);
  const dragSnapshotRef = useRef<DragSnapshot | null>(null);

  /** Note when a search pick was moved onto a nearby road. */
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [offIsland, setOffIsland] = useState(false);

  const showPlacementMessage = useCallback((next: "off-island" | string | null) => {
    if (next === "off-island") {
      setSearchNote(null);
      setOffIsland(true);
      return;
    }
    setOffIsland(false);
    setSearchNote(next);
  }, []);

  /** Search reports `true` when every hit was off the island, `false` once it finds island places. */
  const onOffIsland = useCallback(
    (refused: boolean) => {
      if (refused) showPlacementMessage("off-island");
      else setOffIsland(false);
    },
    [showPlacementMessage],
  );

  useEffect(() => {
    setSearchNote(null);
  }, [mode, panelView]);

  useEffect(() => {
    if (!offIsland && searchNote === null) return;
    const id = window.setTimeout(() => {
      setOffIsland(false);
      setSearchNote(null);
    }, MESSAGE_AUTO_DISMISS_MS);
    return () => window.clearTimeout(id);
  }, [offIsland, searchNote]);

  const mergePlacementCheck = useCallback(
    (tab: Mode, id: string, lng: number, lat: number, result: SnapCheckResult | null) => {
      if (result === null) return;
      const checks = toChecks([{ id, lng, lat }], [{ ...result, id }]);
      if (Object.keys(checks).length > 0) dispatch({ type: "patchChecks", tab, checks });
    },
    [dispatch],
  );

  const snapPlace = useCallback(async (id: string, lng: number, lat: number): Promise<SnapPlaceOutcome> => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return { ...searchPlacement(lng, lat, null), result: null };
    }
    try {
      const [result] = await (await getApi()).snapCheck([{ id, lng, lat }]);
      const placed = searchPlacement(lng, lat, result ?? null);
      return {
        ...placed,
        result: result !== undefined ? { ...result, id } : null,
      };
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      return { ...searchPlacement(lng, lat, null), result: null };
    }
  }, []);

  const onMoveFriend = useCallback(
    (id: string, lng: number, lat: number) => {
      if (!onTaiwanIsland(lng, lat)) {
        setOffIsland(true);
        return;
      }
      if (dragSnapshotRef.current === null) {
        const cur = sessionRef.current.meeting;
        dragSnapshotRef.current = {
          tab: "meeting",
          id,
          friends: cur.friends,
          checks: cur.checks,
          stale: cur.stale,
          previous: cur.previous,
        };
      }
      setOffIsland(false);
      dispatch({ type: "moveFriend", id, lng, lat });
      moveIfSelf(id, lng, lat);
    },
    [dispatch, moveIfSelf, sessionRef],
  );

  const onPlaceFriend = useCallback(
    async (id: string, lng: number, lat: number) => {
      dragSnapshotRef.current = null;
      if (!onTaiwanIsland(lng, lat)) {
        showPlacementMessage("off-island");
        return;
      }
      const placed = await snapPlace(id, lng, lat);
      if (!onTaiwanIsland(placed.lng, placed.lat)) {
        showPlacementMessage("off-island");
        return;
      }
      showPlacementMessage(placed.message);
      dispatch({ type: "moveFriend", id, lng: placed.lng, lat: placed.lat });
      mergePlacementCheck("meeting", id, placed.lng, placed.lat, placed.result);
      if (sessionRef.current.room.selfId === id) {
        commitSelfPosition(placed.lng, placed.lat);
      } else {
        moveIfSelf(id, placed.lng, placed.lat);
      }
    },
    [commitSelfPosition, dispatch, mergePlacementCheck, moveIfSelf, sessionRef, showPlacementMessage, snapPlace],
  );

  const onFixedMove = useCallback(
    (id: string, lng: number, lat: number) => {
      if (!onTaiwanIsland(lng, lat)) {
        setOffIsland(true);
        return;
      }
      if (dragSnapshotRef.current === null) {
        const cur = sessionRef.current.fixed;
        dragSnapshotRef.current = {
          tab: "fixed",
          id,
          friends: cur.friends,
          destination: cur.destination,
          checks: cur.checks,
          stale: cur.stale,
        };
      }
      setOffIsland(false);
      dispatch({ type: "moveFixed", id, lng, lat });
    },
    [dispatch, sessionRef],
  );

  const onPlaceFixed = useCallback(
    async (id: string, lng: number, lat: number) => {
      dragSnapshotRef.current = null;
      if (!onTaiwanIsland(lng, lat)) {
        setOffIsland(true);
        return;
      }
      setOffIsland(false);
      const placed = await snapPlace(id, lng, lat);
      if (!onTaiwanIsland(placed.lng, placed.lat)) {
        setOffIsland(true);
        return;
      }
      dispatch({ type: "moveFixed", id, lng: placed.lng, lat: placed.lat });
      mergePlacementCheck("fixed", id, placed.lng, placed.lat, placed.result);
    },
    [dispatch, mergePlacementCheck, snapPlace],
  );

  const onDragRefusedOffIsland = useCallback(() => {
    const snap = dragSnapshotRef.current;
    dragSnapshotRef.current = null;
    if (snap) {
      if (snap.tab === "meeting") {
        dispatch({
          type: "restoreDrag",
          tab: "meeting",
          friends: snap.friends,
          checks: snap.checks,
          stale: snap.stale,
          previous: snap.previous,
        });
        const homeFriend = snap.friends.find((f) => f.id === snap.id);
        if (homeFriend) moveIfSelf(snap.id, homeFriend.lng, homeFriend.lat);
      } else {
        dispatch({
          type: "restoreDrag",
          tab: "fixed",
          friends: snap.friends,
          destination: snap.destination,
          checks: snap.checks,
          stale: snap.stale,
        });
      }
    }
    showPlacementMessage("off-island");
  }, [dispatch, moveIfSelf, showPlacementMessage]);

  const checkPoints: SnapCheckPoint[] = useMemo(() => {
    if (mode === "meeting") return meetingCheckPoints(session.meeting.friends);
    return fixedCheckPoints(session.fixed.destination, session.fixed.friends);
  }, [mode, session.meeting.friends, session.fixed.destination, session.fixed.friends]);

  const checkKey = useMemo(
    () => JSON.stringify(checkPoints.map((p) => ({ id: p.id, lng: p.lng, lat: p.lat }))),
    [checkPoints],
  );

  const [onlineNonce, setOnlineNonce] = useState(0);
  useEffect(() => {
    const onOnline = () => setOnlineNonce((n) => n + 1);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  useEffect(() => {
    if (checkPoints.length === 0 || checkPoints.length > MAX_CHECK_POINTS) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const tab = mode;
    const currentChecks = sessionRef.current[tab].checks;
    const unchecked = checkPoints.filter((p) => {
      const existing = currentChecks[p.id];
      return !existing || existing.lng !== p.lng || existing.lat !== p.lat;
    });
    if (unchecked.length === 0) return;
    const timer = window.setTimeout(() => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const token = ++checkCounter.current;
      dispatch({ type: "checkStarted", tab, token });
      void (async () => {
        try {
          const api = await getApi();
          const results = await api.snapCheck(unchecked);
          dispatch({ type: "checkDone", tab, token, checks: toChecks(unchecked, results) });
        } catch (e) {
          if (!(e instanceof ApiError)) console.error(e);
        }
      })();
    }, SNAP_CHECK_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on checkKey instead of checkPoints on purpose
  }, [mode, checkKey, onlineNonce]);

  const active = session[mode];
  const friends = mode === "fixed" ? session.fixed.friends : session.meeting.friends;
  const destination = session.fixed.destination;

  const names = useMemo(() => {
    const map: Record<string, string> = {};
    for (const friend of friends) map[friend.id] = friend.name;
    map[DESTINATION_ID] = destinationName(destination);
    return map;
  }, [friends, destination]);

  const warnings = useMemo(
    () =>
      pointWarnings(
        checkPoints,
        active.checks,
        mode === "fixed" ? DESTINATION_ID : undefined,
        names,
        session.room.selfId,
      ),
    [checkPoints, active.checks, mode, names, session.room.selfId],
  );

  // The server refuses a solve when any point cannot snap or is on another island, so any warning blocks it.
  // Synced into a ref declared above so solves started from callbacks see the current answer.
  const placementBlocked = Object.keys(warnings).length > 0;
  placementBlockedRef.current = placementBlocked;

  const summaryLine = warningSummary(
    warnings,
    names,
    checkPoints.map((p) => p.id),
  );

  return {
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
  };
}
