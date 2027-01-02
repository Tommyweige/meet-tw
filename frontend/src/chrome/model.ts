import type { RefObject } from "react";
import { NETWORK_MESSAGE } from "../api/errors";
import type { DemoPreset } from "../components/demoPresets";
import type { Destination } from "../components/destination";
import type { Friend } from "../components/friends";
import type { StepMode } from "../components/PlaybackControls";
import type { PointState, SearchTarget } from "../components/search";
import type { Mode } from "../components/session";
import type { SheetAction, SheetSize } from "../components/sheet";
import type { ShopCategoryId } from "../components/shopCategories";
import type { SolvePhase } from "../components/solveProgress";
import type { MapRun } from "../map/MapView";
import type { RoomPanelModel } from "../rooms/useRoom";
import type { GraphStatus, MetroRoute, Objective, SolveOk, TravelMode, ViewBox } from "../types/api";

export type PanelView = "edit" | "result";

/** Navigation, panel layout, and chrome-level UI state. */
export interface ChromeViewModel {
  mode: Mode;
  onMode: (mode: Mode) => void;
  panel: PanelView;
  onEditConditions: () => void;
  onShowResult: () => void;
  sheetSize: SheetSize;
  onSheet: (action: SheetAction) => void;
  graphText: string | null;
  hasUnreadUpdate?: boolean;
  onOpenChangelog?: () => void;
  onDismissUpdate?: () => void;
  onOpenOnboarding?: () => void;
  onLoadDemo?: (preset: DemoPreset) => void;
}

/** Place search, off-island / snap notes, and geolocation. */
export interface ChromeSearchModel {
  note: string | null;
  /** A click or search result was outside Taiwan island. */
  offIsland: boolean;
  onOffIsland: (refused: boolean) => void;
  onPick: (lng: number, lat: number, name: string, target: SearchTarget) => void;
  getViewbox: () => ViewBox | null;
  points: PointState;
  onUseMyLocation: () => void;
}

/** Friends, fixed destination, placement warnings, and undo toast. */
export interface ChromeFriendsModel {
  list: Friend[];
  onRename: (id: string, name: string) => void;
  onRemove: (id: string) => void;
  onChangeMode?: (id: string, mode: TravelMode) => void;
  warnings: Record<string, string>;
  notice: string | null;
  undo: { name: string; onUndo: () => void } | null;
  /** One sentence for every point that cannot be used; null when all are fine. */
  summaryLine: string | null;
  /** A solve request exists but a placement warning blocks it. */
  placementBlocked: boolean;
  destination: Destination;
  onResetDestination: () => void;
  showOneMoreHint: boolean;
  meetingFriendCount: number;
  onCopyMeetingFriends: () => void;
  highlightedId?: string | null;
  onHighlight?: (id: string | null) => void;
  onOpenMenu?: (id: string, pos: { x: number; y: number }) => void;
}

/** Solve criteria, execution status, progress, cancellation, and retry. */
export interface ChromeSolveModel {
  isFixed: boolean;
  solving: boolean;
  canSolve: boolean;
  onSolve: () => void;
  canFixed: boolean;
  onFixedSolve: () => void;
  canRecalculate: boolean;
  onRecalculate: () => void;
  objective: Objective;
  onObjective: (objective: Objective) => void;
  categories: readonly ShopCategoryId[];
  categoryDraft: readonly ShopCategoryId[] | null;
  onDraftCategories: (categories: readonly ShopCategoryId[] | null) => void;
  onToggleCategory: (id: ShopCategoryId) => void;
  onApplyCategories: (categories: readonly ShopCategoryId[]) => void;
  error: string | null;
  /** True when `error` came from a `no_shop` solve response. */
  isNoShop?: boolean;
  /** Shown while a search is still computing. */
  waitMessage: string | null;
  phase: SolvePhase;
  waitSeconds: number;
  prepareProgress: number | null;
  onCancel: (() => void) | null;
  onRetry: (() => void) | null;
  showRetry: boolean;
}

/** Active run, result presentation, recommended shops, playback, and animation loading. */
export interface ChromeResultModel {
  run: MapRun | null;
  shown: SolveOk | null;
  stale: boolean;
  finished: boolean;
  compareText: string | null;
  summary: string;
  ref: RefObject<HTMLDivElement>;
  selectedShopId: string | null;
  onSelectShop: (placeId: string) => void;
  stepMode: StepMode;
  onStepMode: (mode: StepMode) => void;
  onSkipToEnd: () => void;
  drawingRoutes: boolean;
  /** False when the result is shown without its search animation. */
  animated: boolean;
  /** Load progress (0..100) of the search animation after 播放搜尋動畫, or null. */
  animationLoading: number | null;
  animationError: string | null;
  onLoadAnimation: () => void;
  /** The animation was stopped because frames came too slowly. */
  slowNote: boolean;
  /** Loaded metro routes for nearest-MRT badges in the shop list. */
  metroRoutes?: readonly MetroRoute[];
}

/** Shared map room state and dialog visibility. */
export interface ChromeRoomModel {
  panel: RoomPanelModel;
  /** Everyone in the shared room, whichever tab is open. */
  members: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPanel: () => void;
}

/** State and actions the chrome renders, grouped into narrow domain slices. Behaviour stays in App. */
export interface ChromeModel {
  view: ChromeViewModel;
  search: ChromeSearchModel;
  friends: ChromeFriendsModel;
  solve: ChromeSolveModel;
  result: ChromeResultModel;
  room: ChromeRoomModel;
}

/** Footnote line for the backend and the loaded road network. Wording matches the current panel. */
export function graphStatusText(graph: GraphStatus | "unreachable" | null): string | null {
  if (graph === null) return null;
  if (graph === "unreachable") return NETWORK_MESSAGE;
  if (!graph.loaded) return "道路資料尚未載入";
  return `${graph.node_count.toLocaleString()} 個路口 · 未含即時路況`;
}
