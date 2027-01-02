// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { createPortal } from "react-dom";
import type {
  GraphStatus,
  NearbyPlace,
  SnapCheckPoint,
  SnapCheckResult,
  SolveOk,
  SolveRequest,
} from "./types/api";
import { DESTINATION_ID } from "./components/destination";
import type { FriendPlayback } from "./types/playback";
import type { Roads } from "./types/roads";

const mapState = vi.hoisted(() => ({
  lng: 121.5,
  lat: 25.03,
  props: null as null | {
    onMapClick: (lng: number, lat: number) => void;
    pending?: { lng: number; lat: number } | null;
    pendingLabel?: string;
    onConfirmPending?: () => void;
    markerWarnings?: Record<string, string>;
    camera?: { event: "search-pick" | "tab-switched" | "room-entered"; seq: number } | null;
    markers?: { id: string; name: string }[];
    lockedFriendIds?: ReadonlySet<string>;
    fitPadding?: { top: number; right: number; bottom: number; left: number };
    controlsHost?: HTMLElement | null;
    metroRoutes?: { name: string; color: string }[];
    pointLabel?: { text: string; href: string } | null;
  },
}));

const fakeApi = vi.hoisted(() => ({
  solve: vi.fn(),
  roads: vi.fn(),
  playback: vi.fn(),
  graphStatus: vi.fn(),
  geocode: vi.fn(),
  suggest: vi.fn(),
  snapCheck: vi.fn(),
  metroRoutes: vi.fn(),
}));

vi.mock("./map/MapView", () => ({
  default: function MapViewStub(props: NonNullable<(typeof mapState)["props"]>) {
    mapState.props = props;
    return (
      <div>
        <button type="button" onClick={() => props.onMapClick(mapState.lng, mapState.lat)}>
          地圖
        </button>
        {props.pending != null && (
          <button type="button" onClick={() => props.onConfirmPending?.()}>
            {props.pendingLabel}
          </button>
        )}
        {props.pointLabel && (
          <a href={props.pointLabel.href} target="_blank" rel="noopener noreferrer">
            {props.pointLabel.text}
          </a>
        )}
        {props.controlsHost
          ? createPortal(
              <>
                <button type="button" aria-label="放大">放大</button>
                <button type="button" aria-label="縮小">縮小</button>
                <button type="button" aria-label="地圖圖層">圖層</button>
                <button type="button" aria-label="對準標記">對準</button>
                <button type="button" aria-label="地圖出處">出處</button>
              </>,
              props.controlsHost,
            )
          : null}
      </div>
    );
  },
}));

// App prepares runs off-thread in production; tests use a stub.
vi.mock("./map/prepareRunClient", () => ({
  prepareRunAsync: async () => ({
    roads: { length: 0, startIndices: new Uint32Array(), attributes: {} },
    friends: [],
  }),
}));

vi.mock("@deck.gl/core", () => {
  throw new Error("deck.gl must not load");
});
vi.mock("@deck.gl/extensions", () => {
  throw new Error("deck.gl must not load");
});
vi.mock("@deck.gl/layers", () => {
  throw new Error("deck.gl must not load");
});
vi.mock("@deck.gl/mapbox", () => {
  throw new Error("deck.gl must not load");
});
vi.mock("@deck.gl/maplibre", () => {
  throw new Error("deck.gl must not load");
});
vi.mock("maplibre-gl", () => {
  throw new Error("maplibre must not load");
});

vi.mock("./api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api/client")>();
  return { ...actual, getApi: () => Promise.resolve(fakeApi) };
});

import { isDismissTap } from "./map/dismissGuard";
import { OFF_ISLAND_MESSAGE } from "./map/island";
import { resetGraphicsTier } from "./map/graphicsTier";
import { MSG_NO_ROOM } from "./rooms/protocol";
import { ROOM_EXPIRED_HEADLINE } from "./rooms/roomLink";
import App from "./App";

const GRAPH: GraphStatus = {
  loaded: true,
  data_source: "test",
  data_version: "test",
  node_count: 1,
  edge_count: 0,
};

function emptyRoads(): Roads {
  return {
    nodeLon: Float64Array.of(121.55),
    nodeLat: Float64Array.of(25.04),
    edgeFrom: new Int32Array(),
    edgeTo: new Int32Array(),
    coordOffsets: Uint32Array.of(0),
    coords: new Float64Array(),
  };
}

function playbackFor(friends: { friendId: string; color: string }[]): FriendPlayback[] {
  return friends.map((friend) => ({
    friendId: friend.friendId,
    color: friend.color,
    stepCount: 1,
    settleNode: Int32Array.of(0),
    settleStep: Int32Array.of(1),
    settleDist: Float64Array.of(500),
    settlePredEdge: Int32Array.of(-1),
    discoverNode: Int32Array.of(0),
    discoverStep: Int32Array.of(0),
  }));
}

function solveOk(req: SolveRequest): SolveOk {
  return {
    status: "ok",
    run_id: "run-1",
    objective: req.destination ? "fixed" : req.objective,
    region_bbox: [121.5, 25.0, 121.6, 25.1],
    meeting: { node_id: 1, lon: 121.55, lat: 25.04, county: "臺北市", district: "信義區", road: "信義路" },
    total_distance_m: 1000,
    max_distance_m: 800,
    tie_note: req.destination ? "" : "這是依上述規則選出的路口，可能有其他同樣好的路口。",
    friends: req.friends.map((friend) => ({
      friend_id: friend.friend_id,
      name: friend.name,
      color: friend.color,
      snapped_lon: friend.lng,
      snapped_lat: friend.lat,
      snap_distance_m: 12,
      distance_m: 500,
      path: [
        [friend.lng, friend.lat],
        [121.55, 25.04],
      ],
      visited_nodes: 3,
      explored_edges: 4,
      execution_time_ms: 2,
    })),
    nearby_places: [
      { place_id: 1, name: "台北101", category: "景點", lon: 121.551, lat: 25.041, distance_m: 80 },
    ],
    notes: ["這是模擬資料，不是真的道路。"],
  };
}

const NEAR_CAFE: NearbyPlace = {
  place_id: "near",
  name: "近的咖啡",
  category: "咖啡店",
  lon: 121.551,
  lat: 25.041,
  distance_m: 40,
};
/** Solve returns these 附近地點, which stay off the map and out of the shop list. */
function solveWithPlaces(places: NearbyPlace[]): void {
  fakeApi.solve.mockImplementation((req: SolveRequest) => {
    fakeApi.playback.mockResolvedValue(
      playbackFor(req.friends.map((friend) => ({ friendId: friend.friend_id, color: friend.color }))),
    );
    const ok = solveOk(req);
    ok.nearby_places = places;
    return Promise.resolve(ok);
  });
}

function okSnap(points: SnapCheckPoint[]): SnapCheckResult[] {
  return points.map((point) => ({
    id: point.id,
    ok: true,
    snap_distance_m: 0,
    snapped_lng: point.lng,
    snapped_lat: point.lat,
    island: 0,
  }));
}

/** Phone layout when true. Read when matchMedia is called, so a test can set it before render. */
let phone = false;

function installDomStubs(): void {
  Element.prototype.scrollIntoView = vi.fn();
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = () => {};
    HTMLElement.prototype.releasePointerCapture = () => {};
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: phone && query === "(max-width: 960px)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
  window.requestAnimationFrame = vi.fn(() => 1);
  window.cancelAnimationFrame = vi.fn();
}

async function clickMap(user: UserEvent, lng: number, lat: number): Promise<void> {
  mapState.lng = lng;
  mapState.lat = lat;
  await user.click(screen.getByRole("button", { name: "地圖" }));
}

async function addTwoFriends(user: UserEvent): Promise<void> {
  await clickMap(user, 121.5, 25.03);
  await screen.findByRole("textbox", { name: "朋友名字" });
  await clickMap(user, 121.51, 25.04);
  expect(screen.getAllByRole("textbox", { name: "朋友名字" })).toHaveLength(2);
}

async function chooseRestaurant(user: UserEvent): Promise<void> {
  const button = screen.getByRole("button", { name: "餐廳" });
  if (button.getAttribute("aria-pressed") !== "true") await user.click(button);
}

/** Meeting tab, two friends, a shop category, solve; the result shows immediately without loading animation. */
async function finishMeeting(user: UserEvent): Promise<void> {
  await addTwoFriends(user);
  await chooseRestaurant(user);
  const solve = screen.queryByRole("button", { name: "找集合點" });
  if (solve) await user.click(solve);
  await screen.findByRole("heading", { name: /^集合點：/, hidden: true });
}

/** Minimal room socket: opens at once, records what is sent, and lets a test speak for the server. */
class FakeRoomSocket {
  static instances: FakeRoomSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();
  constructor() {
    FakeRoomSocket.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
    if (type === "open") {
      queueMicrotask(() => {
        this.readyState = 1;
        listener({});
      });
    }
  }
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) listener({});
  }
  serverMessage(payload: unknown) {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: JSON.stringify(payload) });
  }
}

describe("App", () => {
  beforeEach(() => {
    phone = false;
    sessionStorage.clear();
    localStorage.setItem("trn.seen-onboarding", "1");
    installDomStubs();
    mapState.lng = 121.5;
    mapState.lat = 25.03;
    mapState.props = null;
    fakeApi.solve.mockImplementation((req: SolveRequest) => {
      fakeApi.playback.mockResolvedValue(
        playbackFor(req.friends.map((friend) => ({ friendId: friend.friend_id, color: friend.color }))),
      );
      return Promise.resolve(solveOk(req));
    });
    fakeApi.roads.mockResolvedValue(emptyRoads());
    fakeApi.playback.mockResolvedValue(playbackFor([]));
    fakeApi.graphStatus.mockResolvedValue(GRAPH);
    fakeApi.geocode.mockResolvedValue([]);
    fakeApi.suggest.mockResolvedValue([]);
    fakeApi.snapCheck.mockImplementation((points: SnapCheckPoint[]) => Promise.resolve(okSnap(points)));
    fakeApi.metroRoutes.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("on a phone, joins a room by code, shows everyone, and offers a name without blocking", async () => {
    phone = true;
    FakeRoomSocket.instances = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function WebSocket() {
        return new FakeRoomSocket();
      }),
    );
    try {
      const user = userEvent.setup();
      render(<App />);
      const card = screen.getByRole("region", { name: "控制面板" });
      await user.click(within(card).getByRole("button", { name: "加入或開房間" }));
      const dialog = screen.getByRole("dialog", { name: "房間" });
      await user.type(within(dialog).getByLabelText("房間代碼"), "1234");
      await user.click(within(dialog).getByRole("button", { name: "加入房間" }));
      await waitFor(() => expect(FakeRoomSocket.instances).toHaveLength(1));
      const socket = FakeRoomSocket.instances[0]!;
      await waitFor(() => expect(socket.sent[0]).toEqual(expect.objectContaining({ op: "join", code: "1234" })));

      const before = mapState.props?.camera?.seq ?? 0;
      act(() =>
        socket.serverMessage({
          op: "room",
          code: "1234",
          self_id: "f2",
          friends: [
            { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.5654, lat: 25.033, placed: false },
            { id: "f2", slot: 1, name: "朋友B", color: "#FF2BD6", lng: 121.5654, lat: 25.033, placed: false },
          ],
        }),
      );

      expect(mapState.props?.camera?.event).toBe("room-entered");
      expect(mapState.props?.camera?.seq ?? 0).toBeGreaterThan(before);
      expect(card.getAttribute("data-size")).toBe("collapsed");
      expect(mapState.props?.lockedFriendIds?.has("f1")).toBe(true);
      expect(mapState.props?.lockedFriendIds?.has("f2")).toBe(false);
      expect(within(card).getByText("拖曳有藍框的標記到你的位置，或搜尋地點設定你在哪裡。")).toBeTruthy();

      const prompt = within(card).getByRole("form", { name: "改名字" });
      expect(within(prompt).getByText("大家看到的你叫「朋友B」。要換成你的名字嗎？")).toBeTruthy();
      await user.type(within(prompt).getByLabelText("你的名字"), "阿華");
      await user.click(within(prompt).getByRole("button", { name: "改名" }));
      await waitFor(() =>
        expect(socket.sent).toContainEqual(expect.objectContaining({ op: "rename", name: "阿華" })),
      );
    } finally {
      vi.unstubAllGlobals();
      cleanup();
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      localStorage.clear();
    }
  });

  it("hides the rename offer for this room after 先不用", async () => {
    phone = true;
    FakeRoomSocket.instances = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function WebSocket() {
        return new FakeRoomSocket();
      }),
    );
    try {
      const user = userEvent.setup();
      render(<App />);
      const card = screen.getByRole("region", { name: "控制面板" });
      await user.click(within(card).getByRole("button", { name: "加入或開房間" }));
      const dialog = screen.getByRole("dialog", { name: "房間" });
      await user.type(within(dialog).getByLabelText("房間代碼"), "5678");
      await user.click(within(dialog).getByRole("button", { name: "加入房間" }));
      await waitFor(() => expect(FakeRoomSocket.instances).toHaveLength(1));
      act(() =>
        FakeRoomSocket.instances[0]!.serverMessage({
          op: "room",
          code: "5678",
          self_id: "f2",
          friends: [{ id: "f2", slot: 1, name: "朋友B", color: "#FF2BD6", lng: 121.5, lat: 25.03 }],
        }),
      );
      await user.click(within(card).getByRole("button", { name: "先不用" }));
      expect(within(card).queryByRole("form", { name: "改名字" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      cleanup();
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      localStorage.clear();
    }
  });

  it("gives the map the 捷運 routes", async () => {
    fakeApi.metroRoutes.mockResolvedValue([
      { id: "TRTC-BR", system: "臺北捷運", line_id: "BR", name: "文湖線", color: "#b57a25", paths: [] },
    ]);
    render(<App />);
    await waitFor(() =>
      expect(mapState.props?.metroRoutes).toEqual([expect.objectContaining({ name: "文湖線", color: "#b57a25" })]),
    );
  });

  it("swaps to result view on solve and returns to edit view via 編輯", async () => {
    const user = userEvent.setup();
    render(<App />);

    await finishMeeting(user);

    const heading = screen.getByRole("heading", { name: /^集合點：/ });
    expect(screen.queryByRole("heading", { name: /^朋友（/ })).toBeNull();
    expect(screen.getByText("2 位朋友 · 餐廳")).toBeTruthy();
    expect(heading.closest("section")?.textContent ?? "").toContain("開車時間以平均時速 40 公里粗估");

    await user.click(screen.getByRole("button", { name: "編輯" }));
    expect(screen.getByRole("heading", { name: /^朋友（/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "查看結果" }));
    expect(screen.getByRole("heading", { name: /^集合點：/ })).toBeTruthy();
  });

  it("names the meeting goals in plain language and still sends min_sum or minimax", async () => {
    const user = userEvent.setup();
    render(<App />);
    await clickMap(user, 121.52, 25.05);
    await clickMap(user, 121.53, 25.06);
    await clickMap(user, 121.54, 25.07);

    const sum = screen.getByRole("radio", { name: "省時" });
    const farthest = screen.getByRole("radio", { name: "公平" });
    expect(sum.getAttribute("aria-checked")).toBe("false");
    expect(farthest.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("radio", { name: "總距離最短" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "最遠那位最短" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "大家加起來最近" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "不要有人特別遠" })).toBeNull();

    await chooseRestaurant(user);
    expect(fakeApi.solve).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await waitFor(() => expect(fakeApi.solve).toHaveBeenCalledTimes(1));
    expect((fakeApi.solve.mock.calls[0]![0] as SolveRequest).objective).toBe("minimax");

    await user.click(await screen.findByRole("button", { name: "編輯" }));
    fakeApi.solve.mockClear();
    await user.click(screen.getByRole("radio", { name: "省時" }));
    expect(fakeApi.solve).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "省時" }).getAttribute("aria-checked")).toBe("true");

    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await waitFor(() => expect(fakeApi.solve).toHaveBeenCalledTimes(1));
    expect((fakeApi.solve.mock.calls[0]![0] as SolveRequest).objective).toBe("min_sum");

    expect(await screen.findByText("改用「公平」時：最遠約 1 分鐘（0.80 公里），總距離 1.00 公里")).toBeTruthy();
  });

  it("scrolls to the result every time 看結果 is pressed", async () => {
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    const afterFirst = scroll.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
    await user.click(await screen.findByRole("button", { name: "重播" }));
    await user.click(screen.getByRole("button", { name: "看結果" }));

    expect(scroll.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it("asks before adding a friend when a result is already showing", async () => {
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);
    expect(screen.queryByRole("dialog", { name: "附近地點" })).toBeNull();

    expect(screen.getByText("2 位朋友 · 餐廳")).toBeTruthy();

    await clickMap(user, 121.52, 25.05);

    expect(screen.getByText("2 位朋友 · 餐廳")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "在這裡加人" }));

    expect(screen.getByText("3 位朋友 · 公平 · 餐廳")).toBeTruthy();
    expect(screen.getByText(/位置改了，結果是舊的/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "附近地點" })).toBeNull();
  });

  it("on a phone, a pin added off the road after a run shows its warning once and turns 重新計算 off", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);
    fakeApi.snapCheck.mockImplementation((points: SnapCheckPoint[]) =>
      Promise.resolve(
        points.map((point) => {
          const off = point.lng === 121.52;
          return {
            id: point.id,
            ok: !off,
            snap_distance_m: off ? null : 0,
            snapped_lng: off ? null : point.lng,
            snapped_lat: off ? null : point.lat,
            island: off ? null : 0,
          };
        }),
      ),
    );
    await clickMap(user, 121.52, 25.05);
    await user.click(screen.getByRole("button", { name: "在這裡加人" }));

    const card = screen.getByRole("region", { name: "控制面板" });
    await waitFor(() => expect(within(card).getAllByText(/的位置不在路邊，請重新放置/)).toHaveLength(1), { timeout: 3000 });
    expect((within(card).getByRole("button", { name: "重新計算" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("puts a removed friend back in the same place", async () => {
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);

    const names = () =>
      screen.getAllByRole("textbox", { name: "朋友名字" }).map((el) => (el as HTMLInputElement).value);
    expect(names()).toEqual(["朋友A", "朋友B"]);

    await user.click(screen.getByRole("button", { name: "移除 朋友A" }));
    expect(names()).toEqual(["朋友B"]);

    await user.click(screen.getByRole("button", { name: "復原" }));
    expect(names()).toEqual(["朋友A", "朋友B"]);
  });

  it("drops a search pick that finishes after the tab changed", async () => {
    let resolveSnap: (results: SnapCheckResult[]) => void = () => {};
    fakeApi.snapCheck.mockImplementation(
      () =>
        new Promise<SnapCheckResult[]>((resolve) => {
          resolveSnap = resolve;
        }),
    );
    fakeApi.geocode.mockResolvedValue([
      { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
    ]);

    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "台北車站");
    const submitted = user.click(screen.getByRole("button", { name: "搜尋" }));
    await vi.waitFor(() => expect(fakeApi.snapCheck).toHaveBeenCalled());

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    await act(async () => {
      resolveSnap([
        {
          id: "search",
          ok: true,
          snap_distance_m: 12,
          snapped_lng: 121.5171,
          snapped_lat: 25.0479,
          island: 0,
        },
      ]);
    });
    await submitted;

    expect(screen.queryByText(/已移到最近的道路/)).toBeNull();
    await user.click(screen.getByRole("tab", { name: "找集合點" }));
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
    expect(screen.queryByText(/已移到最近的道路/)).toBeNull();
  });

  it("shows a placement warning on the destination row", async () => {
    const warning = "目的地附近沒有可開車的路，請換個位置";
    fakeApi.snapCheck.mockImplementation((points: SnapCheckPoint[]) =>
      Promise.resolve(
        points.map((point) =>
          point.id === DESTINATION_ID
            ? {
                id: point.id,
                ok: false,
                snap_distance_m: null,
                snapped_lng: null,
                snapped_lat: null,
                island: null,
              }
            : {
                id: point.id,
                ok: true,
                snap_distance_m: 0,
                snapped_lng: point.lng,
                snapped_lat: point.lat,
                island: 0,
              },
        ),
      ),
    );

    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    await clickMap(user, 121.56, 25.05);

    await waitFor(() => expect(screen.getAllByText(warning)).toHaveLength(1), { timeout: 3000 });
    const inspector = screen.getByRole("complementary", { name: "控制面板" });
    const row = within(inspector).getByText("目的地").closest("li");
    expect(row?.classList.contains("has-warning")).toBe(true);
    // The row is flagged; the sentence itself is shown once, next to the button.
    expect(row?.textContent ?? "").not.toContain(warning);
    expect(within(row as HTMLElement).getByRole("img", { name: warning })).toBeTruthy();
    expect(mapState.props?.markerWarnings?.[DESTINATION_ID]).toBe(warning);
  });

  it("on a phone, an off-road destination shows its warning once in the collapsed sheet and turns 開始計算 off", async () => {
    phone = true;
    const warning = "目的地附近沒有可開車的路，請換個位置";
    fakeApi.snapCheck.mockImplementation((points: SnapCheckPoint[]) =>
      Promise.resolve(
        points.map((point) => ({
          id: point.id,
          ok: point.id !== DESTINATION_ID,
          snap_distance_m: point.id === DESTINATION_ID ? null : 0,
          snapped_lng: point.id === DESTINATION_ID ? null : point.lng,
          snapped_lat: point.id === DESTINATION_ID ? null : point.lat,
          island: point.id === DESTINATION_ID ? null : 0,
        })),
      ),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    await clickMap(user, 121.56, 25.05);
    await clickMap(user, 121.52, 25.04);

    const card = screen.getByRole("region", { name: "控制面板" });
    await waitFor(() => expect(within(card).getAllByText(warning)).toHaveLength(1), { timeout: 3000 });
    expect(card.getAttribute("data-size")).toBe("collapsed");
    expect((within(card).getByRole("button", { name: "開始計算" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(within(card).getByRole("button", { name: "重新放目的地" }));
    expect(within(card).queryByText(warning)).toBeNull();
    expect(within(card).getByText("搜尋或在地圖上點一下，先放目的地。")).toBeTruthy();
  });

  it("does not show the page title or subtitle on desktop", () => {
    render(<App />);

    expect(screen.queryByRole("heading", { name: "台灣道路演算法遊樂場" })).toBeNull();
    expect(screen.queryByText("找出大家最好會合的地方，或看兩點之間怎麼走。")).toBeNull();
  });

  it("puts the loaded road count in the inspector footer", async () => {
    render(<App />);

    const note = await screen.findByText("時間依道路等級均速粗估，未含即時路況");
    expect(note.className).toBe("chrome-meta-footer");
    expect(note.getAttribute("title")).toBe("1 個路口 · 未含即時路況");
    expect(screen.queryByRole("heading", { name: "台灣道路演算法遊樂場" })).toBeNull();
    expect(screen.getAllByText("時間依道路等級均速粗估，未含即時路況")).toHaveLength(1);
    expect(screen.getByRole("complementary", { name: "控制面板" }).contains(note)).toBe(true);
  });

  it("sets the camera request to search-pick with a higher seq when a place is picked", async () => {
    fakeApi.geocode.mockResolvedValue([
      { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
    ]);
    const user = userEvent.setup();
    render(<App />);
    const before = mapState.props?.camera?.seq ?? 0;

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "台北車站");
    await user.click(screen.getByRole("button", { name: "搜尋" }));
    await screen.findByRole("textbox", { name: "朋友名字" });

    expect(mapState.props?.camera?.event).toBe("search-pick");
    expect(mapState.props?.camera?.seq ?? 0).toBeGreaterThan(before);
  });

  it("leaves the camera request unchanged when the map is clicked", async () => {
    const user = userEvent.setup();
    render(<App />);
    const before = mapState.props?.camera;

    await clickMap(user, 121.52, 25.05);

    expect(mapState.props?.camera).toBe(before);
  });

  it("sets the camera request to tab-switched when another tab is clicked, and not when that tab is clicked again", async () => {
    const user = userEvent.setup();
    render(<App />);
    const before = mapState.props?.camera?.seq ?? 0;

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));

    expect(mapState.props?.camera?.event).toBe("tab-switched");
    expect(mapState.props?.camera?.seq ?? 0).toBeGreaterThan(before);

    const seq = mapState.props?.camera?.seq;
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    expect(mapState.props?.camera?.seq).toBe(seq);
  });

  it("puts modes and search in a toolbar and the rest in the inspector", async () => {
    render(<App />);

    const toolbar = screen.getByRole("toolbar", { name: "工具列" });
    expect(toolbar.contains(screen.getByRole("tab", { name: "找集合點" }))).toBe(true);
    expect(toolbar.contains(screen.getByRole("tab", { name: "到指定地點" }))).toBe(true);
    expect(screen.queryByRole("tab", { name: "A→B 路線" })).toBeNull();
    expect(screen.queryByRole("button", { name: "找路線" })).toBeNull();
    expect(screen.queryByRole("button", { name: "送出" })).toBeNull();
    expect(screen.queryByRole("button", { name: "更多" })).toBeNull();
    expect(toolbar.contains(screen.getByRole("combobox", { name: "搜尋地點或地址" }))).toBe(true);

    const inspector = screen.getByRole("complementary", { name: "控制面板" });
    expect(inspector.contains(screen.getByRole("heading", { name: /^朋友（/ }))).toBe(true);
    expect(inspector.contains(await screen.findByText("時間依道路等級均速粗估，未含即時路況"))).toBe(true);
    expect(toolbar.contains(screen.getByRole("heading", { name: /^朋友（/ }))).toBe(false);
    expect(screen.queryByRole("heading", { name: "台灣道路演算法遊樂場" })).toBeNull();
  });

  it("pads a fitted run clear of the toolbar and the inspector", () => {
    render(<App />);
    expect(mapState.props?.fitPadding).toEqual({ top: 140, bottom: 84, left: 60, right: 440 });
  });

  it("collapses the desktop panel so it no longer covers the map, then expands it", async () => {
    const user = userEvent.setup();
    render(<App />);

    const inspector = screen.getByRole("complementary", { name: "控制面板" });
    expect(inspector.contains(screen.getByRole("heading", { name: /^朋友（/ }))).toBe(true);

    await user.click(screen.getByRole("button", { name: "收合控制面板" }));

    const toolbar = screen.getByRole("toolbar", { name: "工具列" });
    const reopen = screen.getByRole("button", { name: "展開控制面板" });
    const search = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    expect(screen.queryByRole("complementary", { name: "控制面板" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^朋友（/ })).toBeNull();
    expect(toolbar.contains(reopen)).toBe(false);
    expect(toolbar.contains(screen.getByRole("tab", { name: "找集合點" }))).toBe(true);
    expect(toolbar.contains(search)).toBe(true);
    expect(search.closest(".chrome-search")?.contains(reopen)).toBe(false);
    expect(mapState.props?.fitPadding).toEqual({ top: 140, bottom: 84, left: 60, right: 60 });

    await user.click(reopen);

    expect(screen.getByRole("complementary", { name: "控制面板" }).contains(screen.getByRole("heading", { name: /^朋友（/ }))).toBe(
      true,
    );
    expect(mapState.props?.fitPadding).toEqual({ top: 140, bottom: 84, left: 60, right: 440 });
  });

  it("opens the shared-map room popover outside the inspector and dismisses on tab switch, Escape, or outside click", async () => {
    const user = userEvent.setup();
    render(<App />);

    const inspector = screen.getByRole("complementary", { name: "控制面板" });
    const roomBtn = within(inspector).getByRole("button", { name: "房間" });
    expect(roomBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();

    await user.click(roomBtn);
    expect(roomBtn.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "房間" });
    expect(inspector.contains(dialog)).toBe(false);
    expect(within(dialog).getByRole("button", { name: "開房間" })).toBeTruthy();
    expect(within(dialog).getByLabelText("房間代碼")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    expect(within(inspector).queryByRole("button", { name: "房間" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "找集合點" }));
    expect(within(inspector).getByRole("button", { name: "房間" }).getAttribute("aria-expanded")).toBe("false");

    await user.click(within(inspector).getByRole("button", { name: "房間" }));
    expect(screen.getByRole("dialog", { name: "房間" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
    expect(document.activeElement).toBe(within(inspector).getByRole("button", { name: "房間" }));

    await user.click(within(inspector).getByRole("button", { name: "房間" }));
    expect(screen.getByRole("dialog", { name: "房間" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
  });

  it("opens the shared-map room sheet outside the phone card", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);

    const card = screen.getByRole("region", { name: "控制面板" });
    const roomBtn = within(card).getByRole("button", { name: "房間" });
    expect(roomBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();

    await user.click(roomBtn);
    const dialog = screen.getByRole("dialog", { name: "房間" });
    expect(card.contains(dialog)).toBe(false);
    expect(within(dialog).getByRole("button", { name: "加入房間" })).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "關閉「一起看地圖」" }));
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
  });

  it("on a phone, starts as a short strip under the search, opens map controls from the more menu, and settles at half height", async () => {
    phone = true;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const user = userEvent.setup();
    render(<App />);

    const capsule = screen.getByRole("group", { name: "搜尋" });
    const search = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    const more = screen.getByRole("button", { name: "更多" });
    expect(capsule.contains(search)).toBe(true);
    expect(capsule.contains(more)).toBe(true);
    expect(screen.queryByRole("button", { name: "放大" })).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "工具列" })).toBeNull();

    await user.click(more);
    const menu = document.getElementById("phone-map-menu");
    expect(menu?.contains(search)).toBe(false);
    for (const name of ["放大", "縮小", "對準標記", "地圖出處", "地圖圖層"]) {
      expect(menu?.contains(screen.getByRole("button", { name }))).toBe(true);
    }
    await user.click(more);

    await clickMap(user, 121.52, 25.05);
    await clickMap(user, 121.53, 25.06);
    await clickMap(user, 121.54, 25.07);

    const card = screen.getByRole("region", { name: "控制面板" });
    expect(card.getAttribute("data-size")).toBe("collapsed");
    expect(within(card).getByRole("heading", { name: /^朋友（/ })).toBeTruthy();
    expect(within(card).getByRole("radiogroup", { name: "集合點目標" })).toBeTruthy();
    // Animation speed belongs to playback: it is not part of the setup.
    expect(within(card).queryByRole("radiogroup", { name: "動畫速度" })).toBeNull();
    expect(within(card).getByText("3 位朋友 · 可以計算了")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "找集合點" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "房間" })).toBeTruthy();
    expect(card.contains(screen.getByRole("combobox", { name: "搜尋地點或地址" }))).toBe(false);

    const tabs = screen.getByRole("tablist", { name: "模式" });
    expect(card.contains(tabs)).toBe(true);
    expect(screen.queryByRole("tab", { name: "A→B 路線" })).toBeNull();
    expect(tabs.querySelectorAll('[role="tab"]')).toHaveLength(2);

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    expect(screen.getByRole("tab", { name: "到指定地點" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "① 目的地" })).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "找集合點" }));

    const handle = screen.getByRole("button", { name: "調整面板高度" });
    await user.click(handle);
    expect(card.getAttribute("data-size")).toBe("expanded");
    expect(handle.getAttribute("aria-expanded")).toBe("true");
    expect(mapState.props?.fitPadding).toEqual({ top: 84, bottom: 688, left: 44, right: 44 });

    await user.click(handle);
    expect(card.getAttribute("data-size")).toBe("collapsed");
    expect(handle.getAttribute("aria-expanded")).toBe("false");
    expect(mapState.props?.fitPadding).toEqual({ top: 84, bottom: 224, left: 44, right: 44 });

    await user.click(handle);
    expect(card.getAttribute("data-size")).toBe("expanded");

    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await screen.findByRole("heading", { name: /^集合點：/, hidden: true });
    expect(card.getAttribute("data-size")).toBe("half");
    expect(mapState.props?.fitPadding).toEqual({ top: 84, bottom: 384, left: 44, right: 44 });

    expect(within(card).getByText("3 位朋友 · 公平 · 餐廳")).toBeTruthy();
    const distanceRows = screen
      .queryAllByRole("listitem")
      .filter((item) => (item.textContent ?? "").includes("0.50 公里"));
    expect(distanceRows.map((row) => row.textContent ?? "")).toEqual([
      expect.stringContaining("朋友A"),
      expect.stringContaining("朋友B"),
      expect.stringContaining("朋友C"),
    ]);
    expect(distanceRows.every((row) => (row.textContent ?? "").includes("約 1 分鐘"))).toBe(true);
  });

  it("on a phone, the sheet's main button appears once the mode can run, and runs it", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);

    const card = screen.getByRole("region", { name: "控制面板" });
    expect(within(card).queryByRole("button", { name: "找集合點" })).toBeNull();
    expect(within(card).getByText("點地圖或搜尋，加入第一位朋友。")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "用我的位置" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "送出" })).toBeNull();

    await addTwoFriends(user);
    await user.click(within(card).getByRole("button", { name: "找集合點" }));
    await waitFor(() => expect(fakeApi.solve).toHaveBeenCalledTimes(1));
    expect((fakeApi.solve.mock.calls[0]![0] as SolveRequest).destination).toBeUndefined();

    // Result half-sheet collapses mode tabs; tap 編輯 to switch tabs cleanly.
    await user.click(within(card).getByRole("button", { name: "編輯" }));
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    expect(within(card).queryByRole("button", { name: "開始計算" })).toBeNull();
    await clickMap(user, 121.56, 25.03);
    await clickMap(user, 121.57, 25.04);
    fakeApi.solve.mockClear();
    await user.click(within(card).getByRole("button", { name: "開始計算" }));
    await waitFor(() => expect(fakeApi.solve).toHaveBeenCalledTimes(1));
    expect((fakeApi.solve.mock.calls[0]![0] as SolveRequest).destination).toEqual(
      expect.objectContaining({ lng: 121.56, lat: 25.03 }),
    );
  });

  it("on a phone, keeps 重新計算 outside the part of the sheet that hides when collapsed", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    await clickMap(user, 121.52, 25.05);
    await user.click(screen.getByRole("button", { name: "在這裡加人" }));
    const recalc = await screen.findByRole("button", { name: "重新計算" });
    const card = screen.getByRole("region", { name: "控制面板" });
    expect(card.contains(recalc)).toBe(true);
    expect(recalc.closest(".sheet-body")).toBeNull();
  });

  it("on a phone, 加入或開房間 opens the room dialog", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);

    const card = screen.getByRole("region", { name: "控制面板" });
    await user.click(within(card).getByRole("button", { name: "加入或開房間" }));
    const dialog = screen.getByRole("dialog", { name: "房間" });
    expect(within(dialog).getByRole("button", { name: "開房間" })).toBeTruthy();
  });

  it("shows the network message when the backend is unreachable", async () => {
    fakeApi.graphStatus.mockRejectedValue(new Error("offline"));
    render(<App />);

    expect(await screen.findByText("現在連不上，請稍等一下再按一次")).toBeTruthy();
  });

  const places: Record<string, { name: string; address: string; lat: number; lng: number }> = {
    台北車站: { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
    台北101: { name: "台北101", address: "臺北市信義區", lat: 25.034, lng: 121.5645 },
    高雄駁二: { name: "高雄駁二", address: "高雄市鹽埕區", lat: 22.6195, lng: 120.2816 },
  };

  async function searchPlace(user: UserEvent, query: string): Promise<void> {
    const input = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    await user.clear(input);
    await user.type(input, query);
    await user.click(screen.getByRole("button", { name: "搜尋" }));
  }

  it("shows no search target switch in meeting mode: the placeholder says what a pick does", () => {
    render(<App />);

    expect(screen.getByRole("combobox", { name: "搜尋地點或地址" }).getAttribute("placeholder")).toBe("搜尋地點，例如 台北車站");
    expect(screen.queryByRole("button", { name: /放到/ })).toBeNull();
  });

  it("offers 目的地 as the search target before a destination is set", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));

    expect(screen.getByRole("radio", { name: "目的地", checked: true })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "搜尋地點或地址" }).getAttribute("placeholder")).toContain(
      "搜尋目的地",
    );
  });

  it("adds a person without moving the destination, then moves the destination when that target is chosen", async () => {
    fakeApi.geocode.mockImplementation((q: string) => {
      const place = places[q];
      return Promise.resolve(place ? [place] : []);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));

    await searchPlace(user, "台北車站");
    expect(await screen.findByText("台北車站")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "名字" })).toBeNull();

    expect(await screen.findByRole("radio", { name: "出發的人", checked: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "目的地", checked: false })).toBeTruthy();
    await searchPlace(user, "台北101");
    expect(await screen.findByRole("textbox", { name: "名字" })).toHaveProperty("value", "台北101");
    expect(screen.getByText("台北車站")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "② 出發的人（1/20）" })).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "目的地" }));
    expect(screen.getByRole("radio", { name: "目的地", checked: true })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "搜尋地點或地址" }).getAttribute("placeholder")).toContain(
      "搜尋目的地",
    );

    await searchPlace(user, "高雄駁二");
    expect(await screen.findByText("高雄駁二")).toBeTruthy();
    expect(screen.queryByText("台北車站")).toBeNull();
    expect(screen.getByRole("textbox", { name: "名字" })).toHaveProperty("value", "台北101");
  });

  const nearby = [
    { name: "台北101觀景台", category: "景點", lng: 121.5645, lat: 25.0336, county: "臺北市", district: "信義區" },
    { name: "四四南村", category: "景點", lng: 121.5622, lat: 25.0322, county: "臺北市", district: "信義區" },
  ];
  const coffee = [
    { name: "示範咖啡", category: "咖啡店", lng: 121.5638, lat: 25.0342, county: "臺北市", district: "信義區" },
  ];

  it("shows nearby attractions when the empty search box is focused", async () => {
    fakeApi.suggest.mockResolvedValue(nearby);
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("combobox", { name: "搜尋地點或地址" }));

    expect(await screen.findByRole("listbox", { name: "地點建議" })).toBeTruthy();
    expect(screen.getByRole("option", { name: /台北101觀景台/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /四四南村/ })).toBeTruthy();
    expect(screen.getAllByText("景點 · 信義區")).toHaveLength(2);
    await waitFor(() => expect(fakeApi.suggest).toHaveBeenCalledWith("", [120.96, 23.7], null));
  });

  it("shows suggestions for the text typed in the search box", async () => {
    fakeApi.suggest.mockImplementation((q: string) => Promise.resolve(q === "咖啡" ? coffee : []));
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "咖啡");

    expect(await screen.findByRole("listbox", { name: "地點建議" })).toBeTruthy();
    expect(screen.getByRole("option", { name: /示範咖啡/ })).toBeTruthy();
    expect(screen.getByText("咖啡店 · 信義區")).toBeTruthy();
    await waitFor(() => expect(fakeApi.suggest).toHaveBeenCalledWith("咖啡", [120.96, 23.7], null));
  });

  it("shows the traditional place when the search is typed in simplified characters", async () => {
    const metro = {
      name: "捷運市政府站",
      category: "景點",
      lng: 121.5659,
      lat: 25.0408,
      county: "臺北市",
      district: "信義區",
    };
    fakeApi.suggest.mockImplementation((q: string) => Promise.resolve(q === "地铁" ? [metro] : []));
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "地铁");

    expect(await screen.findByRole("option", { name: /捷運市政府站/ })).toBeTruthy();
    expect(screen.getByText("景點 · 信義區")).toBeTruthy();
    await waitFor(() => expect(fakeApi.suggest).toHaveBeenCalledWith("地铁", [120.96, 23.7], null));
  });

  it("places a friend when the online search is typed in simplified characters", async () => {
    fakeApi.suggest.mockResolvedValue([]);
    fakeApi.geocode.mockImplementation((q: string) =>
      Promise.resolve(
        q === "地铁" ? [{ name: "捷運市政府站", address: "臺北市信義區", lat: 25.0408, lng: 121.5659 }] : [],
      ),
    );
    const user = userEvent.setup();
    render(<App />);

    await searchPlace(user, "地铁");

    expect(await screen.findByRole("textbox", { name: "朋友名字" })).toHaveProperty("value", "捷運市政府站");
    expect(fakeApi.geocode).toHaveBeenCalledWith("地铁", null);
  });

  it("adds a friend when a suggestion is clicked in 找集合點", async () => {
    fakeApi.suggest.mockResolvedValue(nearby);
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("combobox", { name: "搜尋地點或地址" }));
    await user.click(await screen.findByRole("option", { name: /台北101觀景台/ }));

    expect(await screen.findByRole("textbox", { name: "朋友名字" })).toHaveProperty("value", "台北101觀景台");
    expect(screen.queryByRole("listbox", { name: "地點建議" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "搜尋地點或地址" })).toHaveProperty("value", "");
  });

  it("picks the first suggestion with ArrowDown and Enter", async () => {
    fakeApi.suggest.mockResolvedValue(nearby);
    fakeApi.geocode.mockClear();
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("combobox", { name: "搜尋地點或地址" }));
    await screen.findByRole("option", { name: /台北101觀景台/ });
    await user.keyboard("{ArrowDown}{Enter}");

    expect(await screen.findByRole("textbox", { name: "朋友名字" })).toHaveProperty("value", "台北101觀景台");
    expect(fakeApi.geocode).not.toHaveBeenCalled();
  });

  it("runs a place search on Enter when no suggestion is highlighted", async () => {
    fakeApi.suggest.mockResolvedValue(nearby);
    fakeApi.geocode.mockClear();
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    await user.type(input, "台北");
    expect(await screen.findByRole("listbox", { name: "地點建議" })).toBeTruthy();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(fakeApi.geocode).toHaveBeenCalledWith("台北", null));
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
    expect(screen.queryByRole("listbox", { name: "地點建議" })).toBeNull();
  });

  it("explains the animation with a plain legend, and keeps the textbook words and pseudocode in the details", async () => {
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    expect(screen.queryByRole("radiogroup", { name: "動畫速度" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
    await user.click(await screen.findByRole("button", { name: "看結果" }));

    const details = screen.getByText("演算法細節").closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);

    await user.click(screen.getByText("演算法細節"));
    expect(details.open).toBe(true);
    const legend = within(details).getByRole("figure", { name: "動畫圖例" });
    expect(legend.textContent).toContain("已經找到最短路");
    expect(legend.textContent).toContain("正在往外探索的路口");
    expect(legend.textContent).toContain("還沒走到");
    expect(legend.textContent).toContain("各自從自己的位置跑一次");
    expect(within(details).getByRole("radio", { name: "一個路口", checked: true })).toBeTruthy();
    expect(screen.getAllByText(/已確定路口 /)).toHaveLength(2);
    expect(screen.getAllByText(/待確認路口 /)).toHaveLength(2);
    expect(screen.getAllByText(/已檢查道路（relaxation）/)).toHaveLength(2);
    expect(screen.getByText(/每人的已確定路口數一樣/)).toBeTruthy();

    await user.click(screen.getByText("虛擬碼"));
    expect(screen.getByRole("listitem", { current: "step" }).textContent).toContain("搜尋結束");
  });

  it("steps one intersection at a time, seeks, and toggles playback from the keyboard", async () => {
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);
    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await screen.findByRole("heading", { name: /^集合點：/ });
    expect(document.querySelector(".chrome-inspector__footer")).toBeNull();

    await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
    expect(await screen.findByRole("button", { name: "暫停" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "動畫速度" })).toBeNull();
    const footer = document.querySelector(".chrome-inspector__footer") as HTMLElement;
    expect(within(footer).queryByRole("figure", { name: "動畫圖例" })).toBeNull();
    expect(within(footer).queryByRole("radiogroup", { name: "上一步／下一步一次走多少" })).toBeNull();
    expect(screen.getByText("走過 0／1 個路口")).toBeTruthy();
    expect((screen.getByRole("button", { name: "看結果" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "重播" }));
    expect(screen.getByText("走過 0／1 個路口")).toBeTruthy();

    await user.click(screen.getByText("演算法細節"));
    expect(screen.getByRole("radio", { name: "一個路口", checked: true })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.getByText("走過 1／1 個路口")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByText("走過 0／1 個路口")).toBeTruthy();

    fireEvent.change(screen.getByRole("slider", { name: "播放進度" }), { target: { value: "1000" } });
    expect(screen.getByText("走過 1／1 個路口")).toBeTruthy();
    expect((screen.getByRole("button", { name: "看結果" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByText("走過 1／1 個路口"));
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: "暫停" })).toBeTruthy();

    const box = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    await user.click(box);
    await user.keyboard(" ");
    expect(box).toHaveProperty("value", " ");
    expect(screen.getByRole("button", { name: "暫停" })).toBeTruthy();

    box.blur();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("button", { name: "繼續" })).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByText("走過 1／1 個路口")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "一小段" }));
    expect(screen.getByRole("radio", { name: "一小段", checked: true })).toBeTruthy();

    await user.keyboard("{ArrowLeft}");
    expect(screen.getByText("走過 0／1 個路口")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByText("走過 1／1 個路口")).toBeTruthy();
  });

  it("closes the suggestion list on Escape", async () => {
    fakeApi.suggest.mockResolvedValue(nearby);
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("combobox", { name: "搜尋地點或地址" }));
    await screen.findByRole("listbox", { name: "地點建議" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("listbox", { name: "地點建議" })).toBeNull();
  });

  it("shows the 集合點 as 縣市 區 and the road, and opens Google Maps at its coordinates", async () => {
    solveWithPlaces([NEAR_CAFE]);
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);

    expect(screen.queryByRole("link", { name: "臺北市 信義區 信義路" })).toBeNull();

    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await screen.findByRole("heading", { name: /^集合點：/, hidden: true });

    const link = screen.getByRole("link", { name: "臺北市 信義區 信義路" });
    expect(link.textContent).toBe("臺北市 信義區 信義路");
    expect(link.getAttribute("href")).toBe("https://www.google.com/maps/search/?api=1&query=25.04,121.55");
    expect(link.getAttribute("target")).toBe("_blank");
    const card = screen.getByRole("heading", { name: /^集合點：/ }).closest("section");
    expect(card?.textContent ?? "").not.toContain("近的咖啡");
    expect(screen.queryByRole("list", { name: "附近地點" })).toBeNull();
  });

  function solveWithShops(specs: { name: string; category: string; lon: number; lat: number; distances: number[] }[]) {
    fakeApi.solve.mockImplementation((req: SolveRequest) => {
      fakeApi.playback.mockResolvedValue(
        playbackFor(req.friends.map((friend) => ({ friendId: friend.friend_id, color: friend.color }))),
      );
      const ok = solveOk(req);
      ok.nearby_places = [];
      ok.shops = specs.map((spec, index) => ({
        place_id: `shop-${index}`,
        name: spec.name,
        category: spec.category,
        lon: spec.lon,
        lat: spec.lat,
        county: "臺北市",
        district: "信義區",
        total_distance_m: spec.distances.reduce((sum, distance) => sum + distance, 0),
        max_distance_m: Math.max(...spec.distances),
        friends: req.friends.map((friend, friendIndex) => ({
          friend_id: friend.friend_id,
          name: friend.name,
          distance_m: spec.distances[friendIndex] ?? 0,
          path: [
            [friend.lng, friend.lat],
            [spec.lon, spec.lat],
          ],
        })),
      }));
      const top = ok.shops[0];
      if (top) {
        ok.meeting = { ...ok.meeting, name: top.name, lon: top.lon, lat: top.lat };
        ok.total_distance_m = top.total_distance_m;
        ok.max_distance_m = top.max_distance_m;
        ok.friends = ok.friends.map((friend) => {
          const found = top.friends.find((item) => item.friend_id === friend.friend_id);
          return found ? { ...friend, distance_m: found.distance_m, path: found.path } : friend;
        });
      }
      return Promise.resolve(ok);
    });
  }

  it("finds a meeting point without any shop category", async () => {
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);

    expect(screen.getByRole("heading", { name: "想去的種類" })).toBeTruthy();
    expect(screen.getByText("可複選")).toBeTruthy();
    expect((screen.getByRole("button", { name: "找集合點" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await waitFor(() =>
      expect(fakeApi.solve).toHaveBeenCalledWith(
        expect.objectContaining({ categories: [], objective: "minimax" }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(await screen.findByRole("heading", { name: /^集合點：/ })).toBeTruthy();
    expect(fakeApi.roads).not.toHaveBeenCalled();
    expect(fakeApi.playback).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "折衷推薦的店" })).toBeNull();
    expect(screen.getAllByText("選類別可以找附近的店").length).toBeGreaterThanOrEqual(1);
    const categoryGroup = screen.getByRole("group", { name: "想去的種類" });
    await user.click(within(categoryGroup).getByRole("button", { name: "火鍋" }));
    await user.click(within(categoryGroup).getByRole("button", { name: "燒肉" }));
    expect(fakeApi.solve).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "找附近的店（2）" }));
    await waitFor(() =>
      expect(fakeApi.solve).toHaveBeenLastCalledWith(
        expect.objectContaining({ categories: ["hotpot", "yakiniku"], objective: "minimax" }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(fakeApi.solve).toHaveBeenCalledTimes(2);
    const refreshedGroup = screen.getByRole("group", { name: "想去的種類" });
    await user.click(within(refreshedGroup).getByRole("button", { name: "火鍋" }));
    await user.click(within(refreshedGroup).getByRole("button", { name: "燒肉" }));
    expect(fakeApi.solve).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "清除類別" }));
    await waitFor(() =>
      expect(fakeApi.solve).toHaveBeenLastCalledWith(
        expect.objectContaining({ categories: [], objective: "minimax" }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    const editCheckGroup = screen.getByRole("group", { name: "想去的種類" });
    await user.click(within(editCheckGroup).getByRole("button", { name: "咖啡廳" }));
    await user.click(screen.getByRole("button", { name: "編輯" }));
    expect(screen.getByRole("button", { name: "咖啡廳" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the result at once by default and loads the search animation only on demand", async () => {
    resetGraphicsTier(true);
    try {
      const user = userEvent.setup();
      render(<App />);
      await addTwoFriends(user);
      fakeApi.roads.mockClear();
      fakeApi.playback.mockClear();
      await user.click(screen.getByRole("button", { name: "找集合點" }));
      expect(await screen.findByRole("heading", { name: /^集合點：/ })).toBeTruthy();
      expect(fakeApi.roads).not.toHaveBeenCalled();
      expect(fakeApi.playback).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "看結果" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
      await waitFor(() => expect(fakeApi.playback).toHaveBeenCalled());
      await user.click(await screen.findByRole("button", { name: "看結果" }));
      expect(screen.getByRole("heading", { name: /^集合點：/ })).toBeTruthy();
    } finally {
      resetGraphicsTier(null);
    }
  });

  it("returns to meeting-point mode after all categories are deselected", async () => {
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);
    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "餐廳" }));
    expect(screen.getByRole("button", { name: "餐廳" }).getAttribute("aria-pressed")).toBe("false");
    fakeApi.solve.mockClear();
    await user.click(screen.getByRole("button", { name: "找集合點" }));
    await waitFor(() =>
      expect(fakeApi.solve).toHaveBeenCalledWith(expect.objectContaining({ categories: [] }), expect.anything()),
    );
  });

  it("lists the fairest shops and draws the tapped shop", async () => {
    solveWithShops([
      { name: "紅鍋", category: "火鍋", lon: 121.56, lat: 25.05, distances: [1000, 2000] },
      { name: "綠鍋", category: "火鍋", lon: 121.57, lat: 25.06, distances: [3000, 500] },
    ]);
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<App />);
    await finishMeeting(user);

    expect(fakeApi.solve).toHaveBeenCalledWith(
      expect.objectContaining({ categories: ["restaurant"] }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const list = screen.getByRole("list", { name: "折衷推薦的店" });
    const rows = within(list).getAllByRole("button");
    expect(rows[0]?.textContent).toContain("紅鍋");
    expect(rows[0]?.textContent).toContain("朋友A");
    expect(rows[0]?.textContent).toContain("2 分鐘");
    expect(rows[0]?.textContent).toContain("朋友B");
    expect(rows[0]?.textContent).toContain("3 分鐘");
    expect(rows[0]?.textContent).toContain("臺北市 信義區");
    expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("heading", { name: "集合點：紅鍋" })).toBeTruthy();

    await user.click(rows[1]!);
    expect(rows[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("heading", { name: "集合點：綠鍋" })).toBeTruthy();
    const expectedUrl = "https://www.google.com/maps/search/?api=1&query=25.06,121.57";
    expect(screen.getByRole("link", { name: /綠鍋/ }).getAttribute("href")).toBe(expectedUrl);

    await user.click(screen.getByRole("button", { name: "複製店家清單" }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("綠鍋（火鍋，臺北市 信義區）"));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(expectedUrl));
    expect(await screen.findByText("已複製，可以貼到 LINE")).toBeTruthy();
  });

  it("says when no shop in the chosen kinds is reachable", async () => {
    fakeApi.solve.mockResolvedValue({ status: "no_shop", message: "這幾類沒有大家都到得了的店" });
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);
    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "找集合點" }));

    expect((await screen.findByRole("alert")).textContent).toContain("這幾類沒有大家都到得了的店");
    expect(screen.queryByRole("list", { name: "折衷推薦的店" })).toBeNull();
  });

  it("keeps the shop list inside the phone controls", async () => {
    phone = true;
    solveWithShops([{ name: "紅鍋", category: "火鍋", lon: 121.56, lat: 25.05, distances: [1000, 2000] }]);
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    const list = screen.getByRole("list", { name: "折衷推薦的店", hidden: true });
    expect(screen.getByRole("region", { name: "控制面板" }).contains(list)).toBe(true);
    expect(screen.queryByRole("button", { name: "查看附近地點" })).toBeNull();
  });

  it("hides the shop list on the fixed-destination tab", async () => {
    solveWithShops([{ name: "紅鍋", category: "火鍋", lon: 121.56, lat: 25.05, distances: [1000, 2000] }]);
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);
    expect(screen.getByRole("list", { name: "折衷推薦的店" })).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    expect(screen.queryByRole("list", { name: "折衷推薦的店" })).toBeNull();
  });

  const offIsland = OFF_ISLAND_MESSAGE;

  it("refuses a click in the sea west of Taiwan and does not check it", async () => {
    const user = userEvent.setup();
    render(<App />);

    await clickMap(user, 120.2, 24.5);

    expect(screen.getByRole("alert").textContent).toBe(offIsland);
    expect(screen.queryByRole("button", { name: "在這裡加人" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
    expect(fakeApi.snapCheck).not.toHaveBeenCalled();
  });

  it("refuses a map click off Taiwan island and does not check it", async () => {
    const user = userEvent.setup();
    render(<App />);

    await clickMap(user, 119.566, 23.569);

    expect(screen.getByRole("alert").textContent).toBe(offIsland);
    expect(screen.queryByRole("button", { name: "在這裡加人" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
    expect(fakeApi.snapCheck).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    await clickMap(user, 118.317, 24.449);

    expect(screen.getByRole("alert").textContent).toBe(offIsland);
    expect(screen.getByText("搜尋或在地圖上點一下，先放目的地。")).toBeTruthy();
    expect(fakeApi.snapCheck).not.toHaveBeenCalled();
  });

  it("refuses a search result off Taiwan island and does not check it", async () => {
    fakeApi.geocode.mockResolvedValue([{ name: "廈門", address: "福建省", lat: 24.479, lng: 118.089 }]);
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "廈門");
    await user.click(screen.getByRole("button", { name: "搜尋" }));

    expect((await screen.findByRole("alert")).textContent).toBe(offIsland);
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
    expect(screen.queryByRole("button", { name: /廈門/ })).toBeNull();
    expect(fakeApi.snapCheck).not.toHaveBeenCalled();
  });

  it("places the on-island search result and leaves out the one off the island", async () => {
    fakeApi.geocode.mockResolvedValue([
      { name: "馬公", address: "澎湖縣", lat: 23.569, lng: 119.566 },
      { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
    ]);
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "車站");
    await user.click(screen.getByRole("button", { name: "搜尋" }));

    expect(await screen.findByRole("textbox", { name: "朋友名字" })).toHaveProperty("value", "台北車站");
    expect(screen.queryByText("馬公")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not offer a suggestion off Taiwan island", async () => {
    fakeApi.suggest.mockResolvedValue([
      { name: "南竿天后宮", category: "景點", lng: 119.95, lat: 26.16, county: "連江縣", district: "南竿鄉" },
    ]);
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByRole("combobox", { name: "搜尋地點或地址" }), "南竿");

    expect((await screen.findByRole("alert")).textContent).toBe(offIsland);
    expect(screen.queryByRole("option", { name: /南竿天后宮/ })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "朋友名字" })).toBeNull();
  });

  it("omits the redundant two-friend objective note and reveals the picker at three friends", async () => {
    const user = userEvent.setup();
    render(<App />);
    await addTwoFriends(user);

    expect(screen.queryByText(/兩個人時「省時」和「公平」結果一樣/)).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "集合點目標" })).toBeNull();

    await clickMap(user, 121.52, 25.05);
    expect(screen.getByRole("radiogroup", { name: "集合點目標" })).toBeTruthy();
  });

  it("on a phone, places 演算法細節 directly in .sheet-body instead of inside collapsed .chrome-result__full", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    const card = screen.getByRole("region", { name: "控制面板" });
    const details = within(card).getByText("演算法細節").closest("details") as HTMLDetailsElement;
    expect(details.closest(".chrome-result__full")).toBeNull();
    expect(details.closest(".sheet-body")).toBeTruthy();
    expect(within(card).queryByRole("radiogroup", { name: "動畫速度" })).toBeNull();
  });

  it("opens Google Maps for the solved fixed-destination place name without leaking stale edits", async () => {
    fakeApi.geocode.mockImplementation((q: string) => {
      const place = places[q];
      return Promise.resolve(place ? [place] : []);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));

    await searchPlace(user, "台北101");
    expect(await screen.findByText("台北101")).toBeTruthy();
    await searchPlace(user, "台北車站");
    await user.click(screen.getByRole("button", { name: "開始計算" }));
    await screen.findByRole("heading", { name: /^目的地：/ });

    const expectedHref = "https://www.google.com/maps/search/?api=1&query=25.04,121.55";
    const expectedNavHref = "https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving";
    expect(screen.getByRole("link", { name: "Google 地圖導航" }).getAttribute("href")).toBe(expectedNavHref);
    expect(mapState.props?.pointLabel?.href).toBe(expectedHref);

    // Changing the destination while stale keeps the solved place name on the stale result.
    await user.click(screen.getByRole("button", { name: "編輯" }));
    await user.click(screen.getByRole("radio", { name: "目的地" }));
    await searchPlace(user, "高雄駁二");
    expect(await screen.findByText("高雄駁二")).toBeTruthy();
    expect(mapState.props?.pointLabel?.href).toBe(expectedHref);
  });

  it("falls back to coordinates for an unnamed fixed destination placed by map click", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("tab", { name: "到指定地點" }));
    await clickMap(user, 121.56, 25.05);
    await clickMap(user, 121.52, 25.04);

    await user.click(screen.getByRole("button", { name: "開始計算" }));
    await screen.findByRole("heading", { name: /^目的地：/ });

    const coordHref = "https://www.google.com/maps/search/?api=1&query=25.04,121.55";
    const coordNavHref = "https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving";
    expect(screen.getByRole("link", { name: "Google 地圖導航" }).getAttribute("href")).toBe(coordNavHref);
    expect(mapState.props?.pointLabel?.href).toBe(coordHref);
  });

  it("re-fetches suggestions on re-focus, dismisses search results on outside pointerdown, and clears off-island warning when cleared", async () => {
    fakeApi.suggest.mockImplementation((q: string) => Promise.resolve(q === "咖啡" ? coffee : nearby));
    fakeApi.geocode.mockResolvedValue([
      { name: "台北車站", address: "臺北市中正區", lat: 25.0478, lng: 121.517 },
      { name: "台北101", address: "臺北市信義區", lat: 25.034, lng: 121.5645 },
    ]);
    const user = userEvent.setup();
    render(<App />);

    const box = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    await user.type(box, "咖啡");
    expect(await screen.findByRole("option", { name: /示範咖啡/ })).toBeTruthy();

    fireEvent.blur(box);
    expect(screen.queryByRole("listbox", { name: "地點建議" })).toBeNull();

    fakeApi.suggest.mockClear();
    fireEvent.focus(box);
    await waitFor(() => expect(fakeApi.suggest).toHaveBeenCalledWith("咖啡", [120.96, 23.7], null));
    expect(await screen.findByRole("option", { name: /示範咖啡/ })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "搜尋" }));
    expect(await screen.findByRole("list", { name: "搜尋結果" })).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("list", { name: "搜尋結果" })).toBeNull();
    expect(isDismissTap()).toBe(true);

    fakeApi.geocode.mockResolvedValueOnce([{ name: "廈門", address: "福建省", lat: 24.479, lng: 118.089 }]);
    await searchPlace(user, "廈門");
    expect((await screen.findByRole("alert")).textContent).toBe(offIsland);

    await user.clear(box);
    await user.type(box, "   ");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries on-demand animation loading after an error while keeping the result visible", async () => {
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    fakeApi.playback.mockRejectedValueOnce(new Error("network down"));
    await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^集合點：/ })).toBeTruthy();
    expect(document.querySelector(".chrome-inspector__footer")).toBeNull();

    await user.click(screen.getByRole("button", { name: "播放搜尋動畫" }));
    expect(await screen.findByRole("button", { name: "暫停" })).toBeTruthy();
    expect(document.querySelector(".chrome-inspector__footer")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders hero KPIs and share feedback in result view, and hides 查看結果 when categories become stale", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<App />);
    await finishMeeting(user);

    expect(
      screen.getByText(
        (_, el) => el?.tagName === "P" && /最遠開車.*總距離 1\.00 公里/.test(el.textContent ?? ""),
      ),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "分享" }));
    expect(await screen.findByText("已複製連結，可貼到 LINE")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "編輯" }));
    expect(screen.getByRole("button", { name: "查看結果" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "咖啡廳" }));
    expect(fakeApi.solve).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "查看結果" })).toBeNull();
  });

  it("displays 總車程 in hero KPI and re-solves directly when toggling 公平 / 省時 in result view", async () => {
    fakeApi.solve.mockImplementation((req: SolveRequest) => {
      const ok = solveOk(req);
      ok.run_id = `run-${req.objective}`;
      ok.total_duration_s = 1320;
      ok.max_duration_s = 600;
      ok.friends = ok.friends.map((f, idx) => ({ ...f, duration_s: idx === 0 ? 300 : idx === 1 ? 420 : 600 }));
      return Promise.resolve(ok);
    });
    const user = userEvent.setup();
    render(<App />);
    await clickMap(user, 121.52, 25.05);
    await clickMap(user, 121.53, 25.06);
    await clickMap(user, 121.54, 25.07);
    await chooseRestaurant(user);
    await user.click(screen.getByRole("button", { name: "找集合點" }));

    expect(await screen.findByRole("heading", { name: /^集合點：/ })).toBeTruthy();
    expect(document.querySelector(".result-hero__summary")?.textContent).toContain("總車程 22 分鐘");
    expect(document.querySelector(".objective-callout")).toBeNull();

    fakeApi.solve.mockClear();
    await user.click(screen.getByRole("radio", { name: "省時" }));

    await waitFor(() => expect(fakeApi.solve).toHaveBeenCalledTimes(1));
    expect((fakeApi.solve.mock.calls[0]![0] as SolveRequest).objective).toBe("min_sum");
    expect(screen.getByRole("heading", { name: /^集合點：/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "省時" }).getAttribute("aria-checked")).toBe("true");
  });

  it("on a phone, shows collapsed result peek and keeps PrimaryAction accessible when collapsed in edit view", async () => {
    phone = true;
    const user = userEvent.setup();
    render(<App />);
    await finishMeeting(user);

    const card = screen.getByRole("region", { name: "控制面板" });
    expect(card.getAttribute("data-size")).toBe("half");

    // Chevron on half opens expanded; tapping grabber cycles back toward collapsed.
    await user.click(within(card).getByRole("button", { name: "展開控制面板" }));
    expect(card.getAttribute("data-size")).toBe("expanded");

    await user.click(within(card).getByRole("button", { name: "收合控制面板" }));
    expect(card.getAttribute("data-size")).toBe("half");

    await user.click(within(card).getByRole("button", { name: "編輯" }));
    expect(within(card).getByRole("button", { name: "找集合點" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "查看結果" })).toBeTruthy();

    await user.click(within(card).getByRole("button", { name: "查看結果" }));
    expect(card.getAttribute("data-size")).toBe("half");
    expect(within(card).getByRole("heading", { name: /^集合點：/ })).toBeTruthy();
  });

  it("closes the room popover when switching mode via keyboard and does not re-open on return", async () => {
    const user = userEvent.setup();
    render(<App />);

    const inspector = screen.getByRole("complementary", { name: "控制面板" });
    await user.click(within(inspector).getByRole("button", { name: "房間" }));
    expect(screen.getByRole("dialog", { name: "房間" })).toBeTruthy();

    const meetingTab = screen.getByRole("tab", { name: "找集合點" });
    meetingTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "到指定地點" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();

    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "找集合點" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
    expect(within(inspector).getByRole("button", { name: "房間" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("closes the room popover when clicking 離開房間 while in a room", async () => {
    FakeRoomSocket.instances = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function WebSocket() {
        return new FakeRoomSocket();
      }),
    );
    try {
      const user = userEvent.setup();
      render(<App />);

      const inspector = screen.getByRole("complementary", { name: "控制面板" });
      await user.click(within(inspector).getByRole("button", { name: "房間" }));
      const joinDialog = screen.getByRole("dialog", { name: "房間" });
      await user.type(within(joinDialog).getByLabelText("房間代碼"), "1234");
      await user.click(within(joinDialog).getByRole("button", { name: "加入房間" }));
      await waitFor(() => expect(FakeRoomSocket.instances).toHaveLength(1));

      act(() => {
        FakeRoomSocket.instances[0]!.serverMessage({
          op: "room",
          code: "1234",
          self_id: "f1",
          friends: [{ id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.5654, lat: 25.033 }],
        });
      });

      expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
      const roomTrigger = within(inspector).getByRole("button", { name: /房間 1234/ });
      await user.click(roomTrigger);
      const roomDialog = screen.getByRole("dialog", { name: "房間" });

      await user.click(within(roomDialog).getByRole("button", { name: "離開房間" }));
      act(() => {
        FakeRoomSocket.instances[0]!.serverMessage({ op: "left" });
      });

      expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
      expect(within(inspector).getByRole("button", { name: "房間" }).getAttribute("aria-expanded")).toBe("false");
    } finally {
      vi.unstubAllGlobals();
      cleanup();
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      localStorage.clear();
    }
  });

  it("keeps the room popover closed when an expired room link shows RoomExpiredCallout", async () => {
    window.history.replaceState(null, "", "/r/9999");
    FakeRoomSocket.instances = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function WebSocket() {
        return new FakeRoomSocket();
      }),
    );
    try {
      render(<App />);
      await waitFor(() => expect(FakeRoomSocket.instances).toHaveLength(1));
      act(() => {
        FakeRoomSocket.instances[0]!.serverMessage({ op: "error", message: MSG_NO_ROOM });
      });

      expect(await screen.findByText(ROOM_EXPIRED_HEADLINE)).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "房間" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      localStorage.clear();
    }
  });

  it("refuses confirming a pending pin in a gps-only room", async () => {
    FakeRoomSocket.instances = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function WebSocket() {
        return new FakeRoomSocket();
      }),
    );
    try {
      const user = userEvent.setup();
      render(<App />);

      const inspector = screen.getByRole("complementary", { name: "控制面板" });
      await user.click(within(inspector).getByRole("button", { name: "房間" }));
      const joinDialog = screen.getByRole("dialog", { name: "房間" });
      await user.type(within(joinDialog).getByLabelText("房間代碼"), "2468");
      await user.click(within(joinDialog).getByRole("button", { name: "加入房間" }));
      await waitFor(() => expect(FakeRoomSocket.instances).toHaveLength(1));

      const friends = [
        { id: "f1", slot: 0, name: "小明", color: "#00E5FF", lng: 121.51, lat: 25.03 },
        { id: "f2", slot: 1, name: "阿華", color: "#FF2BD6", lng: 121.56, lat: 25.05 },
      ];
      act(() => {
        FakeRoomSocket.instances[0]!.serverMessage({
          op: "room",
          code: "2468",
          self_id: "f1",
          location_mode: "gps",
          friends,
        });
      });

      fakeApi.snapCheck.mockClear();
      act(() => {
        mapState.props?.onConfirmPending?.();
      });

      expect(await screen.findByText("此房間僅限 GPS 定位，請按「用我的位置」")).toBeTruthy();
      expect(mapState.props?.pending).toBeNull();
      expect(fakeApi.snapCheck).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      cleanup();
      window.history.replaceState(null, "", "/");
      sessionStorage.clear();
      localStorage.clear();
    }
  });
});
