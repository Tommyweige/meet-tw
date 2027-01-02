import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { PanelView } from "../chrome/model";
import type { MapRun } from "../map/MapView";
import {
  forgetRoomSolve,
  friendPointsOf,
  loadRoomSolve,
  roomFriendsMatchPoints,
  saveRoomSolve,
  type SavedRoomSolve,
} from "../rooms/roomSolveStorage";
import type { SolveOk } from "../types/api";
import type { MeetingTab, Session, SessionAction } from "./session";

const ROOM_SAVE_DEBOUNCE_MS = 250;

export type ShopPick = { runId: string; placeId: string } | null;

export interface UseRoomSolveSyncOptions {
  roomCode: string | null;
  roomSelfId: string | null;
  meeting: MeetingTab<MapRun>;
  shopPick: ShopPick;
  sessionRef: MutableRefObject<Session<MapRun>>;
  dispatch: Dispatch<SessionAction<MapRun>>;
  resultOnlyRun: (result: SolveOk, endLabel?: string, keepResultVisible?: boolean) => MapRun;
  setShopPick: Dispatch<SetStateAction<ShopPick>>;
  setMeetingPanelView: (view: PanelView) => void;
}

/** Signature excludes friend names so renaming never triggers localStorage serialization. */
function roomSolveSignature(code: string, state: SavedRoomSolve): string {
  const prevObj = state.previous;
  return [
    code,
    state.categories.join(","),
    state.objective,
    state.result?.run_id ?? "",
    state.selectedShopId ?? "",
    prevObj
      ? `${prevObj.objective}:${prevObj.total_distance_m}:${prevObj.max_distance_m}:${prevObj.total_duration_s ?? ""}:${prevObj.max_duration_s ?? ""}`
      : "",
    state.friendPoints.map((p) => `${p.id}:${p.lng},${p.lat}`).join(";"),
  ].join("|");
}

/**
 * Persists room categories, objective, and meetup result per room across reloads.
 * Caches the last saved payload in a ref, debounces writes by 250ms, and flushes
 * pending writes on pagehide / visibilitychange(hidden) / unmount.
 */
export function useRoomSolveSync({
  roomCode,
  roomSelfId,
  meeting,
  shopPick,
  sessionRef,
  dispatch,
  resultOnlyRun,
  setShopPick,
  setMeetingPanelView,
}: UseRoomSolveSyncOptions): { dispatchRoomAction: (action: SessionAction<MapRun>) => void } {
  /** In-memory cache of the last saved room solve payload so drag/rename never calls JSON.parse synchronously. */
  const lastSavedRef = useRef<{ code: string; state: SavedRoomSolve; sig: string } | null>(null);
  const pendingSaveRef = useRef<{ code: string; state: SavedRoomSolve; timer: ReturnType<typeof setTimeout> } | null>(
    null,
  );

  const flushRoomSave = useCallback(() => {
    const pending = pendingSaveRef.current;
    if (pending === null) return;
    clearTimeout(pending.timer);
    pendingSaveRef.current = null;
    saveRoomSolve(pending.code, pending.state);
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushRoomSave();
    };
    window.addEventListener("pagehide", flushRoomSave);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      flushRoomSave();
      window.removeEventListener("pagehide", flushRoomSave);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [flushRoomSave]);

  const dispatchRoomAction = useCallback(
    (action: SessionAction<MapRun>) => {
      if (action.type === "roomEntered") {
        const saved = loadRoomSolve(action.code);
        if (saved !== null) {
          lastSavedRef.current = { code: action.code, state: saved, sig: "" };
          const restoredRun = saved.result ? resultOnlyRun(saved.result, undefined, true) : null;
          const stale = saved.result !== null && !roomFriendsMatchPoints(action.friends, saved.friendPoints);
          if (saved.selectedShopId && saved.result) {
            setShopPick({ runId: saved.result.run_id, placeId: saved.selectedShopId });
          }
          dispatch({
            ...action,
            restored: {
              categories: saved.categories,
              objective: saved.objective,
              run: restoredRun,
              stale,
              previous: saved.previous,
            },
          });
          setMeetingPanelView(restoredRun ? "result" : "edit");
          return;
        }
        lastSavedRef.current = null;
        setMeetingPanelView("edit");
      } else if (action.type === "roomLeft" && sessionRef.current.room.code !== null) {
        if (pendingSaveRef.current !== null) {
          clearTimeout(pendingSaveRef.current.timer);
          pendingSaveRef.current = null;
        }
        lastSavedRef.current = null;
        forgetRoomSolve(sessionRef.current.room.code);
        setMeetingPanelView("edit");
      }
      dispatch(action);
    },
    [dispatch, resultOnlyRun, sessionRef, setMeetingPanelView, setShopPick],
  );

  const {
    categories: meetingCategories,
    objective: meetingObjective,
    run: meetingRun,
    solving: meetingSolving,
    stale: meetingStale,
    previous: meetingPrevious,
    friends: meetingFriends,
  } = meeting;

  useEffect(() => {
    if (roomCode === null || roomSelfId === null) return;
    const cached = lastSavedRef.current?.code === roomCode ? lastSavedRef.current : null;
    const nextState: SavedRoomSolve = meetingSolving
      ? {
          categories: meetingCategories,
          objective: meetingObjective,
          result: cached?.state.result ?? null,
          selectedShopId: cached?.state.selectedShopId ?? null,
          previous: cached?.state.previous ?? null,
          friendPoints: cached?.state.friendPoints ?? [],
        }
      : (() => {
          const result = meetingRun?.result ?? null;
          const shopId =
            result !== null && shopPick !== null && shopPick.runId === result.run_id ? shopPick.placeId : null;
          const friendPoints =
            result === null
              ? []
              : meetingStale
                ? (cached?.state.friendPoints ?? [])
                : friendPointsOf(meetingFriends);
          return {
            categories: meetingCategories,
            objective: meetingObjective,
            result,
            selectedShopId: shopId,
            previous: meetingPrevious,
            friendPoints,
          };
        })();
    const sig = roomSolveSignature(roomCode, nextState);
    if (cached && cached.sig === sig) return;
    lastSavedRef.current = { code: roomCode, state: nextState, sig };
    if (pendingSaveRef.current !== null) {
      clearTimeout(pendingSaveRef.current.timer);
    }
    const timer = setTimeout(() => {
      pendingSaveRef.current = null;
      saveRoomSolve(roomCode, nextState);
    }, ROOM_SAVE_DEBOUNCE_MS);
    pendingSaveRef.current = { code: roomCode, state: nextState, timer };
  }, [
    roomCode,
    roomSelfId,
    meetingCategories,
    meetingObjective,
    meetingRun,
    meetingSolving,
    meetingStale,
    meetingPrevious,
    meetingFriends,
    shopPick,
  ]);

  return { dispatchRoomAction };
}
