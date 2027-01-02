import type { TravelMode } from "../types/api";
import { copyToClipboard } from "../components/clipboard";
import type { SessionAction } from "../components/session";
import { onTaiwanIsland } from "../map/island";
import { createWebSocketAdapter, RoomConnection, type RoomSocketAdapter } from "./connection";
import {
  ROOM_CODE_MESSAGE,
  ROOM_DISCONNECTED,
  ROOM_RECONNECTING,
  ROOM_SERVER_DOWN,
  normalizeRoomCode,
  roomSocketUrl,
  type RoomHello,
  type RoomLocationMode,
  type ServerMessage,
} from "./protocol";
import {
  isMissingRoomError,
  pushHomePath,
  pushRoomPath,
  ROOM_PATH_INVALID,
  roomShareUrl,
  type RoomPathCode,
} from "./roomLink";
import {
  announceSeatTakeover,
  clearRoomTab,
  forgetSeat,
  listenSeatTakeover,
  loadRoomTab,
  newSeatToken,
  rememberSeat,
  saveRoomTab,
  storedSeat,
  type RoomTabState,
} from "./roomSession";
import { forgetRoomSolve } from "./roomSolveStorage";

/** Waits before each rejoin after an unexpected drop. The last delay repeats. */
export const ROOM_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 8000, 8000] as const;
/**
 * How long to keep rejoining before giving up. Just under the room program's
 * RESUME_GRACE_S (15s), so an F5 refresh resumes cleanly while closed tabs vanish fast.
 */
export const ROOM_RETRY_WINDOW_MS = 12_000;
/** A rejoin that has not answered by then counts as failed. */
export const ROOM_ATTEMPT_TIMEOUT_MS = 8000;
/** How often an idle room socket checks that the server still answers. */
export const ROOM_PING_MS = 20_000;
/** No message for this long (while this tab's timers ran on time) means the line is dead. */
export const ROOM_SILENT_MS = 65_000;
/** A timer that fires this late means the tab was busy or asleep: do not judge the line on it. */
const LATE_TIMER_MS = 3000;

export interface RoomTabStorage {
  load(): RoomTabState | null;
  save(state: RoomTabState): void;
  clear(): void;
}

export interface RoomSeatStorage {
  get(code: string): string | null;
  remember(code: string, token: string): void;
  forget(code: string): void;
  newToken(): string;
}

export interface RoomSeatChannel {
  announceTakeover(token: string): void;
  listenTakeover(holds: (token: string) => boolean, onTaken: () => void): () => void;
}

export interface RoomUrlSync {
  pushRoom(code: string): void;
  pushHome(): void;
  shareUrl(code: string): string | null;
}

/** Seam for scheduling room timers: global timers in production, in-memory fake in tests. */
export interface RoomTimerAdapter {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

interface BeginAttempt {
  readonly generation: number;
  readonly resuming: boolean;
  failed: boolean;
  leftOnPurpose: boolean;
  answered: boolean;
}

export interface RoomClientSnapshot {
  code: string | null;
  selfId: string | null;
  hostId: string | null;
  isHost: boolean;
  locationMode: RoomLocationMode;
  phase: "idle" | "connecting" | "in";
  connecting: boolean;
  error: string | null;
  linkError: string | null;
  pathCode: string | null;
  shareUrl: string | null;
  preferOpen: boolean;
  needsHomeLink: boolean;
  openNonce: number;
  roomExpired: boolean;
  reconnecting: boolean;
  reconnectMessage: string | null;
}

export interface RoomClientOptions<R> {
  pathFromUrl: RoomPathCode;
  dispatch: (action: SessionAction<R>) => void;
  onOpenChange?: (open: boolean) => void;
  socketAdapter?: RoomSocketAdapter;
  socketUrl?: () => string;
  tabStorage?: RoomTabStorage;
  seatStorage?: RoomSeatStorage;
  seatChannel?: RoomSeatChannel;
  url?: RoomUrlSync;
  forgetSolve?: (code: string) => void;
  copyText?: (url: string) => Promise<boolean>;
  now?: () => number;
  timers?: RoomTimerAdapter;
}

const DEFAULT_TAB_STORAGE: RoomTabStorage = {
  load: loadRoomTab,
  save: saveRoomTab,
  clear: clearRoomTab,
};

const DEFAULT_SEAT_STORAGE: RoomSeatStorage = {
  get: storedSeat,
  remember: rememberSeat,
  forget: forgetSeat,
  newToken: newSeatToken,
};

const DEFAULT_SEAT_CHANNEL: RoomSeatChannel = {
  announceTakeover: announceSeatTakeover,
  listenTakeover: listenSeatTakeover,
};

const DEFAULT_URL_SYNC: RoomUrlSync = {
  pushRoom: pushRoomPath,
  pushHome: pushHomePath,
  shareUrl: (code) => (typeof window === "undefined" ? null : roomShareUrl(window.location.origin, code)),
};

const DEFAULT_TIMERS: RoomTimerAdapter = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer),
};

/**
 * Framework-free room session controller behind RoomSocketAdapter and RoomTimerAdapter seams.
 * Owns socket lifecycle, reconnect backoff, liveness/ping/timeout, seat storage,
 * BroadcastChannel tab takeover coordination, and room state transitions.
 */
export class RoomClient<R> {
  private readonly socketAdapter: RoomSocketAdapter;
  private readonly socketUrl: () => string;
  private readonly tabStorage: RoomTabStorage;
  private readonly seatStorage: RoomSeatStorage;
  private readonly seatChannel: RoomSeatChannel;
  private readonly url: RoomUrlSync;
  private readonly forgetSolve: (code: string) => void;
  private readonly copyText: (url: string) => Promise<boolean>;
  private readonly now: () => number;
  private readonly timers: RoomTimerAdapter;
  private readonly pathFromUrl: RoomPathCode;
  private readonly pathCode: string | null;

  private dispatch: (action: SessionAction<R>) => void;
  private onOpenChange?: (open: boolean) => void;

  private code: string | null = null;
  private selfId: string | null = null;
  private hostId: string | null = null;
  private locationMode: RoomLocationMode = "free";
  private connecting = false;
  private error: string | null = null;
  private linkError: string | null;
  private openNonce = 0;
  private reconnecting = false;

  private conn: RoomConnection | null = null;
  private generation = 0;
  private autoJoinDone = false;
  private pendingCreds: { password: string; name: string } | null = null;
  private retryIndex: number | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  private dropStartedAt: number | null = null;
  private lastAlive = 0;

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessSelfId: string | null = null;

  private stopTakeover: (() => void) | null = null;
  private stopEnvListeners: (() => void) | null = null;
  private started = false;

  private readonly listeners = new Set<() => void>();
  private snapshotCache: RoomClientSnapshot;

  constructor(options: RoomClientOptions<R>) {
    this.pathFromUrl = options.pathFromUrl;
    this.pathCode = options.pathFromUrl === "invalid" || options.pathFromUrl === null ? null : options.pathFromUrl;
    this.linkError = options.pathFromUrl === "invalid" ? ROOM_PATH_INVALID : null;
    this.dispatch = options.dispatch;
    this.onOpenChange = options.onOpenChange;
    this.socketAdapter = options.socketAdapter ?? createWebSocketAdapter();
    this.socketUrl = options.socketUrl ?? (() => roomSocketUrl(window.location));
    this.tabStorage = options.tabStorage ?? DEFAULT_TAB_STORAGE;
    this.seatStorage = options.seatStorage ?? DEFAULT_SEAT_STORAGE;
    this.seatChannel = options.seatChannel ?? DEFAULT_SEAT_CHANNEL;
    this.url = options.url ?? DEFAULT_URL_SYNC;
    this.forgetSolve = options.forgetSolve ?? forgetRoomSolve;
    this.copyText = options.copyText ?? copyToClipboard;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.snapshotCache = this.buildSnapshot();
  }

  /** Update host callbacks without restarting the session or notifying subscribers. */
  syncCallbacks(callbacks: {
    dispatch: (action: SessionAction<R>) => void;
    onOpenChange?: (open: boolean) => void;
  }): void {
    this.dispatch = callbacks.dispatch;
    this.onOpenChange = callbacks.onOpenChange;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): RoomClientSnapshot => this.snapshotCache;

  start(): void {
    if (this.started) return;
    this.started = true;

    this.stopTakeover = this.seatChannel.listenTakeover(
      (token) => this.selfId !== null && this.tabStorage.load()?.resume === token,
      () => this.handleSeatTakenOver(),
    );

    if (typeof window !== "undefined" && typeof document !== "undefined") {
      const onOnline = () => this.handleOnline();
      const onOffline = () => this.handleOffline();
      const onVisibility = () => {
        this.handleVisibilityChange(document.visibilityState === "hidden" ? "hidden" : "visible");
      };
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      document.addEventListener("visibilitychange", onVisibility);
      this.stopEnvListeners = () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }

    // A broken `/r/...` link: the callout explains it, and the address goes back home.
    if (this.pathFromUrl === "invalid") {
      this.url.pushHome();
    }

    this.maybeAutoJoin();
    this.syncLiveness();
  }

  dispose(): void {
    if (!this.started) return;
    this.started = false;
    this.generation += 1;
    this.clearTimers();
    this.stopLiveness();
    this.stopTakeover?.();
    this.stopTakeover = null;
    this.stopEnvListeners?.();
    this.stopEnvListeners = null;
    this.conn?.close();
    this.conn = null;
    // StrictMode remounts in dev: let the /r/<code> auto-join run again.
    this.autoJoinDone = false;
  }

  readonly goHome = (): void => {
    this.linkError = null;
    this.error = null;
    this.url.pushHome();
    this.emitChange();
  };

  readonly startNewRoom = (): void => {
    this.error = null;
    this.linkError = null;
    this.tabStorage.clear();
    this.autoJoinDone = false;
    this.url.pushHome();
    this.openNonce += 1;
    this.emitChange();
    this.onOpenChange?.(true);
  };

  readonly requestOpenRoom = (): void => {
    this.openNonce += 1;
    this.emitChange();
    this.onOpenChange?.(true);
  };

  readonly create = (name: string, password: string, initialMode: RoomLocationMode = "free"): void => {
    this.pendingCreds = { password, name };
    const resume = this.seatStorage.newToken();
    this.begin((conn) => conn.create({ name, password, resume, location_mode: initialMode }));
  };

  readonly setLocationMode = (nextMode: RoomLocationMode): void => {
    this.conn?.setLocationMode(nextMode);
  };

  readonly join = (roomCode: string, password: string, name: string): void => {
    const normalized = normalizeRoomCode(roomCode);
    if (normalized === null) {
      this.setError(ROOM_CODE_MESSAGE);
      return;
    }
    this.pendingCreds = { password, name };
    const prior = this.tabStorage.load();
    const go = (resume: string) => {
      this.tabStorage.save({
        code: normalized,
        password,
        name,
        ...(prior?.code === normalized && prior.lng !== undefined && prior.lat !== undefined
          ? { lng: prior.lng, lat: prior.lat }
          : {}),
        // This tab's seat token, chosen before the first join so racing rejoins share one seat.
        resume,
      });
      this.url.pushRoom(normalized);
      this.begin((conn) => conn.join(this.joinHello(normalized, name, password)));
    };
    if (prior?.code === normalized && prior.resume !== undefined) {
      go(prior.resume);
      return;
    }
    // Always reuse this browser's seat token for this room and take over any older tab
    // so clicking the link twice never leaves duplicate pins.
    const earlier = this.seatStorage.get(normalized);
    if (earlier === null) {
      go(this.seatStorage.newToken());
      return;
    }
    this.seatChannel.announceTakeover(earlier);
    go(earlier);
  };

  readonly leave = (): void => {
    const conn = this.conn;
    const wasReconnecting = this.retryIndex !== null;
    this.stopRetrying();
    this.stopLiveness();
    const left = this.tabStorage.load();
    if (left !== null) {
      this.seatStorage.forget(left.code);
      this.forgetSolve(left.code);
    }
    this.tabStorage.clear();
    this.url.pushHome();
    if (conn === null || wasReconnecting) {
      this.resetToIdle({ bumpGeneration: true, closeConn: conn });
      return;
    }
    conn.leave();
  };

  readonly copy = (url: string): Promise<boolean> => this.copyText(url);

  readonly moveIfSelf = (id: string, lng: number, lat: number): void => {
    this.withSelf(id, (conn) => conn?.move(lng, lat));
  };

  readonly commitSelfPosition = (lng: number, lat: number): void => {
    if (this.selfId === null) return;
    this.rememberSelfPoint(lng, lat);
    this.conn?.moveNow(lng, lat);
  };

  readonly renameIfSelf = (id: string, name: string): void => {
    this.withSelf(id, (conn) => {
      // A rejoin on a new seat (or after a restart) sends this name, so it must not fall back to 朋友A.
      const tab = this.tabStorage.load();
      if (tab !== null) this.tabStorage.save({ ...tab, name });
      conn?.rename(name);
    });
  };

  readonly setModeIfSelf = (id: string, mode: TravelMode): void => {
    this.withSelf(id, (conn) => conn?.setTravelMode(mode));
  };

  handleOnline(): void {
    if (this.retryTimer === null) return;
    this.timers.clearTimeout(this.retryTimer);
    this.attemptResume();
  }

  handleOffline(): void {
    if (this.selfId === null) return;
    this.reconnecting = true;
    this.emitChange();
    if (this.retryTimer === null) this.conn?.close();
  }

  handleVisibilityChange(state: "visible" | "hidden"): void {
    if (state === "hidden") return;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.attemptResume();
    }
    if (this.selfId !== null && this.conn !== null) {
      const asked = this.now();
      this.conn.ping();
      if (this.probeTimer !== null) this.timers.clearTimeout(this.probeTimer);
      this.probeTimer = this.timers.setTimeout(() => {
        this.probeTimer = null;
        const late = this.now() - asked > 8000 + LATE_TIMER_MS;
        if (!late && this.lastAlive < asked) this.conn?.close();
      }, 8000);
    }
  }

  private buildSnapshot(): RoomClientSnapshot {
    const phase = this.selfId !== null ? "in" : this.connecting ? "connecting" : "idle";
    const shareUrl = this.code !== null ? this.url.shareUrl(this.code) : null;
    const preferOpen = this.linkError !== null || this.pathCode !== null;
    const roomExpired = this.error !== null && isMissingRoomError(this.error);
    const needsHomeLink =
      this.linkError !== null || (this.error !== null && (roomExpired || this.error === ROOM_PATH_INVALID));
    return {
      code: this.code,
      selfId: this.selfId,
      hostId: this.hostId,
      isHost: this.selfId !== null && this.hostId === this.selfId,
      locationMode: this.locationMode,
      phase,
      connecting: this.connecting,
      error: this.error,
      linkError: this.linkError,
      pathCode: this.pathCode,
      shareUrl,
      preferOpen,
      needsHomeLink,
      openNonce: this.openNonce,
      roomExpired,
      reconnecting: this.reconnecting,
      reconnectMessage: this.reconnecting ? ROOM_RECONNECTING : null,
    };
  }

  private emitChange(): void {
    this.snapshotCache = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }

  private withSelf(id: string, fn: (conn: RoomConnection | null) => void): void {
    if (this.selfId === null || id !== this.selfId) return;
    fn(this.conn);
  }

  private setError(message: string, onBeforeEmit?: () => void): void {
    const wasExpired = this.error !== null && isMissingRoomError(this.error);
    this.error = message;
    onBeforeEmit?.();
    this.emitChange();
    if (!wasExpired && isMissingRoomError(message)) {
      this.onOpenChange?.(false);
    }
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    if (this.attemptTimer !== null) this.timers.clearTimeout(this.attemptTimer);
    this.retryTimer = null;
    this.attemptTimer = null;
  }

  private stopRetrying(): void {
    this.clearTimers();
    this.retryIndex = null;
    this.dropStartedAt = null;
    this.reconnecting = false;
  }

  private syncLiveness(): void {
    if (this.selfId === null) {
      this.stopLiveness();
      return;
    }
    if (this.livenessSelfId === this.selfId && this.pingTimer !== null) return;
    this.stopLiveness();
    this.livenessSelfId = this.selfId;
    this.lastAlive = this.now();
    let due = this.now() + ROOM_PING_MS;
    const check = () => {
      const conn = this.conn;
      if (conn === null) return;
      if (this.now() - this.lastAlive > ROOM_SILENT_MS) conn.close();
      else conn.ping();
    };
    this.pingTimer = this.timers.setInterval(() => {
      const late = this.now() - due > LATE_TIMER_MS;
      due = this.now() + ROOM_PING_MS;
      if (late) {
        // Give queued messages a chance before judging.
        this.lastAlive = Math.max(this.lastAlive, this.now() - ROOM_PING_MS);
        this.conn?.ping();
        return;
      }
      check();
    }, ROOM_PING_MS);
  }

  private stopLiveness(): void {
    if (this.pingTimer !== null) this.timers.clearInterval(this.pingTimer);
    if (this.probeTimer !== null) this.timers.clearTimeout(this.probeTimer);
    this.pingTimer = null;
    this.probeTimer = null;
    this.livenessSelfId = null;
  }

  private rememberSelfPoint(lng: number, lat: number): void {
    const tab = this.tabStorage.load();
    if (tab === null || !onTaiwanIsland(lng, lat)) return;
    this.tabStorage.save({ ...tab, lng, lat });
  }

  private joinHello(code: string, name: string, password: string): RoomHello & { code: string } {
    const tab = this.tabStorage.load();
    const hello: RoomHello & { code: string } = { code, name, password };
    if (
      tab?.code === code &&
      tab.lng !== undefined &&
      tab.lat !== undefined &&
      onTaiwanIsland(tab.lng, tab.lat)
    ) {
      hello.lng = tab.lng;
      hello.lat = tab.lat;
    }
    if (tab?.code === code && tab.resume !== undefined) hello.resume = tab.resume;
    return hello;
  }

  private resetToIdle(
    options: {
      error?: string;
      pushHome?: boolean;
      closeConn?: RoomConnection | null;
      bumpGeneration?: boolean;
      stopRetrying?: boolean;
      clearTab?: boolean;
      extraClosePanel?: boolean;
    } = {},
  ): void {
    const wasInRoom = this.selfId !== null;
    if (options.stopRetrying) this.stopRetrying();
    this.stopLiveness();
    if (options.bumpGeneration) this.generation += 1;
    options.closeConn?.close();
    if (options.clearTab) this.tabStorage.clear();
    this.conn = null;
    this.code = null;
    this.selfId = null;
    this.hostId = null;
    this.connecting = false;
    if (options.error !== undefined) this.error = options.error;
    this.dispatch({ type: "roomLeft" });
    if (options.pushHome) this.url.pushHome();
    this.emitChange();
    if (wasInRoom || options.extraClosePanel) this.onOpenChange?.(false);
  }

  private handleSeatTakenOver(): void {
    this.resetToIdle({
      stopRetrying: true,
      bumpGeneration: true,
      closeConn: this.conn,
      clearTab: true,
      error: "你已在另一個分頁開啟這個房間",
    });
  }

  /** Out of retries, or the room said no: back to playing alone. */
  private giveUp(message: string): void {
    const wasExpired = this.error !== null && isMissingRoomError(this.error);
    this.resetToIdle({
      stopRetrying: true,
      error: message,
      pushHome: true,
      extraClosePanel: !wasExpired && isMissingRoomError(message),
    });
  }

  private begin(hello: (conn: RoomConnection) => void, resuming = false): void {
    const attempt: BeginAttempt = {
      generation: ++this.generation,
      resuming,
      failed: false,
      leftOnPurpose: false,
      answered: false,
    };
    this.clearTimers();
    if (!resuming) {
      this.retryIndex = null;
      this.reconnecting = false;
    }
    this.connecting = true;
    this.error = null;
    this.conn?.close();
    let socket;
    try {
      socket = this.socketAdapter.connect(this.socketUrl());
    } catch {
      if (resuming) {
        this.scheduleRetry();
        return;
      }
      this.connecting = false;
      this.setError(ROOM_SERVER_DOWN);
      return;
    }
    const conn = new RoomConnection(
      socket,
      {
        onAlive: () => {
          if (attempt.generation === this.generation) this.lastAlive = this.now();
        },
        onRoom: (message) => this.handleRoom(attempt, message),
        onFriends: (message) => this.handleFriends(attempt, message),
        onError: (message) => this.handleError(attempt, conn, message),
        onLeft: () => this.handleLeft(attempt, conn),
        onClose: () => this.handleClose(attempt, conn),
      },
      undefined,
      this.now,
      (fn, ms) => this.timers.setTimeout(fn, ms),
      (timer) => this.timers.clearTimeout(timer),
    );
    this.conn = conn;
    if (resuming) {
      this.armAttemptTimeout(attempt, conn, this.now() + ROOM_ATTEMPT_TIMEOUT_MS);
    }
    this.emitChange();
    hello(conn);
  }

  private handleRoom(attempt: BeginAttempt, message: Extract<ServerMessage, { op: "room" }>): void {
    if (attempt.generation !== this.generation) return;
    attempt.answered = true;
    if (this.attemptTimer !== null) this.timers.clearTimeout(this.attemptTimer);
    this.attemptTimer = null;
    const wasInRoom = this.selfId !== null;
    const sameSeat = this.selfId === message.selfId;
    this.code = message.code;
    this.selfId = message.selfId;
    if (message.hostId !== undefined) this.hostId = message.hostId;
    if (message.locationMode !== undefined) this.locationMode = message.locationMode;
    this.retryIndex = null;
    this.dropStartedAt = null;
    this.reconnecting = false;
    this.connecting = false;
    this.error = null;
    this.linkError = null;
    const creds = this.pendingCreds ?? this.tabStorage.load();
    const prior = this.tabStorage.load();
    const self = message.friends.find((friend) => friend.id === message.selfId);
    this.tabStorage.save({
      code: message.code,
      password: creds?.password ?? "",
      name: creds?.name ?? "",
      ...(self !== undefined && self.placed !== false
        ? { lng: self.lng, lat: self.lat }
        : prior?.lng !== undefined
          ? { lng: prior.lng, lat: prior.lat }
          : {}),
      ...(message.resume !== undefined ? { resume: message.resume } : {}),
    });
    if (message.resume !== undefined) this.seatStorage.remember(message.code, message.resume);
    this.pendingCreds = null;
    this.url.pushRoom(message.code);
    if (attempt.resuming && sameSeat) {
      // Same seat back: keep the meeting run and this browser's pin.
      this.dispatch({
        type: "roomFriends",
        friends: message.friends,
        hostId: message.hostId,
        locationMode: message.locationMode,
      });
    } else if (attempt.resuming) {
      // The old seat had expired: a new one, but the friends, name and results stay.
      this.dispatch({ type: "roomReseated", selfId: message.selfId, friends: message.friends });
    } else {
      this.dispatch({
        type: "roomEntered",
        code: message.code,
        selfId: message.selfId,
        friends: message.friends,
        hostId: message.hostId,
        locationMode: message.locationMode,
      });
    }
    this.syncLiveness();
    this.emitChange();
    if (!wasInRoom) this.onOpenChange?.(false);
  }

  private handleFriends(attempt: BeginAttempt, message: Extract<ServerMessage, { op: "friends" }>): void {
    if (attempt.generation !== this.generation) return;
    const selfId = this.selfId;
    if (selfId !== null) {
      const self = message.friends.find((friend) => friend.id === selfId);
      if (self !== undefined && self.placed !== false) this.rememberSelfPoint(self.lng, self.lat);
    }
    if (message.hostId !== undefined) this.hostId = message.hostId;
    if (message.locationMode !== undefined) this.locationMode = message.locationMode;
    this.dispatch({
      type: "roomFriends",
      friends: message.friends,
      hostId: message.hostId,
      locationMode: message.locationMode,
    });
    this.emitChange();
  }

  private handleError(attempt: BeginAttempt, conn: RoomConnection, message: string): void {
    if (attempt.generation !== this.generation) return;
    attempt.failed = true;
    if (attempt.resuming && !attempt.answered) {
      // The room is gone, the password changed, or it is full.
      conn.close();
      this.giveUp(message);
      return;
    }
    this.setError(message, () => {
      if (this.selfId === null) {
        this.connecting = false;
        conn.close();
      }
    });
  }

  private handleLeft(attempt: BeginAttempt, conn: RoomConnection): void {
    if (attempt.generation !== this.generation) return;
    attempt.leftOnPurpose = true;
    this.resetToIdle({ closeConn: conn, pushHome: true });
  }

  private handleClose(attempt: BeginAttempt, conn: RoomConnection): void {
    if (attempt.generation !== this.generation) return;
    if (this.conn === conn) this.conn = null;
    if (attempt.leftOnPurpose || attempt.failed) {
      this.connecting = false;
      this.emitChange();
      return;
    }
    if (this.selfId !== null) {
      // Not on purpose: keep friends and results, rejoin the same seat.
      if (!attempt.resuming || attempt.answered) this.retryIndex = 0;
      this.scheduleRetry();
      return;
    }
    this.connecting = false;
    this.setError(ROOM_SERVER_DOWN);
  }

  private armAttemptTimeout(attempt: BeginAttempt, conn: RoomConnection, due: number): void {
    // A busy tab runs this timer late, maybe before the queued reply: wait once more then.
    this.attemptTimer = this.timers.setTimeout(() => {
      this.attemptTimer = null;
      if (attempt.generation !== this.generation || attempt.answered) return;
      if (this.now() - due > LATE_TIMER_MS) {
        this.armAttemptTimeout(attempt, conn, this.now() + 1000);
        return;
      }
      conn.close();
    }, Math.max(0, due - this.now()));
  }

  private attemptResume(): void {
    this.retryTimer = null;
    const tab = this.tabStorage.load();
    if (tab === null) {
      this.giveUp(ROOM_DISCONNECTED);
      return;
    }
    this.pendingCreds = { password: tab.password, name: tab.name };
    this.begin((conn) => conn.join(this.joinHello(tab.code, tab.name, tab.password)), true);
  }

  private scheduleRetry(): void {
    const index = this.retryIndex ?? 0;
    this.dropStartedAt ??= this.now();
    if (this.now() - this.dropStartedAt > ROOM_RETRY_WINDOW_MS) {
      this.giveUp(ROOM_DISCONNECTED);
      return;
    }
    this.retryIndex = index + 1;
    this.conn = null;
    this.reconnecting = true;
    this.connecting = false;
    this.clearTimers();
    this.emitChange();
    const delay =
      ROOM_RETRY_DELAYS_MS[Math.min(index, ROOM_RETRY_DELAYS_MS.length - 1)] ?? ROOM_RETRY_DELAYS_MS[5];
    this.retryTimer = this.timers.setTimeout(() => this.attemptResume(), delay);
  }

  private maybeAutoJoin(): void {
    if (this.pathCode === null || this.autoJoinDone || this.selfId !== null || this.connecting) return;
    this.autoJoinDone = true;
    const tab = this.tabStorage.load();
    const password = tab?.code === this.pathCode ? tab.password : "";
    const name = tab?.code === this.pathCode ? tab.name : "";
    this.join(this.pathCode, password, name);
  }
}
