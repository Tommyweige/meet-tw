import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAction } from "../components/session";
import type { RoomSocket, RoomSocketAdapter } from "./connection";
import { MSG_NO_ROOM, ROOM_CODE_MESSAGE, ROOM_DISCONNECTED, ROOM_RECONNECTING, ROOM_SERVER_DOWN } from "./protocol";
import { ROOM_PATH_INVALID } from "./roomLink";
import {
  ROOM_ATTEMPT_TIMEOUT_MS,
  ROOM_PING_MS,
  ROOM_RETRY_DELAYS_MS,
  ROOM_RETRY_WINDOW_MS,
  RoomClient,
  type RoomClientOptions,
  type RoomSeatChannel,
  type RoomSeatStorage,
  type RoomTabStorage,
  type RoomTimerAdapter,
  type RoomUrlSync,
} from "./roomClient";
import type { RoomTabState } from "./roomSession";

class FakeSocket implements RoomSocket {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) listener({});
  }

  open(): void {
    this.readyState = 1;
    for (const listener of this.listeners.get("open") ?? []) listener({});
  }

  serverMessage(payload: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: JSON.stringify(payload) });
    }
  }
}

class FakeSocketAdapter implements RoomSocketAdapter {
  sockets: FakeSocket[] = [];
  throwOnConnect = false;

  connect(url: string): RoomSocket {
    if (this.throwOnConnect) throw new Error("connection refused");
    const socket = new FakeSocket(url);
    this.sockets.push(socket);
    return socket;
  }

  last(): FakeSocket {
    const socket = this.sockets[this.sockets.length - 1];
    if (!socket) throw new Error("No socket created");
    return socket;
  }
}

function memoryTabStorage(): RoomTabStorage & { state: RoomTabState | null } {
  const store = {
    state: null as RoomTabState | null,
    load() {
      return store.state;
    },
    save(next: RoomTabState) {
      store.state = { ...next };
    },
    clear() {
      store.state = null;
    },
  };
  return store;
}

function memorySeatStorage(): RoomSeatStorage & { tokens: Map<string, string>; seq: number } {
  const store = {
    tokens: new Map<string, string>(),
    seq: 0,
    get(code: string) {
      return store.tokens.get(code) ?? null;
    },
    remember(code: string, token: string) {
      store.tokens.set(code, token);
    },
    forget(code: string) {
      store.tokens.delete(code);
    },
    newToken() {
      store.seq += 1;
      return `generated-token-${String(store.seq).padStart(4, "0")}`;
    },
  };
  return store;
}

function memorySeatChannel(): RoomSeatChannel & {
  announced: string[];
  emitTakeover(token: string): void;
} {
  const listeners: Array<{ holds: (token: string) => boolean; onTaken: () => void }> = [];
  const channel = {
    announced: [] as string[],
    announceTakeover(token: string) {
      channel.announced.push(token);
    },
    listenTakeover(holds: (token: string) => boolean, onTaken: () => void) {
      const entry = { holds, onTaken };
      listeners.push(entry);
      return () => {
        const idx = listeners.indexOf(entry);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    emitTakeover(token: string) {
      for (const listener of [...listeners]) {
        if (listener.holds(token)) listener.onTaken();
      }
    },
  };
  return channel;
}

function memoryUrlSync(): RoomUrlSync & { paths: string[] } {
  const sync = {
    paths: [] as string[],
    pushRoom(code: string) {
      sync.paths.push(`/r/${code}`);
    },
    pushHome() {
      sync.paths.push("/");
    },
    shareUrl(code: string) {
      return `https://meet.example/r/${code}`;
    },
  };
  return sync;
}

interface ScheduledTimer {
  id: number;
  fn: () => void;
  due: number;
  intervalMs: number | null;
}

class FakeTimerAdapter implements RoomTimerAdapter {
  now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  get activeTimeouts(): number {
    let count = 0;
    for (const timer of this.timers.values()) {
      if (timer.intervalMs === null) count += 1;
    }
    return count;
  }

  get activeIntervals(): number {
    let count = 0;
    for (const timer of this.timers.values()) {
      if (timer.intervalMs !== null) count += 1;
    }
    return count;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { id, fn, due: this.now + Math.max(0, ms), intervalMs: null });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    this.timers.delete(timer as unknown as number);
  }

  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const id = this.nextId++;
    this.timers.set(id, { id, fn, due: this.now + Math.max(0, ms), intervalMs: Math.max(0, ms) });
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(timer: ReturnType<typeof setInterval>): void {
    this.timers.delete(timer as unknown as number);
  }

  advanceBy(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let next: ScheduledTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.due > target) continue;
        if (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) {
          next = timer;
        }
      }
      if (next === null) break;
      this.now = next.due;
      if (next.intervalMs === null) {
        this.timers.delete(next.id);
      } else {
        next.due = this.now + next.intervalMs;
      }
      next.fn();
    }
    this.now = target;
  }
}

const FRIEND_A = { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.5, lat: 25 };
const FRIEND_B = { id: "f2", slot: 1, name: "小華", color: "#FF2BD6", lng: 121.6, lat: 25.1 };

function createHarness(overrides: Partial<RoomClientOptions<unknown>> = {}) {
  const adapter = new FakeSocketAdapter();
  const tabStorage = memoryTabStorage();
  const seatStorage = memorySeatStorage();
  const seatChannel = memorySeatChannel();
  const url = memoryUrlSync();
  const forgottenSolves: string[] = [];
  const dispatched: SessionAction<unknown>[] = [];
  const openChanges: boolean[] = [];
  const notifications: number[] = [];
  const client = new RoomClient<unknown>({
    pathFromUrl: null,
    dispatch: (action) => dispatched.push(action),
    onOpenChange: (open) => openChanges.push(open),
    socketAdapter: adapter,
    socketUrl: () => "ws://test.local/rooms/ws",
    tabStorage,
    seatStorage,
    seatChannel,
    url,
    forgetSolve: (code) => forgottenSolves.push(code),
    copyText: async () => true,
    now: () => Date.now(),
    ...overrides,
  });

  const unsubscribe = client.subscribe(() => notifications.push(client.getSnapshot().openNonce));
  client.start();

  return {
    client,
    adapter,
    tabStorage,
    seatStorage,
    seatChannel,
    url,
    forgottenSolves,
    dispatched,
    openChanges,
    notifications,
    advanceClock(ms: number) {
      vi.advanceTimersByTime(ms);
    },
    cleanup() {
      unsubscribe();
      client.dispose();
    },
  };
}

describe("RoomClient (framework-free, in-memory adapter)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates and enters a room, updates snapshot, and closes the room popover", () => {
    const h = createHarness();
    h.client.create("小明", "pw", "gps");
    const socket = h.adapter.last();
    socket.open();

    expect(socket.url).toBe("ws://test.local/rooms/ws");
    expect(socket.sent[0]).toEqual({
      op: "create",
      name: "小明",
      password: "pw",
      resume: "generated-token-0001",
      location_mode: "gps",
    });
    expect(h.client.getSnapshot().phase).toBe("connecting");

    socket.serverMessage({
      op: "room",
      code: "0042",
      self_id: "f1",
      host_id: "f1",
      location_mode: "gps",
      resume: "server-seat-token",
      friends: [FRIEND_A],
    });

    expect(h.client.getSnapshot()).toMatchObject({
      code: "0042",
      selfId: "f1",
      hostId: "f1",
      isHost: true,
      locationMode: "gps",
      phase: "in",
      error: null,
      linkError: null,
      shareUrl: "https://meet.example/r/0042",
      reconnecting: false,
      reconnectMessage: null,
    });
    expect(h.seatStorage.get("0042")).toBe("server-seat-token");
    expect(h.tabStorage.state).toMatchObject({
      code: "0042",
      password: "pw",
      name: "小明",
      lng: 121.5,
      lat: 25,
      resume: "server-seat-token",
    });
    expect(h.url.paths).toEqual(["/r/0042"]);
    expect(h.dispatched).toEqual([
      {
        type: "roomEntered",
        code: "0042",
        selfId: "f1",
        friends: [FRIEND_A],
        hostId: "f1",
        locationMode: "gps",
      },
    ]);
    expect(h.openChanges).toEqual([false]);
    h.cleanup();
  });

  it("rejects invalid room codes without opening a socket", () => {
    const h = createHarness();
    h.client.join("12", "", "小明");
    expect(h.adapter.sockets).toHaveLength(0);
    expect(h.client.getSnapshot().error).toBe(ROOM_CODE_MESSAGE);
    h.cleanup();
  });

  it("reports ROOM_SERVER_DOWN when initial socket connect throws", () => {
    const h = createHarness();
    h.adapter.throwOnConnect = true;
    h.client.join("1234", "", "小明");
    expect(h.client.getSnapshot().phase).toBe("idle");
    expect(h.client.getSnapshot().error).toBe(ROOM_SERVER_DOWN);
    h.cleanup();
  });

  it("reconnects with backoff, preserves seat on resume, and gives up after retry window", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({
      op: "room",
      code: "1234",
      self_id: "f1",
      resume: "seat-token",
      friends: [FRIEND_A, FRIEND_B],
    });
    h.dispatched.length = 0;

    // Unexpected drop enters reconnecting immediately.
    first.close();
    expect(h.client.getSnapshot().reconnecting).toBe(true);
    expect(h.client.getSnapshot().reconnectMessage).toBe(ROOM_RECONNECTING);
    expect(h.client.getSnapshot().selfId).toBe("f1");

    // 1st retry at 1s succeeds with same seat -> roomFriends (not roomEntered).
    h.advanceClock(ROOM_RETRY_DELAYS_MS[0] - 1);
    expect(h.adapter.sockets).toHaveLength(1);
    h.advanceClock(1);
    expect(h.adapter.sockets).toHaveLength(2);
    const second = h.adapter.last();
    second.open();
    expect(second.sent[0]).toMatchObject({ op: "join", code: "1234", password: "pw", name: "小明", resume: "seat-token" });

    second.serverMessage({
      op: "room",
      code: "1234",
      self_id: "f1",
      resume: "seat-token",
      friends: [FRIEND_A, FRIEND_B],
    });
    expect(h.client.getSnapshot().reconnecting).toBe(false);
    expect(h.dispatched).toEqual([
      {
        type: "roomFriends",
        friends: [FRIEND_A, FRIEND_B],
        hostId: undefined,
        locationMode: undefined,
      },
    ]);

    // Drop again and fail past the retry window -> roomLeft + ROOM_DISCONNECTED + onOpenChange(false).
    h.dispatched.length = 0;
    h.openChanges.length = 0;
    second.close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[0]);
    h.adapter.last().close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[1]);
    h.adapter.last().close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[2]);
    h.adapter.last().close();
    h.advanceClock(ROOM_RETRY_WINDOW_MS);
    h.adapter.last().close();
    expect(h.client.getSnapshot().reconnecting).toBe(false);
    expect(h.client.getSnapshot().selfId).toBeNull();
    expect(h.client.getSnapshot().error).toBe(ROOM_DISCONNECTED);
    expect(h.dispatched).toEqual([{ type: "roomLeft" }]);
    expect(h.openChanges).toEqual([false]);
    h.cleanup();
  });

  it("dispatches roomReseated when a rejoin gets a new seat id", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A, FRIEND_B] });
    h.dispatched.length = 0;

    first.close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[0]);
    const second = h.adapter.last();
    second.open();
    const reseated = { ...FRIEND_A, id: "f9", slot: 2 };
    second.serverMessage({ op: "room", code: "1234", self_id: "f9", resume: "seat-token", friends: [FRIEND_B, reseated] });

    expect(h.client.getSnapshot().selfId).toBe("f9");
    expect(h.dispatched).toEqual([{ type: "roomReseated", selfId: "f9", friends: [FRIEND_B, reseated] }]);
    h.cleanup();
  });

  it("times out a hung reconnect attempt after ROOM_ATTEMPT_TIMEOUT_MS and retries", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });

    first.close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[0]);
    expect(h.adapter.sockets).toHaveLength(2);
    // Socket never answers; attempt timeout closes it and schedules retry #2.
    h.advanceClock(ROOM_ATTEMPT_TIMEOUT_MS + ROOM_RETRY_DELAYS_MS[1]);
    expect(h.adapter.sockets).toHaveLength(3);
    h.cleanup();
  });

  it("retries immediately on handleOnline and enters reconnecting immediately on handleOffline", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });

    h.client.handleOffline();
    expect(h.client.getSnapshot().reconnecting).toBe(true);
    expect(first.readyState).toBe(3);

    // Back online before the 1s backoff expires triggers immediate retry.
    h.client.handleOnline();
    expect(h.adapter.sockets).toHaveLength(2);
    h.cleanup();
  });

  it("pings periodically and closes a silent socket after ROOM_SILENT_MS", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });

    h.advanceClock(ROOM_PING_MS);
    expect(first.sent.filter((m) => m.op === "ping")).toHaveLength(1);

    // Pong keeps the line alive.
    first.serverMessage({ op: "pong", in_room: true });
    h.advanceClock(ROOM_PING_MS);
    expect(first.sent.filter((m) => m.op === "ping")).toHaveLength(2);
    expect(first.readyState).toBe(1);

    // Go silent past ROOM_SILENT_MS: t=20s was last alive, so t=60s (40s) and t=80s (60s) stay open,
    // and t=100s (80s > 65s) closes the socket and starts reconnecting.
    h.advanceClock(ROOM_PING_MS);
    expect(first.readyState).toBe(1);
    h.advanceClock(ROOM_PING_MS);
    expect(first.readyState).toBe(1);
    h.advanceClock(ROOM_PING_MS);
    expect(first.readyState).toBe(3);
    expect(h.client.getSnapshot().reconnecting).toBe(true);
    h.cleanup();
  });

  it("probes on visibility visible and closes a dead socket after 8s without a reply", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });

    h.advanceClock(1000);
    h.client.handleVisibilityChange("visible");
    expect(first.sent.filter((m) => m.op === "ping")).toHaveLength(1);
    h.advanceClock(8000);
    expect(first.readyState).toBe(3);
    expect(h.client.getSnapshot().reconnecting).toBe(true);
    h.cleanup();
  });

  it("reuses stored seat and announces takeover when joining a room", () => {
    const h = createHarness();
    h.seatStorage.remember("1234", "earlier-seat-token");
    h.client.join("1234", "", "小明");
    const socket = h.adapter.last();
    socket.open();

    expect(h.seatChannel.announced).toEqual(["earlier-seat-token"]);
    expect(socket.sent[0]).toMatchObject({ op: "join", code: "1234", resume: "earlier-seat-token" });
    h.cleanup();
  });

  it("yields cleanly when another tab takes over this tab's seat", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const socket = h.adapter.last();
    socket.open();
    socket.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });
    h.dispatched.length = 0;
    h.openChanges.length = 0;

    h.seatChannel.emitTakeover("seat-token");

    expect(socket.readyState).toBe(3);
    expect(h.tabStorage.state).toBeNull();
    expect(h.client.getSnapshot().selfId).toBeNull();
    expect(h.client.getSnapshot().error).toBe("你已在另一個分頁開啟這個房間");
    expect(h.dispatched).toEqual([{ type: "roomLeft" }]);
    expect(h.openChanges).toEqual([false]);

    // Must not reconnect after yielding.
    h.advanceClock(30_000);
    expect(h.adapter.sockets).toHaveLength(1);
    h.cleanup();
  });

  it("handles leave, missing room expiration, and explicit open requests", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const socket = h.adapter.last();
    socket.open();
    socket.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });
    h.dispatched.length = 0;
    h.openChanges.length = 0;

    h.client.leave();
    expect(socket.sent.some((m) => m.op === "leave")).toBe(true);
    expect(h.seatStorage.get("1234")).toBeNull();
    expect(h.forgottenSolves).toEqual(["1234"]);
    expect(h.tabStorage.state).toBeNull();

    socket.serverMessage({ op: "left" });
    expect(h.client.getSnapshot().selfId).toBeNull();
    expect(h.dispatched).toEqual([{ type: "roomLeft" }]);
    expect(h.openChanges).toEqual([false]);

    // Request open and start new room both bump openNonce and emit onOpenChange(true).
    h.client.requestOpenRoom();
    expect(h.client.getSnapshot().openNonce).toBe(1);
    expect(h.openChanges).toEqual([false, true]);

    h.client.startNewRoom();
    expect(h.client.getSnapshot().openNonce).toBe(2);
    expect(h.openChanges).toEqual([false, true, true]);

    // Missing room error sets roomExpired and closes room popover.
    h.client.join("9999", "", "小明");
    const missing = h.adapter.last();
    missing.open();
    missing.serverMessage({ op: "error", message: MSG_NO_ROOM });
    expect(h.client.getSnapshot().roomExpired).toBe(true);
    expect(h.client.getSnapshot().needsHomeLink).toBe(true);
    expect(h.openChanges).toEqual([false, true, true, false]);
    h.cleanup();
  });

  it("persists self rename for rejoin and guards self-only mutations", () => {
    const h = createHarness();
    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A, FRIEND_B] });

    h.client.moveIfSelf("f2", 121.55, 25.05);
    h.client.renameIfSelf("f2", "別人");
    h.client.setModeIfSelf("f2", "scooter");
    expect(first.sent.filter((m) => m.op === "move" || m.op === "rename" || m.op === "set_travel_mode")).toHaveLength(0);

    h.client.moveIfSelf("f1", 121.55, 25.05);
    h.client.commitSelfPosition(121.56, 25.06);
    h.client.renameIfSelf("f1", "小安");
    h.client.setModeIfSelf("f1", "scooter");
    h.client.setLocationMode("gps");

    expect(first.sent).toContainEqual({ op: "move", lng: 121.55, lat: 25.05 });
    expect(first.sent).toContainEqual({ op: "move", lng: 121.56, lat: 25.06 });
    expect(first.sent).toContainEqual({ op: "rename", name: "小安" });
    expect(first.sent).toContainEqual({ op: "set_travel_mode", mode: "scooter" });
    expect(first.sent).toContainEqual({ op: "set_mode", location_mode: "gps" });
    expect(h.tabStorage.state?.name).toBe("小安");
    expect(h.tabStorage.state?.lng).toBe(121.56);
    expect(h.tabStorage.state?.lat).toBe(25.06);

    first.close();
    h.advanceClock(ROOM_RETRY_DELAYS_MS[0]);
    const second = h.adapter.last();
    second.open();
    expect(second.sent[0]).toMatchObject({ op: "join", code: "1234", name: "小安", lng: 121.56, lat: 25.06, resume: "seat-token" });
    h.cleanup();
  });

  it("handles invalid URL path by setting linkError and redirecting home", () => {
    const h = createHarness({ pathFromUrl: "invalid" });
    expect(h.client.getSnapshot().linkError).toBe(ROOM_PATH_INVALID);
    expect(h.client.getSnapshot().needsHomeLink).toBe(true);
    expect(h.url.paths).toEqual(["/"]);

    h.client.goHome();
    expect(h.client.getSnapshot().linkError).toBeNull();
    h.cleanup();
  });

  it("auto-joins from a valid room path on start", () => {
    const h = createHarness({ pathFromUrl: "4321" });
    expect(h.adapter.sockets).toHaveLength(1);
    const socket = h.adapter.last();
    socket.open();
    expect(socket.sent[0]).toMatchObject({ op: "join", code: "4321" });
    h.cleanup();
  });
});

describe("RoomClient (fake RoomTimerAdapter, no vi.useFakeTimers)", () => {
  it("drives reconnect backoff, attempt timeout, ping liveness, visibility probe, and move throttling without global fake timers", () => {
    const timers = new FakeTimerAdapter();
    const h = createHarness({
      timers,
      now: () => timers.now,
    });

    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });

    // Move throttling flows through the injected RoomTimerAdapter + now clock.
    h.client.moveIfSelf("f1", 121.51, 25.01);
    h.client.moveIfSelf("f1", 121.52, 25.02);
    expect(first.sent.filter((m) => m.op === "move")).toEqual([{ op: "move", lng: 121.51, lat: 25.01 }]);
    timers.advanceBy(1000);
    expect(first.sent.filter((m) => m.op === "move")).toEqual([
      { op: "move", lng: 121.51, lat: 25.01 },
      { op: "move", lng: 121.52, lat: 25.02 },
    ]);

    // Periodic ping fires strictly on fake interval ticks.
    expect(timers.activeIntervals).toBe(1);
    timers.advanceBy(ROOM_PING_MS - 1000);
    expect(first.sent.filter((m) => m.op === "ping")).toHaveLength(1);

    // Visibility probe closes a dead socket after 8s with no reply.
    h.client.handleVisibilityChange("visible");
    expect(first.sent.filter((m) => m.op === "ping")).toHaveLength(2);
    timers.advanceBy(7999);
    expect(first.readyState).toBe(1);
    timers.advanceBy(1);
    expect(first.readyState).toBe(3);
    expect(h.client.getSnapshot().reconnecting).toBe(true);

    // Backoff schedules retry #1 via fake setTimeout.
    expect(timers.activeTimeouts).toBe(1);
    timers.advanceBy(ROOM_RETRY_DELAYS_MS[0] - 1);
    expect(h.adapter.sockets).toHaveLength(1);
    timers.advanceBy(1);
    expect(h.adapter.sockets).toHaveLength(2);

    // Hung reconnect attempt times out via fake setTimeout and schedules retry #2.
    timers.advanceBy(ROOM_ATTEMPT_TIMEOUT_MS + ROOM_RETRY_DELAYS_MS[1]);
    expect(h.adapter.sockets).toHaveLength(3);

    // Clean disposal cancels all pending timeouts and intervals.
    h.cleanup();
    expect(timers.activeTimeouts).toBe(0);
    expect(timers.activeIntervals).toBe(0);
  });

  it("closes a silent socket strictly via the fake RoomTimerAdapter and clears missing-room panel via setError", () => {
    const timers = new FakeTimerAdapter();
    const h = createHarness({
      timers,
      now: () => timers.now,
    });

    h.client.join("1234", "pw", "小明");
    const first = h.adapter.last();
    first.open();
    first.serverMessage({ op: "room", code: "1234", self_id: "f1", resume: "seat-token", friends: [FRIEND_A] });
    h.openChanges.length = 0;

    // Last alive at t=0; t=20s, t=40s, t=60s stay open; t=80s (>65s) closes.
    timers.advanceBy(ROOM_PING_MS * 3);
    expect(first.readyState).toBe(1);
    timers.advanceBy(ROOM_PING_MS);
    expect(first.readyState).toBe(3);
    expect(h.client.getSnapshot().reconnecting).toBe(true);

    // Server replies with missing-room error during reconnect -> gives up and closes popover.
    timers.advanceBy(ROOM_RETRY_DELAYS_MS[0]);
    const second = h.adapter.last();
    second.open();
    second.serverMessage({ op: "error", message: MSG_NO_ROOM });
    expect(h.client.getSnapshot().roomExpired).toBe(true);
    expect(h.client.getSnapshot().selfId).toBeNull();
    expect(h.openChanges).toEqual([false]);
    expect(timers.activeTimeouts).toBe(0);
    expect(timers.activeIntervals).toBe(0);
    h.cleanup();
  });
});
