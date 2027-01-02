import { describe, expect, it } from "vitest";
import { meetingCheckPoints, toChecks, type Checks } from "./checks";
import { DESTINATION_ID } from "./destination";
import type { Friend } from "./friends";
import { initialSession, sessionReducer, type Mode, type Session } from "./session";
import type { SnapCheckResult } from "../types/api";

/** Stand-in for MapRun. The reducer never reads it. */
type Run = { id: string };

const MEETING_RUN: Run = { id: "meeting-run" };
const FIXED_RUN: Run = { id: "fixed-run" };

function succeed(s: Session<Run>, tab: Mode, token: number, run: Run): Session<Run> {
  const started = sessionReducer(s, { type: "runStarted", tab, token });
  return sessionReducer(started, { type: "runSucceeded", tab, token, run });
}

function settle(s: Session<Run>, tab: Mode, token: number, run: Run): Session<Run> {
  const ran = succeed(s, tab, token, run);
  return sessionReducer(ran, { type: "runSettled", tab, token });
}

function meetingReady(): Session<Run> {
  let s = initialSession<Run>();
  s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
  s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
  s = sessionReducer(s, { type: "addFriend", lng: 121.7, lat: 25.2 });
  return settle(s, "meeting", 1, MEETING_RUN);
}

function fixedReady(): Session<Run> {
  let s = initialSession<Run>();
  s = sessionReducer(s, { type: "fixedClick", lng: 121.7, lat: 25.2 });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.8, lat: 25.3, name: "小美" });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.9, lat: 25.4, name: "阿華" });
  return settle(s, "fixed", 3, FIXED_RUN);
}

const COMPARE = { total_distance_m: 1500, max_distance_m: 800 };

/** Every tab has its own points, an accepted run, and an error. Tokens are still the in-flight ones. */
function loaded(): Session<Run> {
  let s = initialSession<Run>();
  s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
  s = sessionReducer(s, { type: "setObjective", objective: "minimax" });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.7, lat: 25.2 });
  s = sessionReducer(s, { type: "fixedClick", lng: 121.8, lat: 25.3, name: "小美" });
  s = succeed(s, "meeting", 1, MEETING_RUN);
  s = succeed(s, "fixed", 3, FIXED_RUN);
  s = sessionReducer(s, { type: "runFailed", tab: "meeting", token: 1, error: "集合失敗" });
  s = sessionReducer(s, { type: "runFailed", tab: "fixed", token: 3, error: "目的地失敗" });
  return s;
}

function expectInvalidated(slot: {
  token: number;
  run: Run | null;
  error: string | null;
  solving: boolean;
  stale: boolean;
  pending: { lng: number; lat: number } | null;
}) {
  expect(slot.token).toBe(0);
  expect(slot.run).toBeNull();
  expect(slot.error).toBeNull();
  expect(slot.solving).toBe(false);
  expect(slot.stale).toBe(false);
  expect(slot.pending).toBeNull();
}

describe("setMode", () => {
  it("keeps every tab's points, run and error", () => {
    const before = loaded();
    const next = sessionReducer(before, { type: "setMode", mode: "fixed" });

    expect(next.mode).toBe("fixed");
    expect(next.meeting).toBe(before.meeting);
    expect(next.fixed).toBe(before.fixed);

    expect(next.meeting.friends.map((f) => f.name)).toEqual(["朋友A"]);
    expect(next.meeting.objective).toBe("minimax");
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.error).toBe("集合失敗");

    expect(next.fixed.destination).toEqual({ lng: 121.7, lat: 25.2 });
    expect(next.fixed.friends.map((f) => f.name)).toEqual(["小美"]);
    expect(next.fixed.run).toBe(FIXED_RUN);
    expect(next.fixed.error).toBe("目的地失敗");
  });
});

describe("input changes", () => {
  const cases: {
    label: string;
    tab: Mode;
    apply: (s: Session<Run>) => Session<Run>;
    expectTab: (next: Session<Run>, prev: Session<Run>) => void;
  }[] = [
    {
      label: "addFriend",
      tab: "meeting",
      apply: (s) => sessionReducer(s, { type: "addFriend", lng: 122, lat: 26, direct: true }),
      expectTab: (next, prev) => {
        expect(next.meeting.friends).toHaveLength(prev.meeting.friends.length + 1);
        expect(next.meeting.objective).toBe("minimax");
        expect(next.meeting.notice).toBeNull();
      },
    },
    {
      label: "moveFriend",
      tab: "meeting",
      apply: (s) =>
        sessionReducer(s, { type: "moveFriend", id: s.meeting.friends[0]!.id, lng: 120, lat: 23 }),
      expectTab: (next) => {
        expect(next.meeting.friends[0]).toMatchObject({ lng: 120, lat: 23 });
        expect(next.meeting.objective).toBe("minimax");
      },
    },
    {
      label: "removeFriend on meeting",
      tab: "meeting",
      apply: (s) =>
        sessionReducer(s, { type: "removeFriend", tab: "meeting", id: s.meeting.friends[0]!.id }),
      expectTab: (next) => {
        expect(next.meeting.friends).toEqual([]);
        expect(next.meeting.notice).toBeNull();
        expect(next.meeting.objective).toBe("minimax");
      },
    },
    {
      label: "setObjective",
      tab: "meeting",
      apply: (s) => sessionReducer(s, { type: "setObjective", objective: "min_sum" }),
      expectTab: (next, prev) => {
        expect(next.meeting.objective).toBe("min_sum");
        expect(next.meeting.friends).toBe(prev.meeting.friends);
      },
    },
    {
      label: "fixedClick",
      tab: "fixed",
      apply: (s) => sessionReducer(s, { type: "fixedClick", lng: 122.2, lat: 26.2, direct: true }),
      expectTab: (next, prev) => {
        expect(next.fixed.destination).toEqual(prev.fixed.destination);
        expect(next.fixed.friends).toHaveLength(prev.fixed.friends.length + 1);
      },
    },
    {
      label: "moveFixed",
      tab: "fixed",
      apply: (s) => sessionReducer(s, { type: "moveFixed", id: DESTINATION_ID, lng: 122.4, lat: 24.4 }),
      expectTab: (next, prev) => {
        expect(next.fixed.destination).toEqual({ lng: 122.4, lat: 24.4 });
        expect(next.fixed.friends).toBe(prev.fixed.friends);
      },
    },
    {
      label: "resetDestination",
      tab: "fixed",
      apply: (s) => sessionReducer(s, { type: "resetDestination" }),
      expectTab: (next, prev) => {
        expect(next.fixed.destination).toBeNull();
        expect(next.fixed.friends).toBe(prev.fixed.friends);
      },
    },
    {
      label: "removeFriend on fixed",
      tab: "fixed",
      apply: (s) =>
        sessionReducer(s, { type: "removeFriend", tab: "fixed", id: s.fixed.friends[0]!.id }),
      expectTab: (next, prev) => {
        expect(next.fixed.friends).toEqual([]);
        expect(next.fixed.notice).toBeNull();
        expect(next.fixed.destination).toEqual(prev.fixed.destination);
      },
    },
  ];

  it.each(cases)("$label invalidates only that tab", ({ tab, apply, expectTab }) => {
    const before = loaded();
    const next = apply(before);
    expectInvalidated(next[tab]);
    expectTab(next, before);
    for (const other of (["meeting", "fixed"] as const).filter((t) => t !== tab)) {
      expect(next[other]).toBe(before[other]);
    }
  });

  it("rename keeps the run and the in-flight token", () => {
    const before = loaded();
    const meeting = sessionReducer(before, {
      type: "renameFriend",
      tab: "meeting",
      id: before.meeting.friends[0]!.id,
      name: "阿明",
    });
    expect(meeting.meeting.friends[0]!.name).toBe("阿明");
    expect(meeting.meeting.run).toBe(MEETING_RUN);
    expect(meeting.meeting.token).toBe(before.meeting.token);
    expect(meeting.meeting.solving).toBe(true);
    expect(meeting.meeting.error).toBe("集合失敗");
    expect(meeting.fixed).toBe(before.fixed);

    const fixed = sessionReducer(before, {
      type: "renameFriend",
      tab: "fixed",
      id: before.fixed.friends[0]!.id,
      name: "阿華",
    });
    expect(fixed.fixed.friends[0]!.name).toBe("阿華");
    expect(fixed.fixed.run).toBe(FIXED_RUN);
    expect(fixed.fixed.token).toBe(before.fixed.token);
    expect(fixed.meeting).toBe(before.meeting);
  });

  it("setObjective with the same objective changes nothing", () => {
    const before = loaded();
    expect(sessionReducer(before, { type: "setObjective", objective: "minimax" })).toBe(before);
  });

  it("removeFriend clears a notice", () => {
    let meeting = initialSession<Run>();
    for (let i = 0; i < 20; i++) meeting = sessionReducer(meeting, { type: "addFriend", lng: 121 + i * 0.01, lat: 25 });
    meeting = succeed(meeting, "meeting", 4, MEETING_RUN);
    meeting = sessionReducer(meeting, { type: "addFriend", lng: 130, lat: 20, direct: true });
    expect(meeting.meeting.notice).toBe("最多 20 位朋友");
    const removed = sessionReducer(meeting, {
      type: "removeFriend",
      tab: "meeting",
      id: meeting.meeting.friends[0]!.id,
    });
    expect(removed.meeting.notice).toBeNull();
    expect(removed.meeting.friends).toHaveLength(19);
    expectInvalidated(removed.meeting);
  });
});

describe("addFriend", () => {
  it("at 20 friends sets notice and leaves friends and the run unchanged", () => {
    let s = initialSession<Run>();
    for (let i = 0; i < 20; i++) s = sessionReducer(s, { type: "addFriend", lng: 121 + i * 0.01, lat: 25 });
    s = succeed(s, "meeting", 6, MEETING_RUN);
    const next = sessionReducer(s, { type: "addFriend", lng: 130, lat: 20, name: "多的一位", direct: true });
    expect(next.meeting.notice).toBe("最多 20 位朋友");
    expect(next.meeting.friends).toBe(s.meeting.friends);
    expect(next.meeting.friends).toHaveLength(20);
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.token).toBe(6);
    expect(next.meeting.solving).toBe(true);
    expect(next.fixed).toBe(s.fixed);
  });

  it("renames the added friend with the search place name, trimmed to 20 characters", () => {
    const next = sessionReducer(initialSession<Run>(), {
      type: "addFriend",
      lng: 121.5,
      lat: 25.04,
      name: "一二三四五六七八九十一二三四五六七八九十溢",
    });
    expect(next.meeting.friends).toHaveLength(1);
    expect(next.meeting.friends[0]!.name).toBe("一二三四五六七八九十一二三四五六七八九十");
    expect(next.meeting.notice).toBeNull();
    expectInvalidated(next.meeting);
  });

  });

describe("fixedClick", () => {
  it("first click sets the destination and the second adds a named friend", () => {
    const first = sessionReducer(initialSession<Run>(), {
      type: "fixedClick",
      lng: 121.56,
      lat: 25.03,
      name: "台北101",
    });
    expect(first.fixed.destination).toEqual({ lng: 121.56, lat: 25.03, name: "台北101" });
    expect(first.fixed.friends).toEqual([]);
    expect(first.fixed.notice).toBeNull();
    expect(first.meeting.friends).toEqual([]);

    const second = sessionReducer(first, { type: "fixedClick", lng: 121.5, lat: 25, name: "小明" });
    expect(second.fixed.destination).toEqual({ lng: 121.56, lat: 25.03, name: "台北101" });
    expect(second.fixed.friends).toHaveLength(1);
    expect(second.fixed.friends[0]!.name).toBe("小明");
    expect(second.fixed.notice).toBeNull();
    expect(second.meeting).toBe(first.meeting);
  });

  it("moveFixed with the destination id moves the destination", () => {
    let s = sessionReducer(initialSession<Run>(), { type: "fixedClick", lng: 121, lat: 25 });
    s = sessionReducer(s, { type: "fixedClick", lng: 121.1, lat: 25.1 });
    s = succeed(s, "fixed", 4, FIXED_RUN);
    const movedDest = sessionReducer(s, { type: "moveFixed", id: DESTINATION_ID, lng: 122, lat: 24 });
    expect(movedDest.fixed.destination).toEqual({ lng: 122, lat: 24 });
    expect(movedDest.fixed.friends).toBe(s.fixed.friends);
    expectInvalidated(movedDest.fixed);
    expect(movedDest.meeting).toBe(s.meeting);

    const movedFriend = sessionReducer(s, {
      type: "moveFixed",
      id: s.fixed.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    expect(movedFriend.fixed.destination).toEqual({ lng: 121, lat: 25 });
    expect(movedFriend.fixed.friends[0]).toMatchObject({ lng: 120, lat: 23 });
    expectInvalidated(movedFriend.fixed);
  });
});

describe("runs", () => {
  it("ignores runSucceeded, runFailed and runSettled with a stale token", () => {
    const current = sessionReducer(initialSession<Run>(), { type: "runStarted", tab: "meeting", token: 2 });
    const staleSuccess = sessionReducer(current, {
      type: "runSucceeded",
      tab: "meeting",
      token: 1,
      run: MEETING_RUN,
    });
    const staleFail = sessionReducer(current, { type: "runFailed", tab: "meeting", token: 1, error: "過期" });
    const staleSettled = sessionReducer(current, { type: "runSettled", tab: "meeting", token: 1 });
    expect(staleSuccess).toBe(current);
    expect(staleFail).toBe(current);
    expect(staleSettled).toBe(current);
  });

  it("still shows a failure when an edit during the first solve reset the token", () => {
    let s = initialSession<Run>();
    s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
    s = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 3 });
    s = sessionReducer(s, { type: "moveFriend", id: s.meeting.friends[0]!.id, lng: 121.55, lat: 25.02 });
    expect(s.meeting.token).toBe(0);
    s = sessionReducer(s, { type: "runFailed", tab: "meeting", token: 3, error: "現在連不上，請稍等一下再按一次" });
    expect(s.meeting.error).toBe("現在連不上，請稍等一下再按一次");
  });

  it("clears the error when a run succeeds", () => {
    let s = sessionReducer(initialSession<Run>(), { type: "runStarted", tab: "meeting", token: 1 });
    s = sessionReducer(s, { type: "runFailed", tab: "meeting", token: 1, error: "失敗" });
    s = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 2 });
    s = sessionReducer(s, { type: "runSucceeded", tab: "meeting", token: 2, run: MEETING_RUN });
    expect(s.meeting.error).toBeNull();
  });

  it("applies runSucceeded, runFailed and runSettled when the token is current", () => {
    let s = sessionReducer(initialSession<Run>(), { type: "runStarted", tab: "fixed", token: 7 });
    expect(s.fixed.solving).toBe(true);
    expect(s.fixed.token).toBe(7);
    expect(s.fixed.run).toBeNull();
    expect(s.fixed.error).toBeNull();
    expect(s.fixed.notice).toBeNull();

    s = sessionReducer(s, { type: "runSucceeded", tab: "fixed", token: 7, run: FIXED_RUN });
    expect(s.fixed.run).toBe(FIXED_RUN);
    expect(s.fixed.token).toBe(7);
    expect(s.fixed.solving).toBe(true);

    s = sessionReducer(s, { type: "runFailed", tab: "fixed", token: 7, error: "算失敗" });
    expect(s.fixed.error).toBe("算失敗");
    expect(s.fixed.run).toBe(FIXED_RUN);

    s = sessionReducer(s, { type: "runSettled", tab: "fixed", token: 7 });
    expect(s.fixed.solving).toBe(false);
    expect(s.fixed.token).toBe(0);
    expect(s.fixed.run).toBe(FIXED_RUN);
    expect(s.fixed.error).toBe("算失敗");

    const after = sessionReducer(s, { type: "runSucceeded", tab: "fixed", token: 7, run: MEETING_RUN });
    expect(after).toBe(s);
  });

  it("lands a run in the tab that started it after the mode changes", () => {
    let s = sessionReducer(initialSession<Run>(), { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 9 });
    s = sessionReducer(s, { type: "setMode", mode: "fixed" });
    s = sessionReducer(s, {
      type: "runSucceeded",
      tab: "meeting",
      token: 9,
      run: MEETING_RUN,
    });
    s = sessionReducer(s, { type: "runSettled", tab: "meeting", token: 9 });

    expect(s.mode).toBe("fixed");
    expect(s.meeting.run).toBe(MEETING_RUN);
    expect(s.meeting.solving).toBe(false);
    expect(s.meeting.token).toBe(0);
    expect(s.meeting.friends).toHaveLength(1);
    expect(s.fixed.run).toBeNull();
  });
});

describe("initial session", () => {
  it("starts with nothing pending, stale, compared, or undoable", () => {
    const s = initialSession<Run>();
    for (const tab of ["meeting", "fixed"] as const) {
      expect(s[tab].stale).toBe(false);
      expect(s[tab].pending).toBeNull();
    }
    expect(s.meeting.previous).toBeNull();
    expect(s.meeting.lastRemoved).toBeNull();
    expect(s.fixed.lastRemoved).toBeNull();
  });
});

describe("map clicks while a run exists", () => {
  it("addFriend only stores a pending point", () => {
    const before = meetingReady();
    const next = sessionReducer(before, { type: "addFriend", lng: 122, lat: 26, name: "不會用到" });
    expect(next.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(next.meeting.friends).toBe(before.meeting.friends);
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(false);
    expect(next.meeting.notice).toBe(before.meeting.notice);
    expect(next.meeting.objective).toBe(before.meeting.objective);
    expect(next.meeting.previous).toBe(before.meeting.previous);
    expect(next.meeting.lastRemoved).toBe(before.meeting.lastRemoved);
    expect(next.fixed).toBe(before.fixed);
  });

  
  it("fixedClick only stores a pending point", () => {
    const before = fixedReady();
    const next = sessionReducer(before, { type: "fixedClick", lng: 122.2, lat: 26.2, name: "不該用" });
    expect(next.fixed.pending).toEqual({ lng: 122.2, lat: 26.2 });
    expect(next.fixed.friends).toBe(before.fixed.friends);
    expect(next.fixed.destination).toBe(before.fixed.destination);
    expect(next.fixed.run).toBe(FIXED_RUN);
    expect(next.fixed.stale).toBe(false);
    expect(next.fixed.notice).toBeNull();
    expect(next.meeting).toBe(before.meeting);
  });

  it("applies a direct click and marks the finished run stale", () => {
    const meeting = meetingReady();
    const added = sessionReducer(meeting, { type: "addFriend", lng: 122, lat: 26, name: "小美", direct: true });
    expect(added.meeting.friends).toHaveLength(meeting.meeting.friends.length + 1);
    expect(added.meeting.friends.at(-1)).toMatchObject({ name: "小美", lng: 122, lat: 26 });
    expect(added.meeting.run).toBe(MEETING_RUN);
    expect(added.meeting.stale).toBe(true);
    expect(added.meeting.pending).toBeNull();
    expect(added.meeting.error).toBeNull();
    expect(added.meeting.previous).toBeNull();
    expect(added.fixed).toBe(meeting.fixed);

    const fixed = fixedReady();
    const clicked = sessionReducer(fixed, { type: "fixedClick", lng: 122.2, lat: 26.2, name: "阿明", direct: true });
    expect(clicked.fixed.destination).toBe(fixed.fixed.destination);
    expect(clicked.fixed.friends).toHaveLength(fixed.fixed.friends.length + 1);
    expect(clicked.fixed.friends.at(-1)?.name).toBe("阿明");
    expect(clicked.fixed.run).toBe(FIXED_RUN);
    expect(clicked.fixed.stale).toBe(true);
    expect(clicked.fixed.pending).toBeNull();
  });

  it("applies a click immediately when that tab has no run", () => {
    const meeting = sessionReducer(initialSession<Run>(), { type: "addFriend", lng: 121, lat: 25 });
    expect(meeting.meeting.friends).toHaveLength(1);
    expect(meeting.meeting.pending).toBeNull();
    expect(meeting.meeting.run).toBeNull();

    const fixed = sessionReducer(initialSession<Run>(), { type: "fixedClick", lng: 121, lat: 25 });
    expect(fixed.fixed.destination).toEqual({ lng: 121, lat: 25 });
    expect(fixed.fixed.friends).toEqual([]);
    expect(fixed.fixed.pending).toBeNull();
  });

  it("defers the friend-limit notice until the pending click is confirmed", () => {
    let s = initialSession<Run>();
    for (let i = 0; i < 20; i++) s = sessionReducer(s, { type: "addFriend", lng: 121 + i * 0.01, lat: 25 });
    s = settle(s, "meeting", 6, MEETING_RUN);
    const held = sessionReducer(s, { type: "addFriend", lng: 130, lat: 20, name: "多的一位" });
    expect(held.meeting.pending).toEqual({ lng: 130, lat: 20 });
    expect(held.meeting.notice).toBeNull();
    expect(held.meeting.friends).toBe(s.meeting.friends);
    expect(held.meeting.run).toBe(MEETING_RUN);

    const confirmed = sessionReducer(held, { type: "confirmPending" });
    expect(confirmed.meeting.notice).toBe("最多 20 位朋友");
    expect(confirmed.meeting.pending).toBeNull();
    expect(confirmed.meeting.friends).toBe(s.meeting.friends);
    expect(confirmed.meeting.run).toBe(MEETING_RUN);
    expect(confirmed.meeting.stale).toBe(false);
  });
});

describe("confirmPending and cancelPending", () => {
  it("confirmPending adds the pending friend on the meeting tab", () => {
    let s = meetingReady();
    s = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    const next = sessionReducer(s, { type: "confirmPending" });
    expect(next.meeting.friends).toHaveLength(s.meeting.friends.length + 1);
    expect(next.meeting.friends.at(-1)).toMatchObject({ lng: 122, lat: 26 });
    expect(next.meeting.pending).toBeNull();
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(true);
    expect(next.fixed).toBe(s.fixed);
  });

  it("confirmPending adds the pending friend on the fixed tab", () => {
    let s = fixedReady();
    s = sessionReducer(s, { type: "setMode", mode: "fixed" });
    s = sessionReducer(s, { type: "fixedClick", lng: 122.2, lat: 26.2 });
    const next = sessionReducer(s, { type: "confirmPending" });
    expect(next.fixed.destination).toBe(s.fixed.destination);
    expect(next.fixed.friends).toHaveLength(s.fixed.friends.length + 1);
    expect(next.fixed.friends.at(-1)).toMatchObject({ lng: 122.2, lat: 26.2 });
    expect(next.fixed.pending).toBeNull();
    expect(next.fixed.run).toBe(FIXED_RUN);
    expect(next.fixed.stale).toBe(true);
  });

  it("places a destination immediately after resetDestination clears the stale run", () => {
    let s = fixedReady();
    s = sessionReducer(s, { type: "resetDestination" });
    expect(s.fixed.run).toBeNull();
    expect(s.fixed.stale).toBe(false);
    s = sessionReducer(s, { type: "setMode", mode: "fixed" });
    s = sessionReducer(s, { type: "fixedClick", lng: 122, lat: 24 });
    expect(s.fixed.destination).toEqual({ lng: 122, lat: 24 });
    expect(s.fixed.friends).toBe(s.fixed.friends);
    expect(s.fixed.pending).toBeNull();
  });

  it("cancelPending drops the point and leaves the run", () => {
    let s = meetingReady();
    s = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    const next = sessionReducer(s, { type: "cancelPending" });
    expect(next.meeting.pending).toBeNull();
    expect(next.meeting.friends).toBe(s.meeting.friends);
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(false);
    expect(next.fixed).toBe(s.fixed);
  });

  it("setMode drops the pending click on the tab being left", () => {
    let s = meetingReady();
    s = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    expect(sessionReducer(s, { type: "setMode", mode: "meeting" })).toBe(s);

    const left = sessionReducer(s, { type: "setMode", mode: "fixed" });
    expect(left.mode).toBe("fixed");
    expect(left.meeting.pending).toBeNull();
    expect(left.meeting.run).toBe(MEETING_RUN);
    expect(left.meeting.friends).toBe(s.meeting.friends);
    expect(left.meeting.stale).toBe(false);
    expect(left.fixed).toBe(s.fixed);
    expect(sessionReducer(left, { type: "confirmPending" })).toBe(left);
  });

  it("confirmPending with nothing pending returns the same session", () => {
    const s = meetingReady();
    expect(sessionReducer(s, { type: "confirmPending" })).toBe(s);
    const idle = initialSession<Run>();
    expect(sessionReducer(idle, { type: "confirmPending" })).toBe(idle);
    expect(sessionReducer(idle, { type: "cancelPending" })).toBe(idle);
  });
});

describe("edits against a finished run", () => {
  it("keeps the run and marks it stale when a friend moves", () => {
    let s = initialSession<Run>();
    s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
    s = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 11 });
    s = sessionReducer(s, { type: "runSucceeded", tab: "meeting", token: 11, run: MEETING_RUN });
    s = sessionReducer(s, { type: "runFailed", tab: "meeting", token: 11, error: "舊錯誤" });
    s = sessionReducer(s, { type: "runSettled", tab: "meeting", token: 11 });
    s = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    const moved = sessionReducer(s, { type: "moveFriend", id: s.meeting.friends[0]!.id, lng: 120, lat: 23 });
    expect(moved.meeting.friends).toHaveLength(2);
    expect(moved.meeting.friends[0]).toMatchObject({ lng: 120, lat: 23 });
    expect(moved.meeting.run).toBe(MEETING_RUN);
    expect(moved.meeting.stale).toBe(true);
    expect(moved.meeting.error).toBeNull();
    expect(moved.meeting.pending).toBeNull();
    expect(moved.meeting.solving).toBe(false);
    expect(moved.meeting.token).toBe(0);
    expect(moved.fixed).toBe(s.fixed);
  });

  it("keeps the run and marks it stale when a friend is removed", () => {
    const before = meetingReady();
    const next = sessionReducer(before, {
      type: "removeFriend",
      tab: "meeting",
      id: before.meeting.friends[0]!.id,
    });
    expect(next.meeting.friends).toHaveLength(before.meeting.friends.length - 1);
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(true);
    expect(next.meeting.notice).toBeNull();
    expect(next.fixed).toBe(before.fixed);
  });

  
  it("keeps the fixed run when the destination or a friend moves, or the destination is reset", () => {
    const before = fixedReady();
    const movedDest = sessionReducer(before, { type: "moveFixed", id: DESTINATION_ID, lng: 122, lat: 24 });
    expect(movedDest.fixed.destination).toEqual({ lng: 122, lat: 24 });
    expect(movedDest.fixed.friends).toBe(before.fixed.friends);
    expect(movedDest.fixed.run).toBe(FIXED_RUN);
    expect(movedDest.fixed.stale).toBe(true);
    expect(movedDest.meeting).toBe(before.meeting);

    const movedFriend = sessionReducer(before, {
      type: "moveFixed",
      id: before.fixed.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    expect(movedFriend.fixed.destination).toBe(before.fixed.destination);
    expect(movedFriend.fixed.friends[0]).toMatchObject({ lng: 120, lat: 23 });
    expect(movedFriend.fixed.run).toBe(FIXED_RUN);
    expect(movedFriend.fixed.stale).toBe(true);

    const reset = sessionReducer(before, { type: "resetDestination" });
    expect(reset.fixed.destination).toBeNull();
    expect(reset.fixed.friends).toBe(before.fixed.friends);
    expect(reset.fixed.run).toBeNull();
    expect(reset.fixed.stale).toBe(false);
  });

  it("drops an in-flight solve when the run has not been stored", () => {
    let s = sessionReducer(initialSession<Run>(), { type: "addFriend", lng: 121, lat: 25 });
    s = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 4 });
    const moved = sessionReducer(s, { type: "moveFriend", id: s.meeting.friends[0]!.id, lng: 120, lat: 23 });
    expectInvalidated(moved.meeting);
    expect(moved.meeting.friends[0]).toMatchObject({ lng: 120, lat: 23 });
  });

  it("drops an in-flight run and a pending click together", () => {
    const before = loaded();
    const held = sessionReducer(before, { type: "addFriend", lng: 122, lat: 26 });
    expect(held.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(held.meeting.run).toBe(MEETING_RUN);
    expect(held.meeting.friends).toBe(before.meeting.friends);
    const moved = sessionReducer(held, {
      type: "moveFriend",
      id: held.meeting.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    expectInvalidated(moved.meeting);
    expect(moved.meeting.friends).toHaveLength(before.meeting.friends.length);
    expect(moved.meeting.friends[0]).toMatchObject({ lng: 120, lat: 23 });
  });

  it("rename keeps a finished run fresh", () => {
    const before = meetingReady();
    const next = sessionReducer(before, {
      type: "renameFriend",
      tab: "meeting",
      id: before.meeting.friends[0]!.id,
      name: "阿明",
    });
    expect(next.meeting.friends[0]!.name).toBe("阿明");
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(false);
    expect(next.meeting.pending).toBeNull();
  });

  it("toggleCategory keeps a finished run and marks it stale, but drops an in-flight run", () => {
    let finished = meetingReady();
    finished = sessionReducer(finished, { type: "addFriend", lng: 122, lat: 26 });
    expect(finished.meeting.pending).toEqual({ lng: 122, lat: 26 });
    const toggled = sessionReducer(finished, { type: "toggleCategory", id: "hotpot" });
    expect(toggled.meeting.categories).toEqual(["hotpot"]);
    expect(toggled.meeting.run).toBe(MEETING_RUN);
    expect(toggled.meeting.stale).toBe(true);
    expect(toggled.meeting.error).toBeNull();
    expect(toggled.meeting.pending).toBeNull();
    expect(toggled.fixed).toBe(finished.fixed);

    const inFlight = loaded();
    const toggledInFlight = sessionReducer(inFlight, { type: "toggleCategory", id: "hotpot" });
    expect(toggledInFlight.meeting.categories).toEqual(["hotpot"]);
    expectInvalidated(toggledInFlight.meeting);
    expect(toggledInFlight.meeting.previous).toBeNull();
  });
});

describe("objective comparison", () => {
  it("records the old objective when a fresh run is switched with a summary", () => {
    const before = meetingReady();
    const next = sessionReducer(before, { type: "setObjective", objective: "min_sum", summary: COMPARE });
    expect(before.meeting.objective).toBe("minimax");
    expect(next.meeting.objective).toBe("min_sum");
    expect(next.meeting.previous).toEqual({ objective: "minimax", ...COMPARE });
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(true);
    expect(next.meeting.friends).toBe(before.meeting.friends);
    expect(next.fixed).toBe(before.fixed);

    const started = sessionReducer(next, { type: "runStarted", tab: "meeting", token: 4 });
    expect(started.meeting.previous).toEqual(next.meeting.previous);
    const succeeded = sessionReducer(started, {
      type: "runSucceeded",
      tab: "meeting",
      token: 4,
      run: MEETING_RUN,
    });
    expect(succeeded.meeting.previous).toEqual(next.meeting.previous);
  });

  it("drops the comparison when the run is stale or no summary is given", () => {
    const fresh = meetingReady();
    const stale = sessionReducer(fresh, {
      type: "moveFriend",
      id: fresh.meeting.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    const fromStale = sessionReducer(stale, { type: "setObjective", objective: "min_sum", summary: COMPARE });
    expect(fromStale.meeting.previous).toBeNull();
    expect(fromStale.meeting.run).toBe(MEETING_RUN);
    expect(fromStale.meeting.stale).toBe(true);
    expect(fromStale.meeting.objective).toBe("min_sum");

    const noSummary = sessionReducer(fresh, { type: "setObjective", objective: "min_sum" });
    expect(noSummary.meeting.previous).toBeNull();
    expect(noSummary.meeting.run).toBe(MEETING_RUN);
    expect(noSummary.meeting.stale).toBe(true);

    const noRun = sessionReducer(initialSession<Run>(), {
      type: "setObjective",
      objective: "minimax",
      summary: COMPARE,
    });
    expect(noRun.meeting.previous).toBeNull();
  });

  it("preserves previous across stale category edits and clears it when switching back to previous.objective", () => {
    const fresh = meetingReady();
    const switched = sessionReducer(fresh, {
      type: "setObjective",
      objective: "min_sum",
      summary: COMPARE,
    });
    expect(switched.meeting.run).toBe(MEETING_RUN);
    expect(switched.meeting.stale).toBe(true);
    expect(switched.meeting.previous).toEqual({ objective: "minimax", ...COMPARE });

    const withCat = sessionReducer(switched, { type: "toggleCategory", id: "cafe" });
    expect(withCat.meeting.categories).toEqual(["cafe"]);
    expect(withCat.meeting.run).toBe(MEETING_RUN);
    expect(withCat.meeting.stale).toBe(true);
    expect(withCat.meeting.previous).toEqual({ objective: "minimax", ...COMPARE });

    const switchedBack = sessionReducer(withCat, {
      type: "setObjective",
      objective: "minimax",
      summary: COMPARE,
    });
    expect(switchedBack.meeting.objective).toBe("minimax");
    expect(switchedBack.meeting.run).toBe(MEETING_RUN);
    expect(switchedBack.meeting.stale).toBe(true);
    expect(switchedBack.meeting.previous).toBeNull();
  });

  it("clears the comparison when a meeting point changes", () => {
    const compared = sessionReducer(meetingReady(), {
      type: "setObjective",
      objective: "min_sum",
      summary: COMPARE,
    });

    const moved = sessionReducer(compared, {
      type: "moveFriend",
      id: compared.meeting.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    expect(moved.meeting.previous).toBeNull();
    expect(moved.meeting.friends[0]).toMatchObject({ lng: 120, lat: 23 });

    const held = sessionReducer(compared, { type: "addFriend", lng: 122, lat: 26 });
    expect(held.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(held.meeting.previous).toEqual(compared.meeting.previous);

    const added = sessionReducer(compared, { type: "addFriend", lng: 122, lat: 26, direct: true });
    expect(added.meeting.previous).toBeNull();
  });

  it("ignores a summary when the objective does not change", () => {
    const before = meetingReady();
    expect(sessionReducer(before, { type: "setObjective", objective: "minimax", summary: COMPARE })).toBe(before);
  });

  it("a deferred click does not clear the comparison kept across the next run", () => {
    let s = sessionReducer(meetingReady(), { type: "setObjective", objective: "min_sum", summary: COMPARE });
    s = settle(s, "meeting", 9, MEETING_RUN);
    expect(s.meeting.previous).toEqual({ objective: "minimax", ...COMPARE });
    const held = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    expect(held.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(held.meeting.previous).toEqual(s.meeting.previous);
    expect(held.meeting.friends).toBe(s.meeting.friends);
    expect(held.meeting.run).toBe(MEETING_RUN);
  });
});

describe("place names", () => {
  it("moving the destination keeps its searched name", () => {
    let s = sessionReducer(initialSession<Run>(), {
      type: "fixedClick",
      lng: 121,
      lat: 25,
      name: "台北101",
    });
    s = settle(s, "fixed", 4, FIXED_RUN);
    const moved = sessionReducer(s, { type: "moveFixed", id: DESTINATION_ID, lng: 122, lat: 24 });
    expect(moved.fixed.destination).toEqual({ lng: 122, lat: 24, name: "台北101" });
    expect(moved.fixed.run).toBe(FIXED_RUN);
    expect(moved.fixed.stale).toBe(true);
    expect(moved.fixed.pending).toBeNull();
    expect(moved.meeting).toBe(s.meeting);
  });
});

describe("undo remove", () => {
  it("restores the same friend at its old index on the meeting and fixed tabs", () => {
    let meeting = meetingReady();
    const meetingId = meeting.meeting.friends[1]!.id;
    meeting = sessionReducer(meeting, { type: "renameFriend", tab: "meeting", id: meetingId, name: "阿明" });
    expect(meeting.meeting.stale).toBe(false);
    expect(meeting.meeting.run).toBe(MEETING_RUN);
    const meetingFriend = meeting.meeting.friends[1]!;
    const removedMeeting = sessionReducer(meeting, { type: "removeFriend", tab: "meeting", id: meetingFriend.id });
    expect(removedMeeting.meeting.friends.map((f) => f.id)).toEqual([
      meeting.meeting.friends[0]!.id,
      meeting.meeting.friends[2]!.id,
    ]);
    expect(removedMeeting.meeting.lastRemoved?.friend).toBe(meetingFriend);
    expect(removedMeeting.meeting.lastRemoved?.index).toBe(1);
    expect(removedMeeting.meeting.run).toBe(MEETING_RUN);
    expect(removedMeeting.meeting.stale).toBe(true);
    const restoredMeeting = sessionReducer(removedMeeting, { type: "undoRemove", tab: "meeting" });
    expect(restoredMeeting.meeting.friends[1]).toBe(meetingFriend);
    expect(restoredMeeting.meeting.friends[1]).toMatchObject({
      id: meetingFriend.id,
      name: "阿明",
      color: meetingFriend.color,
      lng: meetingFriend.lng,
      lat: meetingFriend.lat,
    });
    expect(restoredMeeting.meeting.friends.map((f) => f.id)).toEqual(meeting.meeting.friends.map((f) => f.id));
    expect(restoredMeeting.meeting.lastRemoved).toBeNull();
    expect(restoredMeeting.meeting.run).toBe(MEETING_RUN);

    const fixed = fixedReady();
    const fixedFriend = fixed.fixed.friends[1]!;
    expect(fixedFriend.name).toBe("阿華");
    const removedFixed = sessionReducer(fixed, { type: "removeFriend", tab: "fixed", id: fixedFriend.id });
    expect(removedFixed.fixed.lastRemoved?.index).toBe(1);
    const restoredFixed = sessionReducer(removedFixed, { type: "undoRemove", tab: "fixed" });
    expect(restoredFixed.fixed.friends[1]).toBe(fixedFriend);
    expect(restoredFixed.fixed.friends[1]).toMatchObject({
      id: fixedFriend.id,
      name: fixedFriend.name,
      color: fixedFriend.color,
      lng: fixedFriend.lng,
      lat: fixedFriend.lat,
    });
    expect(restoredFixed.fixed.friends[0]).toBe(fixed.fixed.friends[0]);
    expect(restoredFixed.fixed.destination).toBe(fixed.fixed.destination);
    expect(restoredFixed.fixed.lastRemoved).toBeNull();
    expect(restoredFixed.fixed.run).toBe(FIXED_RUN);
    expect(restoredFixed.fixed.stale).toBe(true);
  });

  it("undoRemove and dismissUndo do nothing when there is nothing to restore", () => {
    const s = meetingReady();
    expect(sessionReducer(s, { type: "undoRemove", tab: "meeting" })).toBe(s);
    expect(sessionReducer(s, { type: "undoRemove", tab: "fixed" })).toBe(s);
    expect(sessionReducer(s, { type: "dismissUndo", tab: "meeting" })).toBe(s);
    expect(sessionReducer(s, { type: "removeFriend", tab: "meeting", id: "missing" })).toBe(s);
  });

  it("a later add, remove, solve, or dismiss makes the first undo impossible", () => {
    let s = initialSession<Run>();
    s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.7, lat: 25.2 });
    const [first, second, third] = s.meeting.friends;
    const removedFirst = sessionReducer(s, { type: "removeFriend", tab: "meeting", id: first!.id });
    const added = sessionReducer(removedFirst, { type: "addFriend", lng: 122, lat: 26 });
    expect(added.meeting.lastRemoved).toBeNull();
    expect(sessionReducer(added, { type: "undoRemove", tab: "meeting" })).toBe(added);
    expect(added.meeting.friends.map((f) => f.id)).not.toContain(first!.id);

    const removedSecond = sessionReducer(removedFirst, { type: "removeFriend", tab: "meeting", id: third!.id });
    expect(removedSecond.meeting.lastRemoved?.friend).toBe(third);
    const undoneSecond = sessionReducer(removedSecond, { type: "undoRemove", tab: "meeting" });
    expect(undoneSecond.meeting.friends.map((f) => f.id)).toEqual([second!.id, third!.id]);
    expect(undoneSecond.meeting.friends[1]).toBe(third);

    const solved = sessionReducer(removedFirst, { type: "runStarted", tab: "meeting", token: 5 });
    expect(solved.meeting.lastRemoved).toBeNull();
    expect(sessionReducer(solved, { type: "undoRemove", tab: "meeting" })).toBe(solved);

    const dismissed = sessionReducer(removedFirst, { type: "dismissUndo", tab: "meeting" });
    expect(dismissed.meeting.lastRemoved).toBeNull();
    expect(dismissed.meeting.friends).toBe(removedFirst.meeting.friends);
    expect(sessionReducer(dismissed, { type: "undoRemove", tab: "meeting" })).toBe(dismissed);
  });

  it("keeps the removed friend across a move, a rename, and a pending click", () => {
    const ready = meetingReady();
    const gone = ready.meeting.friends[1]!;
    const removed = sessionReducer(ready, { type: "removeFriend", tab: "meeting", id: gone.id });
    const moved = sessionReducer(removed, {
      type: "moveFriend",
      id: removed.meeting.friends[0]!.id,
      lng: 120,
      lat: 23,
    });
    expect(moved.meeting.lastRemoved?.friend).toBe(gone);
    const renamed = sessionReducer(moved, {
      type: "renameFriend",
      tab: "meeting",
      id: moved.meeting.friends[0]!.id,
      name: "改名",
    });
    expect(renamed.meeting.lastRemoved?.friend).toBe(gone);
    const held = sessionReducer(renamed, { type: "addFriend", lng: 122, lat: 26 });
    expect(held.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(held.meeting.lastRemoved?.friend).toBe(gone);
    const restored = sessionReducer(held, { type: "undoRemove", tab: "meeting" });
    expect(restored.meeting.friends[1]).toBe(gone);
    expect(restored.meeting.pending).toBeNull();
    expect(restored.meeting.friends).toHaveLength(ready.meeting.friends.length);
  });

  it("confirming a new friend replaces the one undo would restore", () => {
    let s = meetingReady();
    const gone = s.meeting.friends[0]!;
    s = sessionReducer(s, { type: "removeFriend", tab: "meeting", id: gone.id });
    s = sessionReducer(s, { type: "addFriend", lng: 122, lat: 26 });
    s = sessionReducer(s, { type: "confirmPending" });
    expect(s.meeting.lastRemoved).toBeNull();
    expect(s.meeting.pending).toBeNull();
    expect(s.meeting.friends.map((f) => f.id)).not.toContain(gone.id);
    expect(s.meeting.friends.at(-1)).toMatchObject({ lng: 122, lat: 26 });
    expect(sessionReducer(s, { type: "undoRemove", tab: "meeting" })).toBe(s);
  });

  it("clears undo only on the tab that added a friend or started a solve", () => {
    let s = fixedReady();
    const gone = s.fixed.friends[0]!;
    s = sessionReducer(s, { type: "removeFriend", tab: "fixed", id: gone.id });
    const addedOnMeeting = sessionReducer(s, { type: "addFriend", lng: 121, lat: 25 });
    expect(addedOnMeeting.fixed.lastRemoved?.friend).toBe(gone);

    const startedMeeting = sessionReducer(s, { type: "runStarted", tab: "meeting", token: 12 });
    expect(startedMeeting.fixed.lastRemoved?.friend).toBe(gone);
    const startedFixed = sessionReducer(startedMeeting, { type: "runStarted", tab: "fixed", token: 13 });
    expect(startedFixed.fixed.lastRemoved).toBeNull();

    const replaced = sessionReducer(s, { type: "fixedClick", lng: 122, lat: 26, direct: true });
    expect(replaced.fixed.lastRemoved).toBeNull();
    expect(replaced.fixed.friends).toHaveLength(s.fixed.friends.length + 1);
  });

  it("keeps undo when a fixed click places the destination", () => {
    let s = fixedReady();
    const gone = s.fixed.friends[0]!;
    s = sessionReducer(s, { type: "removeFriend", tab: "fixed", id: gone.id });
    s = sessionReducer(s, { type: "resetDestination" });
    s = sessionReducer(s, { type: "fixedClick", lng: 122, lat: 24, direct: true });
    expect(s.fixed.destination).toEqual({ lng: 122, lat: 24 });
    expect(s.fixed.lastRemoved?.friend).toBe(gone);
  });

  it("dismissUndo clears only the undo slot on a finished run", () => {
    const ready = meetingReady();
    const removed = sessionReducer(ready, {
      type: "removeFriend",
      tab: "meeting",
      id: ready.meeting.friends[0]!.id,
    });
    const dismissed = sessionReducer(removed, { type: "dismissUndo", tab: "meeting" });
    expect(dismissed.meeting.lastRemoved).toBeNull();
    expect(dismissed.meeting.friends).toBe(removed.meeting.friends);
    expect(dismissed.meeting.run).toBe(MEETING_RUN);
    expect(dismissed.meeting.stale).toBe(true);
    expect(dismissed.fixed).toBe(removed.fixed);
  });
});

function snapOf(id: string, island: number): SnapCheckResult {
  return { id, ok: true, snap_distance_m: 12, snapped_lng: 121.5, snapped_lat: 25, island };
}

function checksFor(points: { id: string; lng: number; lat: number }[], island = 0): Checks {
  return toChecks(
    points,
    points.map((p) => snapOf(p.id, island)),
  );
}

describe("placement checks", () => {
  it("starts with empty checks and checkToken 0", () => {
    const s = initialSession<Run>();
    for (const tab of ["meeting", "fixed"] as const) {
      expect(s[tab].checks).toEqual({});
      expect(s[tab].checkToken).toBe(0);
    }
  });

  it("stores a check only when its token is the one just started", () => {
    const s = sessionReducer(initialSession<Run>(), { type: "addFriend", lng: 121.5, lat: 25 });
    const sent = meetingCheckPoints(s.meeting.friends);
    const checks = checksFor(sent);
    const started = sessionReducer(s, { type: "checkStarted", tab: "meeting", token: 3 });
    expect(started.meeting.checkToken).toBe(3);
    expect(started.meeting.checks).toBe(s.meeting.checks);
    expect(started.fixed).toBe(s.fixed);

    const late = sessionReducer(started, { type: "checkDone", tab: "meeting", token: 2, checks });
    expect(late).toBe(started);

    const done = sessionReducer(started, { type: "checkDone", tab: "meeting", token: 3, checks });
    expect(done.meeting.checks).toEqual(checks);
    expect(done.meeting.checkToken).toBe(3);
    expect(done.fixed).toBe(started.fixed);
  });

  it("merges checks and drops friends that are no longer on the meeting tab", () => {
    let s = initialSession<Run>();
    s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
    const [first, second] = s.meeting.friends;
    const sent = meetingCheckPoints(s.meeting.friends);
    s = sessionReducer(s, { type: "checkStarted", tab: "meeting", token: 1 });
    s = sessionReducer(s, { type: "checkDone", tab: "meeting", token: 1, checks: checksFor(sent) });

    const updated = toChecks([sent[0]!], [snapOf(first!.id, 4)]);
    s = sessionReducer(s, { type: "checkStarted", tab: "meeting", token: 2 });
    s = sessionReducer(s, { type: "checkDone", tab: "meeting", token: 2, checks: updated });
    expect(s.meeting.checks[first!.id]).toEqual(updated[first!.id]);
    expect(s.meeting.checks[second!.id]?.result.island).toBe(0);

    const removed = sessionReducer(s, { type: "removeFriend", tab: "meeting", id: second!.id });
    expect(removed.meeting.checks).toBe(s.meeting.checks);
    expect(removed.meeting.checkToken).toBe(2);

    const stalePayload = checksFor(sent, 7);
    const dropped = sessionReducer(
      sessionReducer(removed, { type: "checkStarted", tab: "meeting", token: 3 }),
      { type: "checkDone", tab: "meeting", token: 3, checks: stalePayload },
    );
    expect(Object.keys(dropped.meeting.checks)).toEqual([first!.id]);
    expect(dropped.meeting.checks[first!.id]).toEqual(stalePayload[first!.id]);
    expect(dropped.fixed.checks).toEqual({});
  });

  it("drops a destination that is no longer placed", () => {
    let fixed = sessionReducer(initialSession<Run>(), { type: "fixedClick", lng: 121.7, lat: 25.2 });
    fixed = sessionReducer(fixed, { type: "fixedClick", lng: 121.5, lat: 25 });
    const friendId = fixed.fixed.friends[0]!.id;
    const fixedChecks = checksFor([
      { id: DESTINATION_ID, lng: 121.7, lat: 25.2 },
      { id: friendId, lng: 121.5, lat: 25 },
    ]);
    fixed = sessionReducer(fixed, { type: "checkStarted", tab: "fixed", token: 4 });
    fixed = sessionReducer(fixed, { type: "checkDone", tab: "fixed", token: 4, checks: fixedChecks });
    const reset = sessionReducer(fixed, { type: "resetDestination" });
    expect(reset.fixed.checks).toBe(fixed.fixed.checks);
    const afterReset = sessionReducer(
      sessionReducer(reset, { type: "checkStarted", tab: "fixed", token: 5 }),
      { type: "checkDone", tab: "fixed", token: 5, checks: fixedChecks },
    );
    expect(Object.keys(afterReset.fixed.checks)).toEqual([friendId]);
  });
});

describe("runStarted", () => {
  it("clears stale, pending, and that tab's undo", () => {
    let meeting = meetingReady();
    const gone = meeting.meeting.friends[0]!;
    meeting = sessionReducer(meeting, { type: "removeFriend", tab: "meeting", id: gone.id });
    meeting = sessionReducer(meeting, { type: "addFriend", lng: 122, lat: 26 });
    expect(meeting.meeting.stale).toBe(true);
    expect(meeting.meeting.pending).toEqual({ lng: 122, lat: 26 });
    expect(meeting.meeting.lastRemoved?.friend).toBe(gone);
    meeting = sessionReducer(meeting, { type: "runStarted", tab: "meeting", token: 8 });
    expect(meeting.meeting.stale).toBe(false);
    expect(meeting.meeting.pending).toBeNull();
    expect(meeting.meeting.lastRemoved).toBeNull();
    expect(meeting.meeting.run).toBeNull();
    expect(meeting.meeting.solving).toBe(true);
    expect(meeting.meeting.token).toBe(8);
    expect(meeting.meeting.friends).toHaveLength(2);

    let fixed = fixedReady();
    fixed = sessionReducer(fixed, { type: "moveFixed", id: fixed.fixed.friends[0]!.id, lng: 120.5, lat: 24.5 });
    fixed = sessionReducer(fixed, { type: "fixedClick", lng: 122, lat: 26 });
    expect(fixed.fixed.stale).toBe(true);
    expect(fixed.fixed.pending).toEqual({ lng: 122, lat: 26 });
    fixed = sessionReducer(fixed, { type: "runStarted", tab: "fixed", token: 10 });
    expect(fixed.fixed.stale).toBe(false);
    expect(fixed.fixed.pending).toBeNull();
    expect(fixed.fixed.run).toBeNull();
    expect(fixed.fixed.lastRemoved).toBeNull();
  });
});

describe("search target placement", () => {
  it("fixedClick as destination replaces an existing destination", () => {
    let s = sessionReducer(initialSession<Run>(), {
      type: "fixedClick",
      lng: 121.5,
      lat: 25,
      name: "台北101",
    });
    s = sessionReducer(s, { type: "fixedClick", lng: 121.6, lat: 25.1, name: "小明" });
    const next = sessionReducer(s, {
      type: "fixedClick",
      lng: 121.7,
      lat: 25.2,
      name: "台北車站",
      direct: true,
      as: "destination",
    });
    expect(next.fixed.destination).toEqual({ lng: 121.7, lat: 25.2, name: "台北車站" });
    expect(next.fixed.friends).toBe(s.fixed.friends);
    expect(next.fixed.notice).toBeNull();
    expect(next.meeting).toBe(s.meeting);
  });

  it("fixedClick as person adds a person when there is no destination", () => {
    const next = sessionReducer(initialSession<Run>(), {
      type: "fixedClick",
      lng: 121.5,
      lat: 25,
      name: "小明",
      direct: true,
      as: "person",
    });
    expect(next.fixed.destination).toBeNull();
    expect(next.fixed.friends).toHaveLength(1);
    expect(next.fixed.friends[0]!.name).toBe("小明");
    expect(next.fixed.notice).toBeNull();
  });

  it("fixedClick as person stops at 20 people", () => {
    let s = initialSession<Run>();
    for (let i = 0; i < 20; i++) {
      s = sessionReducer(s, {
        type: "fixedClick",
        lng: 121 + i * 0.01,
        lat: 25,
        name: `人${i}`,
        direct: true,
        as: "person",
      });
    }
    expect(s.fixed.destination).toBeNull();
    expect(s.fixed.friends).toHaveLength(20);
    const next = sessionReducer(s, {
      type: "fixedClick",
      lng: 130,
      lat: 20,
      name: "多的一位",
      direct: true,
      as: "person",
    });
    expect(next.fixed.notice).toBe("最多 20 位朋友");
    expect(next.fixed.friends).toBe(s.fixed.friends);
    expect(next.fixed.destination).toBeNull();
    expect(next.meeting).toBe(s.meeting);
  });
});

function roomFriend(id: string, slot: number, lng: number, lat: number, name?: string): Friend {
  return { id, slot, name: name ?? `朋友${"ABCDEFGHIJ"[slot]}`, color: "#00E5FF", lng, lat };
}

describe("shared room", () => {
  function entered(): { solo: Friend[]; session: Session<Run> } {
    let s = initialSession<Run>();
    s = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    s = sessionReducer(s, { type: "addFriend", lng: 121.6, lat: 25.1 });
    const solo = s.meeting.friends;
    const shared = [roomFriend("me", 0, 121.5, 25, "小明"), roomFriend("you", 1, 121.6, 25.1, "小華")];
    s = sessionReducer(s, { type: "roomEntered", code: "0042", selfId: "me", friends: shared });
    return { solo, session: s };
  }

  it("replaces the meeting friends and restores them after leaving", () => {
    const { solo, session: s } = entered();
    expect(s.room).toEqual({
      code: "0042",
      selfId: "me",
      soloFriends: solo,
      hostId: "me",
      locationMode: "free",
    });
    expect(s.meeting.friends.map((friend) => friend.name)).toEqual(["小明", "小華"]);
    const left = sessionReducer(s, { type: "roomLeft" });
    expect(left.room.selfId).toBeNull();
    expect(left.room.soloFriends).toBeNull();
    expect(left.meeting.friends).toEqual(solo);
    expect(left.meeting.lastRemoved).toBeNull();
    expect(left.fixed.lastRemoved).toBeNull();
  });

  it("moves, renames, and removes only your own friend", () => {
    const { session: s } = entered();
    expect(sessionReducer(s, { type: "moveFriend", id: "you", lng: 121.2, lat: 24.9 })).toBe(s);
    const moved = sessionReducer(s, { type: "moveFriend", id: "me", lng: 121.2, lat: 24.9 });
    expect(moved.meeting.friends[0]).toMatchObject({ lng: 121.2, lat: 24.9 });
    expect(moved.meeting.friends[1]).toMatchObject({ id: "you", lng: 121.6, lat: 25.1 });

    expect(sessionReducer(s, { type: "renameFriend", tab: "meeting", id: "you", name: "改掉" })).toBe(s);
    expect(sessionReducer(s, { type: "renameFriend", tab: "meeting", id: "me", name: "阿明" }).meeting.friends[0]?.name).toBe(
      "阿明",
    );

    expect(sessionReducer(s, { type: "removeFriend", tab: "meeting", id: "you" })).toBe(s);
    expect(sessionReducer(s, { type: "removeFriend", tab: "meeting", id: "me" })).toBe(s);
    const added = sessionReducer(s, { type: "addFriend", lng: 121.8, lat: 25.2, direct: true });
    expect(added.meeting.friends).toHaveLength(2);
    expect(added.meeting.friends[0]).toMatchObject({ id: "me", lng: 121.8, lat: 25.2 });
    expect(added.meeting.notice).toBeNull();
  });

  it("keeps your pin when someone else moves, and marks a finished search stale", () => {
    let { session: s } = entered();
    s = settle(s, "meeting", 4, MEETING_RUN);
    s = sessionReducer(s, { type: "moveFriend", id: "me", lng: 121.2, lat: 24.9 });
    const incoming = [roomFriend("me", 0, 121.5, 25, "舊名字"), roomFriend("you", 1, 121.7, 25.2, "小華")];
    const next = sessionReducer(s, { type: "roomFriends", friends: incoming });
    expect(next.meeting.friends[0]).toMatchObject({ name: "小明", lng: 121.2, lat: 24.9 });
    expect(next.meeting.friends[1]).toMatchObject({ lng: 121.7, lat: 25.2 });
    expect(next.meeting.run).toBe(MEETING_RUN);
    expect(next.meeting.stale).toBe(true);
    expect(sessionReducer(next, { type: "roomFriends", friends: incoming })).toBe(next);
  });

  it("restores the single-player friends when your pin disappears", () => {
    const { solo, session: s } = entered();
    const left = sessionReducer(s, { type: "roomFriends", friends: [roomFriend("you", 1, 121.6, 25.1, "小華")] });
    expect(left.room.selfId).toBeNull();
    expect(left.meeting.friends).toEqual(solo);
  });

  it("leaves the single-player meeting flow alone when not in a room", () => {
    const s = initialSession<Run>();
    expect(sessionReducer(s, { type: "roomFriends", friends: [] })).toBe(s);
    expect(sessionReducer(s, { type: "roomLeft" })).toBe(s);
    const added = sessionReducer(s, { type: "addFriend", lng: 121.5, lat: 25 });
    expect(added.meeting.friends).toHaveLength(1);
    expect(added.meeting.notice).toBeNull();
  });

  it("still places a fixed destination while a meeting room is open", () => {
    const { session: s } = entered();
    const next = sessionReducer(s, { type: "fixedClick", lng: 121.7, lat: 25.2 });
    expect(next.fixed.destination).toEqual({ lng: 121.7, lat: 25.2 });
    expect(next.meeting.friends).toBe(s.meeting.friends);
    expect(next.room).toBe(s.room);
  });

  it("applies peer and echoed self travel-mode switches in roomFriends", () => {
    let { session: s } = entered();
    s = settle(s, "meeting", 4, MEETING_RUN);

    const peerScooter = [
      roomFriend("me", 0, 121.5, 25, "小明"),
      { ...roomFriend("you", 1, 121.6, 25.1, "小華"), mode: "scooter" as const },
    ];
    const afterPeer = sessionReducer(s, { type: "roomFriends", friends: peerScooter });
    expect(afterPeer).not.toBe(s);
    expect(afterPeer.meeting.friends[1]?.mode).toBe("scooter");
    expect(afterPeer.meeting.run).toBe(MEETING_RUN);
    expect(afterPeer.meeting.stale).toBe(true);

    // Repeating the same scooter mode is a no-op
    expect(sessionReducer(afterPeer, { type: "roomFriends", friends: peerScooter })).toBe(afterPeer);

    // Switching peer back to explicit car is applied, then implicit undefined matches car
    const peerCar = [
      roomFriend("me", 0, 121.5, 25, "小明"),
      { ...roomFriend("you", 1, 121.6, 25.1, "小華"), mode: "car" as const },
    ];
    const afterPeerCar = sessionReducer(afterPeer, { type: "roomFriends", friends: peerCar });
    expect(afterPeerCar).not.toBe(afterPeer);
    expect(afterPeerCar.meeting.friends[1]?.mode).toBe("car");
    const peerDefault = [
      roomFriend("me", 0, 121.5, 25, "小明"),
      roomFriend("you", 1, 121.6, 25.1, "小華"),
    ];
    expect(sessionReducer(afterPeerCar, { type: "roomFriends", friends: peerDefault })).toBe(afterPeerCar);

    // Echoed self mode switch keeps local name/position and updates mode
    const moved = sessionReducer(s, { type: "moveFriend", id: "me", lng: 121.2, lat: 24.9 });
    const selfScooter = [
      { ...roomFriend("me", 0, 121.5, 25, "舊名字"), mode: "scooter" as const },
      roomFriend("you", 1, 121.6, 25.1, "小華"),
    ];
    const afterSelf = sessionReducer(moved, { type: "roomFriends", friends: selfScooter });
    expect(afterSelf).not.toBe(moved);
    expect(afterSelf.meeting.friends[0]).toMatchObject({
      id: "me",
      name: "小明",
      lng: 121.2,
      lat: 24.9,
      mode: "scooter",
    });
    expect(afterSelf.meeting.run).toBe(MEETING_RUN);
    expect(afterSelf.meeting.stale).toBe(true);
  });

  it("applies peer and echoed self placement flips in roomFriends", () => {
    let { session: s } = entered();
    s = settle(s, "meeting", 4, MEETING_RUN);

    // Default placed (undefined) matches explicit placed: true
    const explicitPlaced = [
      { ...roomFriend("me", 0, 121.5, 25, "小明"), placed: true },
      { ...roomFriend("you", 1, 121.6, 25.1, "小華"), placed: true },
    ];
    expect(sessionReducer(s, { type: "roomFriends", friends: explicitPlaced })).toBe(s);

    // Peer unplaced drops placed count below 2 and invalidates the run
    const peerUnplaced = [
      roomFriend("me", 0, 121.5, 25, "小明"),
      { ...roomFriend("you", 1, 121.6, 25.1, "小華"), placed: false },
    ];
    const afterPeerUnplaced = sessionReducer(s, { type: "roomFriends", friends: peerUnplaced });
    expect(afterPeerUnplaced).not.toBe(s);
    expect(afterPeerUnplaced.meeting.friends[1]?.placed).toBe(false);
    expectInvalidated(afterPeerUnplaced.meeting);

    // Peer re-placed is applied
    const afterPeerReplaced = sessionReducer(afterPeerUnplaced, { type: "roomFriends", friends: explicitPlaced });
    expect(afterPeerReplaced).not.toBe(afterPeerUnplaced);
    expect(afterPeerReplaced.meeting.friends[1]?.placed).toBe(true);

    // Echoed self unplaced flip is applied and keeps local name/position
    const moved = sessionReducer(s, { type: "moveFriend", id: "me", lng: 121.2, lat: 24.9 });
    const selfUnplaced = [
      { ...roomFriend("me", 0, 121.5, 25, "舊名字"), placed: false },
      roomFriend("you", 1, 121.6, 25.1, "小華"),
    ];
    const afterSelfUnplaced = sessionReducer(moved, { type: "roomFriends", friends: selfUnplaced });
    expect(afterSelfUnplaced).not.toBe(moved);
    expect(afterSelfUnplaced.meeting.friends[0]).toMatchObject({
      id: "me",
      name: "小明",
      lng: 121.2,
      lat: 24.9,
      placed: false,
    });
    expectInvalidated(afterSelfUnplaced.meeting);

    // Echoed self re-placed flip is applied
    const selfReplaced = [
      { ...roomFriend("me", 0, 121.5, 25, "舊名字"), placed: true },
      roomFriend("you", 1, 121.6, 25.1, "小華"),
    ];
    const afterSelfReplaced = sessionReducer(afterSelfUnplaced, { type: "roomFriends", friends: selfReplaced });
    expect(afterSelfReplaced).not.toBe(afterSelfUnplaced);
    expect(afterSelfReplaced.meeting.friends[0]).toMatchObject({
      id: "me",
      name: "小明",
      lng: 121.2,
      lat: 24.9,
      placed: true,
    });
  });
});

describe("loadDemo", () => {
  it("replaces previous friends and categories instead of stacking to six", () => {
    const first = sessionReducer(initialSession<Run>(), {
      type: "loadDemo",
      friends: [
        { name: "臺北車站", lng: 121.51747, lat: 25.04624 },
        { name: "板橋車站", lng: 121.4625, lat: 25.0139 },
        { name: "松山站", lng: 121.57747, lat: 25.05007 },
      ],
      categories: ["hotpot"],
    });
    expect(first.meeting.friends.map((f) => f.name)).toEqual(["臺北車站", "板橋車站", "松山站"]);
    expect(first.meeting.categories).toEqual(["hotpot"]);

    const solved = settle(first, "meeting", 1, MEETING_RUN);
    const second = sessionReducer(solved, {
      type: "loadDemo",
      friends: [
        { name: "高雄車站", lng: 120.30265, lat: 22.63934 },
        { name: "駁二藝術特區", lng: 120.2816, lat: 22.62 },
        { name: "巨蛋站", lng: 120.30326, lat: 22.66562 },
      ],
      categories: ["yakiniku"],
    });
    expect(second.mode).toBe("meeting");
    expect(second.meeting.friends).toHaveLength(3);
    expect(second.meeting.friends.map((f) => f.name)).toEqual(["高雄車站", "駁二藝術特區", "巨蛋站"]);
    expect(second.meeting.categories).toEqual(["yakiniku"]);
    expect(second.meeting.run).toBeNull();
    expect(second.meeting.stale).toBe(false);
  });
});
