import type { Objective, TravelMode } from "../types/api";
import type { RoomLocationMode } from "../rooms/protocol";
import type { ShopCategoryId } from "./shopCategories";
import { fixedCheckPoints, meetingCheckPoints, type Checks, type PointCheck } from "./checks";
import { isDestinationId, type Destination } from "./destination";
import { MAX_FRIENDS, addFriend, friendPlaced, moveFriend, removeFriend, renameFriend, setFriendMode, type Friend } from "./friends";
import { placeFriendName } from "./search";

export type Mode = "meeting" | "fixed";

export interface ObjectiveSummary {
  objective: Objective;
  total_distance_m: number;
  max_distance_m: number;
  total_duration_s?: number | null;
  max_duration_s?: number | null;
}

/** Result slot shared by both modes. R is the run type (App uses MapRun); kept generic so this module stays free of map code. */
export interface RunSlot<R> {
  run: R | null;
  error: string | null;
  notice: string | null;
  solving: boolean;
  /** Token of the request in flight; 0 = none. A response is accepted only if its token equals this. */
  token: number;
  /** True when the points changed after the current run was computed. Only meaningful when run !== null. */
  stale: boolean;
  /** A map click waiting for confirmation (only created while run !== null). */
  pending: { lng: number; lat: number } | null;
  /** Accepted snap checks. Only checkDone writes this; a moved point simply stops matching. */
  checks: Checks;
  /** Token of the snap check in flight; 0 = none. checkDone applies only when its token equals this. */
  checkToken: number;
}

export interface MeetingTab<R> extends RunSlot<R> {
  friends: Friend[];
  /** Shop kinds the group wants. Empty means the search stays disabled. */
  categories: ShopCategoryId[];
  objective: Objective;
  /** Summary of the result under the previous objective, shown for comparison after switching. */
  previous: ObjectiveSummary | null;
  /** Last removed friend and the index it had, for undo. */
  lastRemoved: { friend: Friend; index: number } | null;
  /** Placed friends skipped for the next solve (off-road pins). */
  solveExcluded: string[];
}

export interface FixedTab<R> extends RunSlot<R> {
  destination: Destination;
  friends: Friend[];
  /** Last removed friend and the index it had, for undo. */
  lastRemoved: { friend: Friend; index: number } | null;
}

/** Shared map room. `soloFriends` is restored when the user leaves. Null when not in a room. */
export interface RoomState {
  code: string | null;
  selfId: string | null;
  soloFriends: Friend[] | null;
  hostId: string | null;
  locationMode: RoomLocationMode;
}

export const EMPTY_ROOM: RoomState = {
  code: null,
  selfId: null,
  soloFriends: null,
  hostId: null,
  locationMode: "free",
};

export const ROOM_OWN_PIN_MESSAGE = "在房間裡只能移動自己的朋友";

export interface Session<R> {
  mode: Mode;
  meeting: MeetingTab<R>;
  fixed: FixedTab<R>;
  room: RoomState;
}

export type SessionAction<R> =
  | { type: "setMode"; mode: Mode }
  | { type: "addFriend"; lng: number; lat: number; name?: string; direct?: boolean }
  | { type: "moveFriend"; id: string; lng: number; lat: number }
  | { type: "removeFriend"; tab: Mode; id: string }
  | { type: "undoRemove"; tab: Mode }
  | { type: "dismissUndo"; tab: Mode }
  | { type: "renameFriend"; tab: Mode; id: string; name: string }
  | { type: "setFriendMode"; tab: Mode; id: string; mode: TravelMode }
  | {
      type: "setObjective";
      objective: Objective;
      summary?: {
        total_distance_m: number;
        max_distance_m: number;
        total_duration_s?: number | null;
        max_duration_s?: number | null;
      };
    }
  | { type: "toggleCategory"; id: ShopCategoryId }
  | { type: "setCategories"; categories: ShopCategoryId[] }
  | {
      type: "loadDemo";
      friends: readonly { lng: number; lat: number; name: string }[];
      categories: ShopCategoryId[];
    }
  | { type: "copyMeetingFriendsToFixed" }
  | { type: "fixedClick"; lng: number; lat: number; name?: string; direct?: boolean; as?: "destination" | "person" }
  | { type: "moveFixed"; id: string; lng: number; lat: number }
  | {
      type: "restoreDrag";
      tab: "meeting";
      friends: Friend[];
      checks: Checks;
      stale: boolean;
      previous: ObjectiveSummary | null;
    }
  | {
      type: "restoreDrag";
      tab: "fixed";
      friends: Friend[];
      destination: Destination | null;
      checks: Checks;
      stale: boolean;
    }
  | { type: "resetDestination" }
  | { type: "confirmPending" }
  | { type: "cancelPending" }
  | { type: "runStarted"; tab: Mode; token: number }
  | { type: "runSucceeded"; tab: Mode; token: number; run: R }
  /** Swap the shown run for another view of the same result (animation loaded, or dropped). */
  | { type: "runReplaced"; tab: Mode; from: R; run: R }
  | { type: "runFailed"; tab: Mode; token: number; error: string }
  | { type: "runSettled"; tab: Mode; token: number }
  | { type: "checkStarted"; tab: Mode; token: number }
  | { type: "checkDone"; tab: Mode; token: number; checks: Checks }
  | { type: "patchChecks"; tab: Mode; checks: Checks }
  | {
      type: "roomEntered";
      code: string;
      selfId: string;
      friends: Friend[];
      hostId?: string;
      locationMode?: RoomLocationMode;
      restored?: {
        categories: ShopCategoryId[];
        objective: Objective;
        run: R | null;
        stale: boolean;
        previous: ObjectiveSummary | null;
      };
    }
  | { type: "roomFriends"; friends: Friend[]; hostId?: string; locationMode?: RoomLocationMode }
  /** A reconnect landed on a new seat (the old one had expired). Results stay. */
  | { type: "roomReseated"; selfId: string; friends: Friend[] }
  | { type: "roomLeft" }
  | { type: "toggleSolveExclude"; id: string };

function emptySlot<R>(): RunSlot<R> {
  return {
    run: null,
    error: null,
    notice: null,
    solving: false,
    token: 0,
    stale: false,
    pending: null,
    checks: {},
    checkToken: 0,
  };
}

export function initialSession<R>(): Session<R> {
  return {
    mode: "meeting",
    meeting: {
      ...emptySlot(),
      friends: [],
      categories: [],
      objective: "minimax",
      previous: null,
      lastRemoved: null,
      solveExcluded: [],
    },
    fixed: { ...emptySlot(), destination: null, friends: [], lastRemoved: null },
    room: EMPTY_ROOM,
  };
}

/**
 * Incoming room list, keeping this browser's own name and position.
 * The room program does not echo your own drag, so a broadcast can be older than the pin you are holding.
 */
function preserveSelfFriend(current: Friend[], incoming: Friend[], fromId: string, toId = fromId): Friend[] {
  const self = current.find((friend) => friend.id === fromId);
  if (self === undefined) return incoming;
  return incoming.map((friend) =>
    friend.id === toId ? { ...friend, name: self.name, lng: self.lng, lat: self.lat } : friend,
  );
}

function sameFriends(left: Friend[], right: Friend[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((friend, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      friend.id === other.id &&
      friend.slot === other.slot &&
      friend.name === other.name &&
      friend.color === other.color &&
      friend.lng === other.lng &&
      friend.lat === other.lat &&
      friendPlaced(friend) === friendPlaced(other) &&
      (friend.mode ?? "car") === (other.mode ?? "car")
    );
  });
}

function sameOnline(left: Friend[], right: Friend[]): boolean {
  return left.every((friend, index) => (friend.online ?? true) === (right[index]?.online ?? true));
}

function renameKey<T>(record: Record<string, T>, from: string, to: string): Record<string, T> {
  const value = record[from];
  if (value === undefined) return record;
  const next = { ...record };
  delete next[from];
  next[to] = value;
  return next;
}

/** Drop the meeting run when the set of friends is replaced by a room, or restored after leaving. */
function swapMeetingFriends<R>(meeting: MeetingTab<R>, friends: Friend[]): MeetingTab<R> {
  return {
    ...invalidate(meeting),
    friends,
    notice: null,
    lastRemoved: null,
    previous: null,
    stale: false,
    pending: null,
    checks: {},
    checkToken: 0,
  };
}

/** Drop the result of this tab only. Notice and the tab's points stay. */
function invalidate<R, T extends RunSlot<R>>(slot: T): T {
  return { ...slot, token: 0, run: null, error: null, solving: false };
}

/** A point edit. Keep a finished run and mark it stale; drop an in-flight or empty one. */
function edited<R, T extends RunSlot<R>>(slot: T): T {
  if (slot.run !== null && !slot.solving) {
    return { ...slot, stale: true, error: null, pending: null };
  }
  return { ...invalidate(slot), stale: false, pending: null };
}

function canEditMeetingFriend<R>(state: Session<R>, id?: string): boolean {
  return state.room.selfId === null || (id !== undefined && id === state.room.selfId);
}

function commitMeetingFriends<R>(
  meeting: MeetingTab<R>,
  friends: Friend[],
  extra: Partial<MeetingTab<R>> = {},
): MeetingTab<R> {
  if (friends.filter(friendPlaced).length < 2) {
    return {
      ...invalidate(meeting),
      ...extra,
      friends,
      stale: false,
      pending: null,
      previous: null,
    };
  }
  return editMeeting(meeting, { ...extra, friends });
}

function reconcileChecks<R>(
  tab: RunSlot<R>,
  checks: Checks,
  acceptEntry: (id: string, entry: PointCheck) => boolean,
): Checks {
  const next: Checks = {};
  for (const [id, entry] of Object.entries(tab.checks)) {
    if (acceptEntry(id, entry)) next[id] = entry;
  }
  for (const [id, entry] of Object.entries(checks)) {
    if (acceptEntry(id, entry)) next[id] = entry;
  }
  return next;
}

function editMeeting<R>(meeting: MeetingTab<R>, fields: Partial<MeetingTab<R>>): MeetingTab<R> {
  return { ...edited(meeting), ...fields, previous: null };
}

function editFixed<R>(fixed: FixedTab<R>, fields: Partial<FixedTab<R>>): FixedTab<R> {
  return { ...edited(fixed), ...fields };
}

/** addFriend, then placeFriendName when a search pick supplied a name. */
function friendsAfterAdd(
  friends: Friend[],
  lng: number,
  lat: number,
  name: string | undefined,
): { ok: true; friends: Friend[] } | { ok: false; message: string } {
  const added = addFriend(friends, lng, lat);
  if (!added.ok || !name) return added;
  const oldIds = new Set(friends.map((f) => f.id));
  const created = added.friends.find((f) => !oldIds.has(f.id));
  if (!created) return added;
  return { ok: true, friends: renameFriend(added.friends, created.id, placeFriendName(name)) };
}

function taken(friends: Friend[], id: string): { friend: Friend; index: number } | null {
  const index = friends.findIndex((f) => f.id === id);
  const friend = friends[index];
  if (index < 0 || friend === undefined) return null;
  return { friend, index };
}

function insertFriend(friends: Friend[], index: number, friend: Friend): Friend[] {
  const at = Math.min(index, friends.length);
  return [...friends.slice(0, at), friend, ...friends.slice(at)];
}

function pointById<R>(s: Session<R>, tab: Mode): Map<string, { lng: number; lat: number }> {
  const points =
    tab === "meeting"
      ? meetingCheckPoints(s.meeting.friends)
      : fixedCheckPoints(s.fixed.destination, s.fixed.friends);
  return new Map(points.map((point) => [point.id, point]));
}

function patch<R>(s: Session<R>, tab: Mode, fields: Partial<RunSlot<R>>): Session<R> {
  if (tab === "meeting") return { ...s, meeting: { ...s.meeting, ...fields } };
  return { ...s, fixed: { ...s.fixed, ...fields } };
}

/** While a result is showing, a map click waits. Null means the click should apply now. */
function holdClick<R>(s: Session<R>, tab: Mode, lng: number, lat: number): Session<R> | null {
  if (s[tab].run === null) return null;
  return patch(s, tab, { pending: { lng, lat } });
}

export function sessionReducer<R>(s: Session<R>, a: SessionAction<R>): Session<R> {
  switch (a.type) {
    case "setMode": {
      if (a.mode === s.mode) return s;
      if (s[s.mode].pending === null) return { ...s, mode: a.mode };
      return { ...patch(s, s.mode, { pending: null }), mode: a.mode };
    }

    case "addFriend": {
      if (!canEditMeetingFriend(s)) {
        const selfId = s.room.selfId;
        if (selfId === null || !s.meeting.friends.some((friend) => friend.id === selfId)) return s;
        return {
          ...s,
          meeting: editMeeting(s.meeting, {
            friends: moveFriend(s.meeting.friends, selfId, a.lng, a.lat),
            notice: null,
          }),
        };
      }
      if (a.direct !== true) {
        const held = holdClick(s, "meeting", a.lng, a.lat);
        if (held) return held;
      }
      const added = friendsAfterAdd(s.meeting.friends, a.lng, a.lat, a.name);
      if (!added.ok) return { ...s, meeting: { ...s.meeting, notice: added.message } };
      return {
        ...s,
        meeting: editMeeting(s.meeting, { friends: added.friends, notice: null, lastRemoved: null }),
      };
    }

    case "moveFriend": {
      if (!canEditMeetingFriend(s, a.id)) return s;
      const friends = moveFriend(s.meeting.friends, a.id, a.lng, a.lat);
      const checks = { ...s.meeting.checks };
      delete checks[a.id];
      const solveExcluded = s.meeting.solveExcluded.filter((id) => id !== a.id);
      return {
        ...s,
        meeting: editMeeting(s.meeting, { friends, checks, solveExcluded }),
      };
    }

    case "restoreDrag": {
      if (a.tab === "meeting") {
        return {
          ...s,
          meeting: {
            ...s.meeting,
            friends: a.friends,
            checks: a.checks,
            stale: a.stale,
            previous: a.previous,
          },
        };
      }
      return {
        ...s,
        fixed: {
          ...s.fixed,
          friends: a.friends,
          destination: a.destination,
          checks: a.checks,
          stale: a.stale,
        },
      };
    }

    case "removeFriend": {
      if (a.tab === "meeting" && !canEditMeetingFriend(s)) return s;
      const picked = taken(s[a.tab].friends, a.id);
      if (picked === null) return s;
      const friends = removeFriend(s[a.tab].friends, a.id);
      const lastRemoved = { friend: picked.friend, index: picked.index };
      if (a.tab === "meeting") {
        return { ...s, meeting: commitMeetingFriends(s.meeting, friends, { notice: null, lastRemoved }) };
      }
      if (s.fixed.destination === null || friends.filter(friendPlaced).length === 0) {
        return {
          ...s,
          fixed: { ...invalidate(s.fixed), friends, notice: null, lastRemoved, stale: false, pending: null },
        };
      }
      return { ...s, fixed: editFixed(s.fixed, { friends, notice: null, lastRemoved }) };
    }

    case "undoRemove": {
      if (a.tab === "meeting" && !canEditMeetingFriend(s)) return s;
      const last = s[a.tab].lastRemoved;
      if (last === null) return s;
      const friends = insertFriend(s[a.tab].friends, last.index, last.friend);
      if (a.tab === "meeting") {
        return { ...s, meeting: commitMeetingFriends(s.meeting, friends, { lastRemoved: null }) };
      }
      return { ...s, fixed: editFixed(s.fixed, { friends, lastRemoved: null }) };
    }

    case "dismissUndo": {
      if (s[a.tab].lastRemoved === null) return s;
      if (a.tab === "meeting") return { ...s, meeting: { ...s.meeting, lastRemoved: null } };
      return { ...s, fixed: { ...s.fixed, lastRemoved: null } };
    }

    case "renameFriend": {
      if (a.tab === "meeting" && !canEditMeetingFriend(s, a.id)) return s;
      if (a.tab === "meeting") {
        return {
          ...s,
          meeting: { ...s.meeting, friends: renameFriend(s.meeting.friends, a.id, a.name) },
        };
      }
      return {
        ...s,
        fixed: { ...s.fixed, friends: renameFriend(s.fixed.friends, a.id, a.name) },
      };
    }

    case "setFriendMode": {
      if (a.tab === "meeting" && !canEditMeetingFriend(s, a.id)) return s;
      if (a.tab === "meeting") {
        const nextMeeting = edited(s.meeting);
        return {
          ...s,
          meeting: { ...nextMeeting, friends: setFriendMode(s.meeting.friends, a.id, a.mode) },
        };
      }
      const nextFixed = edited(s.fixed);
      return {
        ...s,
        fixed: { ...nextFixed, friends: setFriendMode(s.fixed.friends, a.id, a.mode) },
      };
    }

    case "toggleCategory": {
      const current = s.meeting.categories;
      const categories = current.includes(a.id)
        ? current.filter((id) => id !== a.id)
        : [...current, a.id];
      const nextMeeting = edited(s.meeting);
      return {
        ...s,
        meeting: {
          ...nextMeeting,
          categories,
          previous: nextMeeting.run !== null ? s.meeting.previous : null,
        },
      };
    }

    case "setCategories": {
      const nextMeeting = edited(s.meeting);
      return {
        ...s,
        meeting: {
          ...nextMeeting,
          categories: [...a.categories],
          previous: nextMeeting.run !== null ? s.meeting.previous : null,
        },
      };
    }

    case "loadDemo": {
      if (!canEditMeetingFriend(s)) return s;
      let friends: Friend[] = [];
      for (const f of a.friends) {
        const added = friendsAfterAdd(friends, f.lng, f.lat, f.name);
        if (added.ok) friends = added.friends;
      }
      return {
        ...s,
        mode: "meeting",
        meeting: {
          ...swapMeetingFriends(s.meeting, friends),
          categories: [...a.categories],
          objective: "minimax",
          solveExcluded: [],
        },
      };
    }

    case "setObjective": {
      if (a.objective === s.meeting.objective) return s;
      const meeting = s.meeting;
      const nextMeeting = edited(meeting);
      let previous: ObjectiveSummary | null = null;
      if (nextMeeting.run !== null) {
        if (a.summary !== undefined && !meeting.stale) {
          previous = { objective: meeting.objective, ...a.summary };
        } else if (meeting.stale && meeting.previous !== null && a.objective !== meeting.previous.objective) {
          previous = meeting.previous;
        }
      }
      return { ...s, meeting: { ...nextMeeting, objective: a.objective, previous } };
    }

    case "fixedClick": {
      if (a.direct !== true) {
        const held = holdClick(s, "fixed", a.lng, a.lat);
        if (held) return held;
      }
      if (a.as === "destination" || (a.as === undefined && s.fixed.destination === null)) {
        const destination =
          a.name === undefined ? { lng: a.lng, lat: a.lat } : { lng: a.lng, lat: a.lat, name: a.name };
        return {
          ...s,
          fixed: editFixed(s.fixed, { destination, notice: null }),
        };
      }
      const added = friendsAfterAdd(s.fixed.friends, a.lng, a.lat, a.name);
      if (!added.ok) return { ...s, fixed: { ...s.fixed, notice: added.message } };
      return {
        ...s,
        fixed: editFixed(s.fixed, { friends: added.friends, notice: null, lastRemoved: null }),
      };
    }

    case "moveFixed": {
      if (isDestinationId(a.id)) {
        const name = s.fixed.destination?.name;
        const destination = name === undefined ? { lng: a.lng, lat: a.lat } : { lng: a.lng, lat: a.lat, name };
        return { ...s, fixed: editFixed(s.fixed, { destination }) };
      }
      return {
        ...s,
        fixed: editFixed(s.fixed, { friends: moveFriend(s.fixed.friends, a.id, a.lng, a.lat) }),
      };
    }

    case "resetDestination":
      return {
        ...s,
        fixed: { ...invalidate(s.fixed), destination: null, stale: false, pending: null },
      };

    case "copyMeetingFriendsToFixed": {
      const placed = s.meeting.friends.filter(friendPlaced);
      if (placed.length === 0) return s;
      const copied = placed.slice(0, MAX_FRIENDS).map((f) => ({ ...f, placed: true as const }));
      return {
        ...s,
        fixed: editFixed(s.fixed, { friends: copied, notice: null }),
      };
    }

    case "confirmPending": {
      const tab = s.mode;
      const pending = s[tab].pending;
      if (pending === null) return s;
      const cleared = patch(s, tab, { pending: null });
      if (tab === "meeting") {
        return sessionReducer(cleared, { type: "addFriend", lng: pending.lng, lat: pending.lat, direct: true });
      }
      return sessionReducer(cleared, { type: "fixedClick", lng: pending.lng, lat: pending.lat, direct: true });
    }

    case "cancelPending":
      if (s[s.mode].pending === null) return s;
      return patch(s, s.mode, { pending: null });

    case "runStarted": {
      const fields = {
        token: a.token,
        solving: true,
        run: null,
        error: null,
        notice: null,
        pending: null,
        stale: false,
      };
      if (a.tab === "meeting") return { ...s, meeting: { ...s.meeting, ...fields, lastRemoved: null } };
      return { ...s, fixed: { ...s.fixed, ...fields, lastRemoved: null } };
    }

    case "runSucceeded":
      if (s[a.tab].token !== a.token) return s;
      return patch(s, a.tab, { run: a.run, error: null });

    case "runReplaced":
      if (s[a.tab].run !== a.from) return s;
      return patch(s, a.tab, { run: a.run });

    case "runFailed":
      // An edit while solving resets the token to 0. The failure must still be shown;
      // only a newer run (a different non-zero token) hides it.
      if (s[a.tab].token !== a.token && s[a.tab].token !== 0) return s;
      return patch(s, a.tab, { error: a.error });

    case "runSettled":
      if (s[a.tab].token !== a.token) return s;
      return patch(s, a.tab, { solving: false, token: 0 });

    case "checkStarted":
      return patch(s, a.tab, { checkToken: a.token });

    case "roomEntered": {
      const soloFriends = s.room.soloFriends ?? s.meeting.friends;
      const swapped = swapMeetingFriends(s.meeting, a.friends);
      const meeting = a.restored
        ? {
            ...swapped,
            categories: a.restored.categories,
            objective: a.restored.objective,
            run: a.restored.run,
            stale: a.restored.stale,
            previous: a.restored.previous,
          }
        : swapped;
      return {
        ...s,
        room: {
          code: a.code,
          selfId: a.selfId,
          soloFriends,
          hostId: a.hostId ?? a.selfId,
          locationMode: a.locationMode ?? "free",
        },
        meeting,
      };
    }

    case "roomFriends": {
      if (s.room.selfId === null) return s;
      if (!a.friends.some((friend) => friend.id === s.room.selfId)) {
        return {
          ...s,
          room: EMPTY_ROOM,
          meeting: swapMeetingFriends(s.meeting, s.room.soloFriends ?? []),
        };
      }
      const roomMetaChanged =
        (a.hostId !== undefined && a.hostId !== s.room.hostId) ||
        (a.locationMode !== undefined && a.locationMode !== s.room.locationMode);
      const nextRoom = roomMetaChanged
        ? {
            ...s.room,
            hostId: a.hostId ?? s.room.hostId,
            locationMode: a.locationMode ?? s.room.locationMode,
          }
        : s.room;
      const friends = preserveSelfFriend(s.meeting.friends, a.friends, s.room.selfId);
      if (sameFriends(friends, s.meeting.friends)) {
        // Only who is online or room policy changed: show it, keep the result fresh.
        if (sameOnline(friends, s.meeting.friends) && !roomMetaChanged) return s;
        return { ...s, room: nextRoom, meeting: { ...s.meeting, friends } };
      }
      return { ...s, room: nextRoom, meeting: commitMeetingFriends(s.meeting, friends, { lastRemoved: null }) };
    }

    case "roomReseated": {
      if (s.room.selfId === null) return s;
      const oldSelf = s.meeting.friends.find((friend) => friend.id === s.room.selfId);
      const friends = preserveSelfFriend(s.meeting.friends, a.friends, s.room.selfId, a.selfId);
      const moved = (() => {
        const self = friends.find((friend) => friend.id === a.selfId);
        return oldSelf === undefined || self === undefined || self.lng !== oldSelf.lng || self.lat !== oldSelf.lat;
      })();
      const meeting = moved
        ? editMeeting(s.meeting, { friends, lastRemoved: null })
        : { ...s.meeting, friends, checks: renameKey(s.meeting.checks, s.room.selfId, a.selfId) };
      return { ...s, room: { ...s.room, selfId: a.selfId }, meeting };
    }

    case "roomLeft": {
      if (s.room.selfId === null && s.room.soloFriends === null) return s;
      return {
        ...s,
        room: EMPTY_ROOM,
        // The room's categories were the room's choice; playing alone starts clean.
        meeting: { ...swapMeetingFriends(s.meeting, s.room.soloFriends ?? []), lastRemoved: null, categories: [] },
        fixed: { ...s.fixed, lastRemoved: null },
      };
    }

    case "toggleSolveExclude": {
      const excluded = new Set(s.meeting.solveExcluded);
      if (excluded.has(a.id)) excluded.delete(a.id);
      else excluded.add(a.id);
      return { ...s, meeting: { ...s.meeting, solveExcluded: [...excluded] } };
    }

    case "checkDone": {
      if (s[a.tab].checkToken !== a.token) return s;
      const byId = pointById(s, a.tab);
      const checks = reconcileChecks(s[a.tab], a.checks, (id, entry) => {
        const live = byId.get(id);
        return live !== undefined && live.lng === entry.lng && live.lat === entry.lat;
      });
      return patch(s, a.tab, { checks });
    }

    case "patchChecks": {
      const live = pointById(s, a.tab);
      const checks = reconcileChecks(s[a.tab], a.checks, (id) => live.has(id));
      return patch(s, a.tab, { checks });
    }
  }
}
