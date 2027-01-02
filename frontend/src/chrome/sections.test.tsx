// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomPanelModel } from "../rooms/useRoom";
import type { FriendResult, SolveOk } from "../types/api";
import type { ChromeModel } from "./model";
import { EditView, Footnote, PhoneTopNotices, deriveEditLead } from "./sections";

afterEach(cleanup);

function makeRoomPanel(overrides: Partial<RoomPanelModel> = {}): RoomPanelModel {
  return {
    code: null,
    selfId: null,
    hostId: null,
    isHost: false,
    locationMode: "free",
    phase: "idle",
    error: null,
    linkError: null,
    pathCode: null,
    shareUrl: null,
    preferOpen: false,
    needsHomeLink: false,
    openNonce: 0,
    roomExpired: false,
    reconnecting: false,
    reconnectMessage: null,
    onStartNewRoom: vi.fn(),
    onCreate: vi.fn(),
    onSetLocationMode: vi.fn(),
    onJoin: vi.fn(),
    onLeave: vi.fn(),
    onCopy: vi.fn().mockResolvedValue(true),
    onGoHome: vi.fn(),
    ...overrides,
  };
}

function makeFriendResult(overrides: Partial<FriendResult> = {}): FriendResult {
  return {
    friend_id: "f1",
    name: "阿明",
    color: "#00E5FF",
    snapped_lon: 121.5,
    snapped_lat: 25.0,
    snap_distance_m: 10,
    distance_m: 3000,
    path: [],
    visited_nodes: 0,
    explored_edges: 0,
    execution_time_ms: 0,
    ...overrides,
  };
}

function makeSolveOk(friends: FriendResult[]): SolveOk {
  return {
    status: "ok",
    run_id: "run-1",
    objective: "min_sum",
    region_bbox: [121, 24, 122, 26],
    meeting: { node_id: 1, lon: 121.5, lat: 25.0, county: "臺北市", district: "信義區" },
    total_distance_m: 6000,
    max_distance_m: 3000,
    tie_note: "",
    friends,
    nearby_places: [],
    notes: [],
  };
}

function makeModel(overrides: {
  view?: Partial<ChromeModel["view"]>;
  search?: Partial<ChromeModel["search"]>;
  friends?: Partial<ChromeModel["friends"]>;
  solve?: Partial<ChromeModel["solve"]>;
  result?: Partial<ChromeModel["result"]>;
  room?: Partial<ChromeModel["room"]>;
  roomPanel?: Partial<RoomPanelModel>;
} = {}): ChromeModel {
  return {
    view: {
      mode: "meeting",
      onMode: vi.fn(),
      panel: "edit",
      onEditConditions: vi.fn(),
      onShowResult: vi.fn(),
      sheetSize: "half",
      onSheet: vi.fn(),
      graphText: "10,000 個路口 · 未含即時路況",
      ...overrides.view,
    },
    search: {
      note: null,
      offIsland: false,
      onOffIsland: vi.fn(),
      onPick: vi.fn(),
      getViewbox: () => null,
      points: { hasDestination: false, friendCount: 0 },
      onUseMyLocation: vi.fn(),
      ...overrides.search,
    },
    friends: {
      list: [],
      onRename: vi.fn(),
      onRemove: vi.fn(),
      warnings: {},
      notice: null,
      undo: null,
      summaryLine: null,
      placementBlocked: false,
      destination: null,
      onResetDestination: vi.fn(),
      showOneMoreHint: false,
      meetingFriendCount: 0,
      onCopyMeetingFriends: vi.fn(),
      ...overrides.friends,
    },
    solve: {
      isFixed: false,
      solving: false,
      canSolve: false,
      onSolve: vi.fn(),
      canFixed: false,
      onFixedSolve: vi.fn(),
      canRecalculate: false,
      onRecalculate: vi.fn(),
      objective: "min_sum",
      onObjective: vi.fn(),
      categories: [],
      categoryDraft: null,
      onDraftCategories: vi.fn(),
      onToggleCategory: vi.fn(),
      onApplyCategories: vi.fn(),
      error: null,
      waitMessage: null,
      phase: "idle",
      waitSeconds: 0,
      prepareProgress: null,
      onCancel: null,
      onRetry: null,
      showRetry: false,
      ...overrides.solve,
    },
    result: {
      run: null,
      shown: null,
      stale: false,
      finished: false,
      compareText: null,
      summary: "",
      ref: createRef<HTMLDivElement>(),
      selectedShopId: null,
      onSelectShop: vi.fn(),
      stepMode: "node",
      onStepMode: vi.fn(),
      onSkipToEnd: vi.fn(),
      drawingRoutes: false,
      animated: false,
      animationLoading: null,
      animationError: null,
      onLoadAnimation: vi.fn(),
      slowNote: false,
      ...overrides.result,
    },
    room: {
      panel: makeRoomPanel(overrides.roomPanel),
      members: 0,
      open: false,
      onOpenChange: vi.fn(),
      onOpenPanel: vi.fn(),
      ...overrides.room,
    },
  };
}

describe("Footnote", () => {
  it("shows scooter disclaimer even when real durations are present", () => {
    const shown = makeSolveOk([
      makeFriendResult({ friend_id: "f1", name: "阿明", mode: "car", duration_s: 420 }),
      makeFriendResult({ friend_id: "f2", name: "小華", mode: "scooter", duration_s: 540 }),
    ]);
    render(<Footnote model={makeModel({ result: { shown } })} />);
    expect(screen.getByText("時間依道路等級均速粗估（含汽車／機車），未含即時路況")).toBeTruthy();
  });

  it("shows generic disclaimer when all friends are car", () => {
    const shown = makeSolveOk([
      makeFriendResult({ friend_id: "f1", name: "阿明", mode: "car", duration_s: 420 }),
    ]);
    render(<Footnote model={makeModel({ result: { shown } })} />);
    expect(screen.getByText("時間依道路等級均速粗估，未含即時路況")).toBeTruthy();
  });

  it("passes through non-summary graphText verbatim", () => {
    render(<Footnote model={makeModel({ view: { graphText: "道路資料尚未載入" } })} />);
    expect(screen.getByText("道路資料尚未載入")).toBeTruthy();
  });
});

describe("EditView isNoShop action", () => {
  it("shows clear-categories action when isNoShop is true regardless of error copy", async () => {
    const onApplyCategories = vi.fn();
    const user = userEvent.setup();
    render(
      <EditView
        model={makeModel({
          solve: {
            categories: ["restaurant"],
            error: "店家還沒對到道路，請重新執行預處理",
            isNoShop: true,
            onApplyCategories,
          },
        })}
      />,
    );
    const btn = screen.getByRole("button", { name: "清除類別，只找中間路口" });
    await user.click(btn);
    expect(onApplyCategories).toHaveBeenCalledWith([]);
  });

  it("hides clear-categories action when isNoShop is false even if error text mentions 這幾類沒有", () => {
    render(
      <EditView
        model={makeModel({
          solve: {
            categories: ["restaurant"],
            error: "這幾類沒有大家都開得到的店",
            isNoShop: false,
          },
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: "清除類別，只找中間路口" })).toBeNull();
  });
});

describe("deriveEditLead and shared edit leads", () => {
  it("shows location and room actions for solo empty meeting on phone and desktop", () => {
    const model = makeModel();
    expect(deriveEditLead(model)).toMatchObject({
      canUseLocation: true,
      showRoomAction: true,
      ready: null,
    });
    expect(deriveEditLead(model).step).toBeTruthy();

    const { unmount } = render(<PhoneTopNotices model={model} />);
    expect(screen.getByRole("button", { name: "用我的位置" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "加入或開房間" })).toBeTruthy();
    unmount();

    render(<EditView model={model} />);
    expect(screen.getByRole("button", { name: "用我的位置" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "加入或開房間" })).toBeTruthy();
  });

  it("treats selfId without room code as not in room via isInRoom", () => {
    const model = makeModel({
      roomPanel: { selfId: "me", code: null },
    });
    expect(deriveEditLead(model).showRoomAction).toBe(true);

    const inRoomModel = makeModel({
      roomPanel: { selfId: "me", code: "1234" },
    });
    expect(deriveEditLead(inRoomModel).showRoomAction).toBe(false);
    render(<PhoneTopNotices model={inRoomModel} />);
    expect(screen.queryByRole("button", { name: "加入或開房間" })).toBeNull();
  });

  it("suppresses step when viewing result panel and surfaces ready line in edit mode", () => {
    const resultModel = makeModel({ view: { panel: "result" } });
    expect(deriveEditLead(resultModel).step).toBeNull();

    const readyModel = makeModel({
      friends: {
        list: [
          { id: "a", slot: 0, name: "甲", color: "#00E5FF", lng: 121.5, lat: 25.0, placed: true, mode: "car" },
          { id: "b", slot: 1, name: "乙", color: "#FF6B6B", lng: 121.6, lat: 25.1, placed: true, mode: "car" },
        ],
      },
      solve: { canSolve: true },
    });
    expect(deriveEditLead(readyModel)).toMatchObject({
      step: null,
      ready: "2 位朋友 · 可以計算了",
    });
  });
});
