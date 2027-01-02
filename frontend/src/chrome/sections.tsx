import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Copy, LocateFixed, Search, TriangleAlert, Users, X } from "lucide-react";
import { classifyFunnelMode, trackFunnelEvent } from "../api/metrics";
import FriendStats from "../components/FriendStats";
import FriendList, { RowWarning } from "../components/FriendList";
import { APP_VERSION, CHANGELOG } from "../changelog";
import { MAX_FRIENDS, friendPlaced } from "../components/friends";
import PlaybackControls from "../components/PlaybackControls";
import Pseudocode from "../components/Pseudocode";
import SearchLegend from "../components/SearchLegend";
import { sameSearchNote } from "../components/teaching";
import PlaceSearch from "../components/PlaceSearch";
import {
  ROOM_EXPIRED_DETAIL,
  ROOM_EXPIRED_HEADLINE,
  ROOM_LINK_BAD_DETAIL,
  ROOM_PATH_INVALID,
  roomInviteCopyText,
} from "../rooms/roomLink";
import ResultPanel, { MeetingDetails, ResultNotes } from "../components/ResultPanel";
import { hasScooterFriend } from "../components/resultView";
import ShopList from "../components/ShopList";
import SolveControls, { OBJECTIVE_LABEL, ShopCategories } from "../components/SolveControls";
import { SHOP_CATEGORIES, type ShopCategoryId } from "../components/shopCategories";
import { solveProgressPercent } from "../components/solveProgress";
import { DESTINATION_COLOR, DESTINATION_ID, destinationName } from "../components/destination";
import { OFF_ISLAND_MESSAGE } from "../map/island";
import { scrollBehavior } from "../map/motion";
import type { ChromeModel, ChromeViewModel } from "./model";
import { activeResultSummary, hasReadyResult, isInRoom } from "./sharedShell";

export function ModeSegments({ model }: { model: ChromeModel }) {
  const { view } = model;
  const tabs: { value: ChromeViewModel["mode"]; label: string }[] = [
    { value: "meeting", label: "找集合點" },
    { value: "fixed", label: "到指定地點" },
  ];
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    const target = tabs[next];
    if (!target) return;
    view.onMode(target.value);
    tabRefs.current[next]?.focus();
  };
  return (
    <div className="chrome-segments" role="tablist" aria-label="模式">
      {tabs.map((tab, i) => {
        const selected = view.mode === tab.value;
        return (
          <button
            key={tab.value}
            ref={(el) => {
              tabRefs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`mode-tab-${tab.value}`}
            aria-selected={selected}
            aria-controls="mode-panel"
            tabIndex={selected ? 0 : -1}
            className={selected ? "is-selected" : undefined}
            onClick={() => view.onMode(tab.value)}
            onKeyDown={(event) => onKeyDown(event, i)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

/** A room that is gone, or a link that cannot be a room: one callout, at the top, either way. */
export function RoomExpiredCallout({ model }: { model: ChromeModel }) {
  const { panel } = model.room;
  const badLink = panel.linkError !== null;
  if (!panel.roomExpired && !badLink) return null;
  return (
    <div className="room-expired-callout" role="alert">
      <p className="room-expired-callout__title">
        {badLink ? ROOM_PATH_INVALID.replace("。", "") : ROOM_EXPIRED_HEADLINE}
      </p>
      <p className="room-expired-callout__body">{badLink ? ROOM_LINK_BAD_DETAIL : ROOM_EXPIRED_DETAIL}</p>
      <button type="button" className="primary" onClick={panel.onStartNewRoom}>
        開新房間
      </button>
      <button type="button" className="link" onClick={panel.onGoHome}>
        自己先用
      </button>
    </div>
  );
}

export function RoomReconnecting({ model }: { model: ChromeModel }) {
  const msg = model.room.panel.reconnectMessage;
  if (!msg) return null;
  return (
    <p className="room-reconnecting" role="status">
      {msg}
    </p>
  );
}

/** What the search and placement report back: off the island, moved to a road, reconnecting. */
export function StatusRail({ model, className = "status-rail" }: { model: ChromeModel; className?: string }) {
  const { search, room } = model;
  const status = room.panel.reconnectMessage || search.offIsland || search.note;
  return (
    <div className={status ? className : `${className} is-empty`}>
      <RoomReconnecting model={model} />
      {search.offIsland && (
        <p className="warn" role="alert">
          {OFF_ISLAND_MESSAGE}
        </p>
      )}
      {search.note && (
        <p className="hint" role="status">
          {search.note}
        </p>
      )}
    </div>
  );
}

/**
 * The search field. The desktop toolbar keeps its status line under the field; the phone
 * capsule stays one row tall and shows the status as a floating toast below it instead.
 */
export function SearchBlock({ model, status = true }: { model: ChromeModel; status?: boolean }) {
  const { view, search, room } = model;
  const gpsOnly = isInRoom(room) && room.panel.locationMode === "gps";
  return (
    <div className="chrome-search">
      <Search className="chrome-search__glyph" size={20} strokeWidth={2} aria-hidden />
      <PlaceSearch
        mode={view.mode}
        points={search.points}
        onPick={search.onPick}
        onOffIsland={search.onOffIsland}
        getViewbox={search.getViewbox}
        gpsOnly={gpsOnly}
      />
      {status && <StatusRail model={model} />}
    </div>
  );
}

/** This browser's own pin in a shared room, if any. */
function selfFriend(model: ChromeModel) {
  const selfId = model.room.panel.selfId;
  return selfId === null ? undefined : model.friends.list.find((friend) => friend.id === selfId);
}

/** What to do next when there is nothing to compute yet. Null once the main button can run. */
function nextStep(model: ChromeModel): string | null {
  const { friends, solve, room } = model;
  const inRoom = isInRoom(room);
  const gpsOnly = inRoom && room.panel.locationMode === "gps";
  if (!solve.isFixed && selfFriend(model)?.placed === false) {
    return gpsOnly
      ? "此房間為「僅限 GPS」模式，請按「用我的位置」放置你的點。"
      : "拖曳有藍框的標記到你的位置，或搜尋地點設定你在哪裡。";
  }
  if (solve.isFixed) {
    if (friends.destination === null) return "搜尋或在地圖上點一下，先放目的地。";
    if (friends.list.length === 0) return `再加入出發的人，1 到 ${MAX_FRIENDS} 位都可以。`;
    return null;
  }
  if (friends.list.length === 0) {
    return inRoom
      ? gpsOnly
        ? "等朋友加入，或按「用我的位置」放自己的點。"
        : "等朋友加入，或在地圖上點一下放自己的位置。"
      : "點地圖或搜尋，加入第一位朋友。";
  }
  if (friends.list.length === 1) return inRoom ? "等另一位朋友加入後就能找集合點。" : "再加一位朋友就能找集合點。";
  return null;
}

/** Collapsed-sheet status once the main button can run. */
function readyLine(model: ChromeModel): string | null {
  const { friends, solve } = model;
  if (solve.isFixed) return solve.canFixed ? `${friends.list.length} 人出發 · 可以計算了` : null;
  return solve.canSolve ? `${friends.list.filter(friendPlaced).length} 位朋友 · 可以計算了` : null;
}

/** Why the main button is off: every point that cannot be used, in one sentence. */
function PlacementWarning({ model, text }: { model: ChromeModel; text: string }) {
  const destination = model.solve.isFixed && model.friends.warnings[DESTINATION_ID] !== undefined;
  return (
    <div className="placement-warning" role="alert">
      <TriangleAlert size={18} aria-hidden className="placement-warning__icon" />
      <p>{text}</p>
      {destination && (
        <button type="button" className="link" onClick={model.friends.onResetDestination}>
          重新放目的地
        </button>
      )}
    </div>
  );
}

/** Default seat names the room hands out: 朋友A … 朋友T. */
const DEFAULT_SEAT_NAME = /^朋友[A-T]$/u;
const RENAME_DISMISSED_KEY = "trn.rename-dismissed";

function renameDismissed(code: string | null): boolean {
  try {
    return code !== null && sessionStorage.getItem(RENAME_DISMISSED_KEY) === code;
  } catch {
    return false;
  }
}

/**
 * Joined without a name: offer one, inline. It never blocks the map or the main button,
 * and 先不用 hides it for this room in this tab.
 */
export function RenamePrompt({ model }: { model: ChromeModel }) {
  const self = selfFriend(model);
  const code = model.room.panel.code;
  const [text, setText] = useState("");
  const [dismissed, setDismissed] = useState(() => renameDismissed(code));
  useEffect(() => setDismissed(renameDismissed(code)), [code]);
  if (!self || dismissed || !DEFAULT_SEAT_NAME.test(self.name.trim())) return null;
  const dismiss = () => {
    setDismissed(true);
    try {
      if (code !== null) sessionStorage.setItem(RENAME_DISMISSED_KEY, code);
    } catch {
      // Private mode: hidden for this mount only.
    }
  };
  return (
    <form
      className="rename-prompt"
      aria-label="改名字"
      onSubmit={(event) => {
        event.preventDefault();
        const name = text.trim();
        if (name !== "") model.friends.onRename(self.id, name);
      }}
    >
      <p className="sheet-lead__text">大家看到的你叫「{self.name}」。要換成你的名字嗎？</p>
      <div className="rename-prompt__row">
        <input
          aria-label="你的名字"
          placeholder="你的名字"
          maxLength={20}
          enterKeyHint="done"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="submit" className="bordered" disabled={text.trim() === ""}>
          改名
        </button>
        <button type="button" className="link" onClick={dismiss}>
          先不用
        </button>
      </div>
    </form>
  );
}

/** Solve progress: message, bar, cancel and retry. */
export function SolveWait({ model }: { model: ChromeModel }) {
  const { solve } = model;
  if (!solve.waitMessage) return null;
  return (
    <div className="solve-wait" role="status">
      <p className="hint">{solve.waitMessage}</p>
      {solve.phase !== "idle" && (
        <progress
          max={100}
          value={solveProgressPercent(solve.phase, solve.waitSeconds, solve.prepareProgress) ?? 0}
          aria-label="搜尋進度"
        />
      )}
      {solve.solving && solve.onCancel && (
        <button type="button" className="outline solve-cancel" onClick={solve.onCancel}>
          取消
        </button>
      )}
      {solve.showRetry && solve.onRetry && (
        <button type="button" className="primary" onClick={solve.onRetry}>
          重試
        </button>
      )}
    </div>
  );
}

/** Room code, everyone in it (whichever tab is open), and the link to send. */
function RoomBadge({ model }: { model: ChromeModel }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const { room } = model;
  const url = room.panel.shareUrl;
  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <div className="room-badge-row">
      <p className="room-badge">
        <Users size={16} aria-hidden />
        房間 {room.panel.code} · {room.members} 人
      </p>
      {url !== null && (
        <button
          type="button"
          className="link room-badge__copy"
          onClick={() => {
            const text =
              room.panel.code !== null ? roomInviteCopyText(window.location.origin, room.panel.code) : url;
            void room.panel.onCopy(text).then((ok) => {
              setStatus(ok ? "copied" : "failed");
            });
          }}
        >
          <Copy size={16} aria-hidden />
          {status === "copied" ? "已複製" : "複製連結"}
        </button>
      )}
      {status === "failed" && url !== null && (
        <span className="warn small" role="status">
          複製失敗，請至房間面板複製
        </span>
      )}
    </div>
  );
}

/** Room friends who have not set a spot yet: the solve leaves them out, so say so. */
function unplacedNote(model: ChromeModel): string | null {
  const { solve, room, friends } = model;
  if (solve.isFixed || !isInRoom(room)) return null;
  const waiting = friends.list.filter((friend) => !friendPlaced(friend) && friend.id !== room.panel.selfId);
  if (waiting.length === 0) return null;
  const names = waiting.map((friend) => friend.name || "朋友").join("、");
  return `${names} 還沒放位置，這次計算不會算進去。`;
}

function useScrollTopOnAlert(model: ChromeModel, root: React.RefObject<HTMLDivElement>) {
  const { view, friends, solve, result, room } = model;
  const prevFriends = useRef(friends.list.length);
  const prevStale = useRef(result.stale);
  const alertKey = [
    solve.error,
    friends.notice,
    result.animationError,
    room.panel.roomExpired ? "expired" : null,
    room.panel.error,
    friends.summaryLine,
  ].join("|");
  useEffect(() => {
    if (alertKey.replace(/\|/g, "") === "") return;
    const scroller = root.current?.closest(".chrome-scroll");
    if (scroller instanceof HTMLElement) scroller.scrollTop = 0;
  }, [alertKey, root]);
  useEffect(() => {
    const addedFriend = friends.list.length > prevFriends.current;
    const becameStale = result.stale && !prevStale.current;
    prevFriends.current = friends.list.length;
    prevStale.current = result.stale;
    if (!addedFriend && !becameStale) return;
    if (view.panel !== "result" && !result.stale) return;
    const scroller = root.current?.closest(".chrome-scroll");
    if (scroller instanceof HTMLElement) scroller.scrollTop = 0;
  }, [friends.list.length, result.stale, view.panel, root]);
}

function RoomLeadAlerts({ model }: { model: ChromeModel }) {
  const { room, solve } = model;
  const waitingNote = unplacedNote(model);
  return (
    <>
      <RoomExpiredCallout model={model} />
      {isInRoom(room) && <RoomBadge model={model} />}
      {solve.isFixed && isInRoom(room) && (
        <p className="hint">房間的朋友在「找集合點」，這裡的出發的人只有你看得到。</p>
      )}
      {waitingNote && <p className="hint room-waiting">{waitingNote}</p>}
      {!solve.isFixed && <RenamePrompt model={model} />}
    </>
  );
}

export interface EditLead {
  step: string | null;
  ready: string | null;
  canUseLocation: boolean;
  showRoomAction: boolean;
}

/** Shared next-step, ready-line, and quick-action flags for phone and desktop edit leads. */
export function deriveEditLead(model: ChromeModel): EditLead {
  const { view, friends, solve, result, room } = model;
  const selfUnplaced = !solve.isFixed && selfFriend(model)?.placed === false;
  const step =
    view.panel === "result" || result.run || friends.summaryLine || room.panel.roomExpired || room.panel.linkError
      ? null
      : nextStep(model);
  const ready =
    view.panel === "edit" && !result.run && !friends.summaryLine && !step && !solve.solving && !solve.error
      ? readyLine(model)
      : null;
  const inRoom = isInRoom(room);
  const emptyMeeting = !solve.isFixed && friends.list.length === 0;
  const canUseLocation =
    emptyMeeting || selfUnplaced || (solve.isFixed && friends.destination !== null && friends.list.length === 0);
  const showRoomAction = emptyMeeting && !inRoom;
  return { step, ready, canUseLocation, showRoomAction };
}

function EditLeadActions({ model, lead }: { model: ChromeModel; lead: EditLead }) {
  const { search, room } = model;
  if (!lead.canUseLocation && !lead.showRoomAction) return null;
  return (
    <div className="sheet-lead__actions">
      {lead.canUseLocation && (
        <button type="button" className="bordered sheet-lead__pill" onClick={search.onUseMyLocation}>
          <LocateFixed size={16} aria-hidden />
          用我的位置
        </button>
      )}
      {lead.showRoomAction && (
        <button type="button" className="outline sheet-lead__pill" onClick={room.onOpenPanel}>
          <Users size={16} aria-hidden />
          加入或開房間
        </button>
      )}
    </div>
  );
}

/**
 * Persistent top strip inside `.chrome-scroll` (outside `.sheet-body`) on phones.
 * Keeps stale/error/placement warnings, room controls, edit next-step guidance,
 * and the collapsed result peek visible even when `sheetSize === "collapsed"`.
 */
export function PhoneTopNotices({ model }: { model: ChromeModel }) {
  const root = useRef<HTMLDivElement>(null);
  useScrollTopOnAlert(model, root);
  const { view, friends, solve, result } = model;
  const lead = deriveEditLead(model);

  const showCollapsedPeek =
    view.panel === "result" && view.sheetSize === "collapsed" && hasReadyResult(result);

  const peekParts = showCollapsedPeek ? activeResultSummary(model) : null;

  return (
    <div className="sheet-top-notices" ref={root}>
      <RoomLeadAlerts model={model} />
      {solve.error && (
        <p className="error" role="alert">
          {solve.error}
        </p>
      )}
      {friends.notice && (
        <p className="warn" role="alert">
          {friends.notice}
        </p>
      )}
      <SolveWait model={model} />
      <StaleBar model={model} />
      {friends.summaryLine && <PlacementWarning model={model} text={friends.summaryLine} />}
      {lead.ready && <p className="sheet-lead__text sheet-lead__ready">{lead.ready}</p>}
      {lead.step && !(solve.error || solve.waitMessage) && (
        <>
          <p className="sheet-lead__text">{lead.step}</p>
          <EditLeadActions model={model} lead={lead} />
        </>
      )}
      {peekParts && (
        <div className="phone-result-peek">
          <span className="phone-result-peek__title">{peekParts.title}</span>
          <button
            type="button"
            className="link phone-result-peek__btn"
            onClick={() => view.onSheet({ type: "set", size: "half" })}
          >
            查看
          </button>
        </div>
      )}
    </div>
  );
}

/** The phone sheet's main CTA area. Hidden in result view or while solving. */
export function PrimaryAction({ model }: { model: ChromeModel }) {
  const { view, friends, solve, result } = model;
  if (view.panel === "result" || solve.solving) return null;
  const ready = solve.isFixed ? solve.canFixed : solve.canSolve;
  const canShowResult = hasReadyResult(result) && !result.stale;
  if (!ready && !friends.placementBlocked && !canShowResult) return null;
  const showQuickCategories = !solve.isFixed && view.sheetSize === "collapsed" && ready;
  return (
    <div className="sheet-action">
      {showQuickCategories && (
        <div className="sheet-action__cats">
          <ShopCategories categories={solve.categories} onToggleCategory={solve.onToggleCategory} />
        </div>
      )}
      <div className="sheet-action__buttons">
        {canShowResult && (
          <button type="button" className="bordered" onClick={view.onShowResult}>
            查看結果
          </button>
        )}
        {(ready || friends.placementBlocked) && (
          <button
            type="button"
            className="primary"
            disabled={!ready}
            onClick={() => (solve.isFixed ? solve.onFixedSolve() : solve.onSolve())}
          >
            {solve.isFixed ? "開始計算" : "找集合點"}
          </button>
        )}
      </div>
    </div>
  );
}

export function StaleBar({ model }: { model: ChromeModel }) {
  const { solve, result } = model;
  if (!result.run || !result.stale) return null;
  return (
    <div className="stale" role="status">
      <span className="stale__text">位置改了，結果是舊的</span>
      <button
        type="button"
        className="primary"
        disabled={solve.solving || !solve.canRecalculate}
        onClick={solve.onRecalculate}
      >
        重新計算
      </button>
    </div>
  );
}

export function AlgoBlock({ model }: { model: ChromeModel }) {
  const { view, result } = model;
  const run = result.run;
  const shown = result.shown;
  if (!run || !shown) return null;
  const sameCount = result.animated
    ? sameSearchNote(
        view.mode,
        shown.friends.map((friend) => run.player.settledCount(friend.friend_id)),
      )
    : null;
  return (
    <details
      className="algo-details"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          event.currentTarget.scrollIntoView?.({ behavior: scrollBehavior(), block: "nearest" });
        }
      }}
    >
      <summary>演算法細節</summary>
      <SearchLegend />
      {result.animated && (
        <>
          <div className="algo-step-mode">
            <span className="algo-step-mode__label">上一步／下一步</span>
            <div className="toggle" role="radiogroup" aria-label="上一步／下一步一次走多少">
              <button
                type="button"
                role="radio"
                aria-checked={result.stepMode === "node"}
                className={result.stepMode === "node" ? "on" : ""}
                onClick={() => result.onStepMode("node")}
              >
                一個路口
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={result.stepMode === "segment"}
                className={result.stepMode === "segment" ? "on" : ""}
                onClick={() => result.onStepMode("segment")}
              >
                一小段
              </button>
            </div>
          </div>
          <FriendStats player={run.player} result={shown} />
          {sameCount && <p className="hint">{sameCount}</p>}
          <Pseudocode progress={run.player.progress} status={run.player.status} />
        </>
      )}
      {(result.finished || !result.animated) && <MeetingDetails result={shown} />}
      <p className="algo-author-link">
        更多作品與技術筆記 →{" "}
        <a
          href="https://tommypan.com/?utm_source=yuenajian&utm_medium=algo"
          target="_blank"
          rel="noopener"
        >
          Tommy Pan ↗
        </a>
      </p>
    </details>
  );
}

export function PlaybackBlock({ model }: { model: ChromeModel }) {
  const { result } = model;
  if (!result.run || !result.shown || !result.animated) return null;
  return (
    <PlaybackControls
      player={result.run.player}
      stepMode={result.stepMode}
      onSkipToEnd={result.onSkipToEnd}
      drawingRoutes={result.drawingRoutes}
    />
  );
}

function UndoToast({ model }: { model: ChromeModel }) {
  const { undo } = model.friends;
  if (!undo) return null;
  return (
    <div className="undo" role="status">
      已移除 {undo.name}・
      <button type="button" className="link" onClick={undo.onUndo}>
        復原
      </button>
    </div>
  );
}

function DesktopEditLead({ model }: { model: ChromeModel }) {
  const root = useRef<HTMLDivElement>(null);
  useScrollTopOnAlert(model, root);
  const { view, friends } = model;
  const lead = deriveEditLead(model);

  return (
    <div className="sheet-lead" ref={root}>
      <RoomLeadAlerts model={model} />
      {friends.notice && (
        <p className="warn" role="alert">
          {friends.notice}
        </p>
      )}
      {lead.step && (
        <div className="edit-hero-empty">
          <p className="sheet-lead__text">
            {lead.showRoomAction ? "放上大家的位置，沿台灣實際道路算出折衷的集合點與附近店家。" : lead.step}
          </p>
          <EditLeadActions model={model} lead={lead} />
          {lead.showRoomAction && (
            <p className="sheet-lead__privacy">
              免登入・不長期留存定位紀錄・離線自動清除・房間 12 小時過期。
              {view.onOpenOnboarding && (
                <>
                  {" "}
                  <button type="button" className="link sheet-lead__guide" onClick={view.onOpenOnboarding}>
                    使用說明
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function EditView({ model, phone = false }: { model: ChromeModel; phone?: boolean }) {
  const { view, search, friends, solve, result, room } = model;
  const inRoom = isInRoom(room);
  const canShowResult = hasReadyResult(result) && !result.stale;
  const showHeaderLocate = !inRoom && friends.list.length > 0 && (!solve.isFixed || friends.destination !== null);
  const destWarning = friends.warnings[DESTINATION_ID];
  const showQuickCategories =
    phone && !solve.isFixed && view.sheetSize === "collapsed" && solve.canSolve && !solve.solving;

  return (
    <div id="mode-panel" className="view-edit" role="tabpanel" aria-labelledby={`mode-tab-${view.mode}`}>
      {!phone && <DesktopEditLead model={model} />}
      {solve.isFixed ? (
        <>
          <section>
            <h2>① 目的地</h2>
            {friends.destination === null ? (
              <p className="hint">還沒放目的地</p>
            ) : (
              <ul className="friend-list">
                <li className={destWarning ? "has-warning" : undefined}>
                  <span className="swatch" style={{ background: DESTINATION_COLOR }} aria-hidden />
                  <span className="name">{destinationName(friends.destination)}</span>
                  {destWarning && <RowWarning text={destWarning} />}
                  <button
                    type="button"
                    className="friend-list__remove"
                    aria-label="移除目的地"
                    title="移除目的地"
                    onClick={friends.onResetDestination}
                  >
                    <X size={16} aria-hidden />
                  </button>
                </li>
              </ul>
            )}
          </section>
          <section className={friends.destination === null ? "step-locked" : undefined}>
            <div className="section-header">
              <h2>② 出發的人（{friends.list.length}/{MAX_FRIENDS}）</h2>
              {showHeaderLocate && (
                <button type="button" className="section-locate-btn" onClick={search.onUseMyLocation}>
                  <LocateFixed size={15} aria-hidden />
                  用我的位置
                </button>
              )}
            </div>
            <UndoToast model={model} />
            <FriendList
              friends={friends.list}
              onRename={friends.onRename}
              onRemove={friends.onRemove}
              onChangeMode={friends.onChangeMode}
              nameLabel="名字"
              warnings={friends.warnings}
              emptyHint=""
              onOpenMenu={friends.onOpenMenu}
            />
            {friends.list.length === 0 && friends.meetingFriendCount > 0 && (
              <button
                type="button"
                className="link copy-friends-btn"
                onClick={friends.onCopyMeetingFriends}
              >
                帶入找集合點的朋友（{friends.meetingFriendCount}）
              </button>
            )}
          </section>
          {!phone && friends.summaryLine && <PlacementWarning model={model} text={friends.summaryLine} />}
          {!phone && (
            <div className="controls">
              <SolveWait model={model} />
              {!solve.canFixed && !solve.solving && (
                <p className="solve-ready-hint">
                  {friends.destination === null
                    ? friends.list.length > 0
                      ? "請重新設定目的地，即可重新計算"
                      : "先設目的地，再加入出發的人"
                    : "再加 1 位出發的人即可開始計算"}
                </p>
              )}
              <button
                type="button"
                className="primary"
                disabled={!solve.canFixed || solve.solving}
                onClick={solve.onFixedSolve}
              >
                {solve.solving ? "計算中…" : "開始計算"}
              </button>
              {canShowResult && (
                <button type="button" className="bordered" onClick={view.onShowResult}>
                  查看結果
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <section>
            <div className="section-header">
              <h2>朋友（{friends.list.length}/{MAX_FRIENDS}）</h2>
              {showHeaderLocate && (
                <button type="button" className="section-locate-btn" onClick={search.onUseMyLocation}>
                  <LocateFixed size={15} aria-hidden />
                  用我的位置
                </button>
              )}
            </div>
            <UndoToast model={model} />
            <FriendList
              friends={friends.list}
              onRename={friends.onRename}
              onRemove={friends.onRemove}
              onChangeMode={friends.onChangeMode}
              warnings={friends.warnings}
              ownFriendId={room.panel.selfId}
              gpsOnly={inRoom && room.panel.locationMode === "gps"}
              emptyHint={phone ? "" : "點地圖或上方搜尋新增第一位朋友"}
              onOpenMenu={friends.onOpenMenu}
            />
          </section>
          {!phone && friends.summaryLine && <PlacementWarning model={model} text={friends.summaryLine} />}
          <SolveControls
            categories={solve.categories}
            onToggleCategory={solve.onToggleCategory}
            friendCount={friends.list.length}
            objective={solve.objective}
            onObjective={solve.onObjective}
            canSolve={solve.canSolve}
            solving={solve.solving}
            onSolve={solve.onSolve}
            solvePhase={solve.phase}
            solveWaitSeconds={solve.waitSeconds}
            prepareProgress={solve.prepareProgress}
            waitMessage={solve.waitMessage}
            onCancelSolve={solve.onCancel ?? undefined}
            onRetrySolve={solve.onRetry ?? undefined}
            showRetry={solve.showRetry}
            showAction={!phone}
            showCategories={!showQuickCategories}
            canShowResult={canShowResult}
            onShowResult={view.onShowResult}
          />
        </>
      )}
      {!phone && solve.error && (
        <div className="status-rail status-rail--error" aria-live="polite">
          <p className="error" role="alert">
            {solve.error}
          </p>
          {!solve.isFixed && solve.categories.length > 0 && solve.isNoShop && (
            <button
              type="button"
              className="link status-rail--error__action"
              onClick={() => solve.onApplyCategories([])}
            >
              清除類別，只找中間路口
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function conditionSummaryText(model: ChromeModel): string {
  const { friends, solve } = model;
  const placedCount = friends.list.filter(friendPlaced).length;
  if (solve.isFixed) {
    return `${placedCount} 人出發 · 到指定地點`;
  }
  const categoryLabels = solve.categories
    .map((id) => SHOP_CATEGORIES.find((c) => c.id === id)?.label)
    .filter((label): label is NonNullable<typeof label> => Boolean(label));
  const parts = [
    `${placedCount} 位朋友`,
    ...(placedCount >= 3 ? [OBJECTIVE_LABEL[solve.objective]] : []),
    ...(categoryLabels.length > 0 ? [categoryLabels.join("/")] : []),
  ];
  return parts.join(" · ");
}

export function ResultSummaryBar({ model }: { model: ChromeModel }) {
  return (
    <div className="result-summary-bar">
      <span className="result-summary-bar__text">{conditionSummaryText(model)}</span>
      <button type="button" className="result-summary-bar__edit" onClick={model.view.onEditConditions}>
        編輯
      </button>
    </div>
  );
}

function categoriesKey(ids: readonly ShopCategoryId[]): string {
  return [...ids].sort().join(",");
}

function resetNearestScrollTop(el: HTMLElement | null) {
  const scroller = el?.closest(".chrome-scroll");
  if (scroller instanceof HTMLElement) scroller.scrollTop = 0;
}

function ResultNearbySection({ model }: { model: ChromeModel }) {
  const { solve, result } = model;
  const sectionRef = useRef<HTMLElement>(null);
  const committedKey = categoriesKey(solve.categories);
  const draft = solve.categoryDraft ?? solve.categories;
  const isDirty = categoriesKey(draft) !== committedKey;

  useEffect(() => {
    resetNearestScrollTop(sectionRef.current);
  }, [committedKey]);

  if (!result.shown) return null;
  const shops = result.shown.shops ?? [];
  const toggleDraft = (id: ShopCategoryId) => {
    const next = draft.includes(id) ? draft.filter((item) => item !== id) : [...draft, id];
    solve.onDraftCategories(categoriesKey(next) === committedKey ? null : next);
  };
  const isClearAction = isDirty && draft.length === 0;
  const applyLabel = isClearAction
    ? "清除類別"
    : solve.categories.length === 0
      ? `找附近的店（${draft.length}）`
      : `套用（${draft.length}）`;

  const promptText = isDirty
    ? draft.length === 0
      ? "已取消全部類別，確認後回到純集合點"
      : `已暫選 ${draft.length} 個類別，按下方確認`
    : shops.length > 0
      ? "篩選附近店家"
      : solve.categories.length > 0
        ? "附近找不到符合所選類別的店家，試試換個類別或移動位置。"
        : "選類別可以找附近的店";

  const showMeta = !isDirty && (shops.length > 0 || solve.categories.length === 0);
  const metaText = shops.length > 0 ? "可複選" : solve.categories.length === 0 ? "可複選" : "";

  const actionBar = isDirty ? (
    <div className="result-nearby__actions">
      <button
        type="button"
        className={`result-nearby__apply${isClearAction ? " result-nearby__apply--clear" : ""}`}
        disabled={!solve.canSolve || solve.solving}
        onClick={() => {
          solve.onApplyCategories(draft);
          resetNearestScrollTop(sectionRef.current);
        }}
      >
        {applyLabel}
      </button>
      <button
        type="button"
        className="link result-nearby__cancel"
        onClick={() => {
          solve.onDraftCategories(null);
          resetNearestScrollTop(sectionRef.current);
        }}
      >
        取消
      </button>
    </div>
  ) : null;

  return (
    <section
      ref={sectionRef}
      className={`result-nearby${isDirty ? " is-dirty" : ""}`}
      aria-label="找附近的店"
    >
      <div className="result-nearby__picker">
        <div className="section-header">
          <p className="result-nearby__prompt">{promptText}</p>
          {showMeta && metaText && <span className="section-header__meta">{metaText}</span>}
        </div>
        <ShopCategories categories={draft} onToggleCategory={toggleDraft} />
        {actionBar}
      </div>
      {shops.length > 0 && (
        <div className={`result-nearby__list${isDirty ? " is-stale-draft" : ""}`}>
          <ShopList
            shops={shops}
            selectedId={result.selectedShopId}
            objective={solve.objective}
            friendColors={Object.fromEntries(result.shown.friends.map((f) => [f.friend_id, f.color]))}
            avoidHighways={hasScooterFriend(result.shown)}
            metroRoutes={result.metroRoutes}
            funnelMode={classifyFunnelMode(result.shown.friends.map((f) => f.mode))}
            inRoom={isInRoom(model.room)}
            onSelect={(placeId) => {
              trackFunnelEvent({
                event: "shop_select",
                mode: classifyFunnelMode(result.shown!.friends.map((f) => f.mode)),
                room: isInRoom(model.room),
              });
              result.onSelectShop(placeId);
            }}
          />
        </div>
      )}
    </section>
  );
}

export function ResultView({ model, phone = false }: { model: ChromeModel; phone?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  useScrollTopOnAlert(model, root);
  const { view, friends, solve, result, room } = model;

  if (!result.run || !result.shown) return null;
  const showResult = result.finished || Boolean(result.run.keepResultVisible);
  const resolvedDestName = result.shown.meeting.name?.trim() || destinationName(friends.destination);

  return (
    <div id="mode-panel" className="view-result" role="tabpanel" aria-labelledby={`mode-tab-${view.mode}`} ref={root}>
      {!phone && (
        <div className="sheet-lead">
          <RoomLeadAlerts model={model} />
          {friends.summaryLine && <PlacementWarning model={model} text={friends.summaryLine} />}
          <StaleBar model={model} />
          {solve.error && (
            <p className="error" role="alert">
              {solve.error}
            </p>
          )}
          {friends.notice && (
            <p className="warn" role="alert">
              {friends.notice}
            </p>
          )}
          <SolveWait model={model} />
        </div>
      )}
      <UndoToast model={model} />
      {phone && view.sheetSize !== "half" && <ResultSummaryBar model={model} />}
      <div ref={result.ref} className="result-anchor">
        {showResult ? (
          <ResultPanel
            result={result.shown}
            title={solve.isFixed ? "目的地" : "集合點"}
            objective={solve.isFixed ? undefined : solve.objective}
            onObjective={solve.isFixed ? undefined : solve.onObjective}
            solving={solve.solving}
            compareText={solve.isFixed ? null : result.compareText}
            ownFriendId={solve.isFixed ? null : room.panel.selfId}
            highlightedFriendId={friends.highlightedId ?? null}
            onHighlightFriend={friends.onHighlight}
          />
        ) : (
          <p className="hint">
            {solve.isFixed
              ? `正在播放搜尋動畫（目的地：${resolvedDestName}），播完後會畫出每個人的路線。`
              : solve.categories.length > 0
                ? "搜尋動畫播完後會列出折衷推薦的店，點一家就畫出路線。"
                : "搜尋動畫播完後會標出集合點和每個人的路線。"}
          </p>
        )}
      </div>
      {!solve.isFixed && showResult && <ResultNearbySection model={model} />}
      {showResult && <ResultNotes result={result.shown} />}
      {result.animationError && (
        <p className="error" role="alert">
          {result.animationError}
        </p>
      )}
      {result.slowNote && <p className="hint">這台裝置畫搜尋動畫太慢，已直接顯示結果。</p>}
      <div className="result-bottom-links">
        {!result.animated &&
          (result.shown.friends.length > 10 ? (
            <span className="result-bottom-links__note muted">人數超過 10 位時暫不播放全體擴散動畫</span>
          ) : (
            <>
              <button
                type="button"
                className="link result-bottom-links__anim"
                onClick={result.onLoadAnimation}
                disabled={result.animationLoading !== null}
              >
                {result.animationLoading === null
                  ? "播放搜尋動畫"
                  : `正在準備動畫… ${Math.round(result.animationLoading)}%`}
              </button>
              <span className="result-bottom-links__sep" aria-hidden>
                |
              </span>
            </>
          ))}
        <AlgoBlock model={model} />
      </div>
    </div>
  );
}

export function Footnote({ model }: { model: ChromeModel }) {
  const { view, result } = model;
  if (!view.graphText) return null;
  const isLoadedSummary = view.graphText.includes("個路口");
  const latest = CHANGELOG[0];
  return (
    <div className="chrome-meta-footer-wrap">
      {view.hasUnreadUpdate && latest && (
        <div className="update-notice" role="status">
          <button type="button" className="update-notice__link" onClick={view.onOpenChangelog}>
            <span className="update-notice__dot" aria-hidden />
            <span>
              v{APP_VERSION} 更新：{latest.headline}
            </span>
          </button>
          <button
            type="button"
            className="update-notice__dismiss"
            aria-label="關閉更新提示"
            onClick={view.onDismissUpdate}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      )}
      <p className="chrome-meta-footer" title={isLoadedSummary ? view.graphText : undefined}>
        {isLoadedSummary
          ? result.shown && hasScooterFriend(result.shown)
            ? "時間依道路等級均速粗估（含汽車／機車），未含即時路況"
            : "時間依道路等級均速粗估，未含即時路況"
          : view.graphText}
      </p>
      <p className="chrome-meta-author">
        由{" "}
        <a
          href="https://tommypan.com/?utm_source=yuenajian&utm_medium=footer"
          target="_blank"
          rel="noopener"
        >
          Tommy Pan ↗
        </a>{" "}
        製作
      </p>
    </div>
  );
}
