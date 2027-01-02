// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FriendResult, SolveOk } from "../types/api";
import ResultPanel from "./ResultPanel";

function makeFriend(overrides: Partial<FriendResult> & Pick<FriendResult, "friend_id" | "name">): FriendResult {
  return {
    color: "#1a73e8",
    mode: "car",
    snapped_lon: 121.52,
    snapped_lat: 25.04,
    snap_distance_m: 10,
    distance_m: 3000,
    path: [],
    visited_nodes: 0,
    explored_edges: 0,
    execution_time_ms: 0,
    ...overrides,
  };
}

function makeResult(overrides: Partial<SolveOk> = {}): SolveOk {
  return {
    status: "ok",
    run_id: "run-1",
    objective: "minimax",
    region_bbox: [121.4, 24.9, 121.7, 25.2],
    meeting: {
      node_id: 1,
      lon: 121.53,
      lat: 25.04,
      county: "台北市",
      district: "大安區",
      name: "範例咖啡",
    },
    total_distance_m: 6000,
    max_distance_m: 4000,
    tie_note: "",
    friends: [
      makeFriend({ friend_id: "a", name: "小明", distance_m: 2000, duration_s: 300 }),
      makeFriend({ friend_id: "b", name: "小華", distance_m: 4000, duration_s: 600 }),
    ],
    nearby_places: [],
    notes: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("ResultPanel hero KPI", () => {
  it("displays 總車程 XX 分鐘 alongside 最遠 when durations are present", () => {
    const result = makeResult({ total_duration_s: 900, max_duration_s: 600 });
    render(<ResultPanel result={result} objective="minimax" />);

    const summary = document.querySelector(".result-hero__summary");
    expect(summary?.textContent).toContain("總車程 15 分鐘");
    expect(summary?.textContent).toContain("最遠開車約 10 分鐘");
    expect(summary?.textContent).toContain("總距離 6.00 公里");
  });

  it("omits 總車程 when durations are missing", () => {
    const result = makeResult({
      total_duration_s: null,
      max_duration_s: null,
      friends: [
        makeFriend({ friend_id: "a", name: "小明", distance_m: 2000 }),
        makeFriend({ friend_id: "b", name: "小華", distance_m: 4000 }),
      ],
    });
    render(<ResultPanel result={result} objective="minimax" />);

    const summary = document.querySelector(".result-hero__summary");
    expect(summary?.textContent).not.toContain("總車程");
    expect(summary?.textContent).toContain("最遠開車");
    expect(summary?.textContent).toContain("總距離 6.00 公里");
  });
});

describe("ResultPanel objective toggle", () => {
  it("shows a one-tap 公平 / 省時 toggle with no explanation prose for 3+ friends and calls onObjective", async () => {
    const user = userEvent.setup();
    const onObjective = vi.fn();
    const threeFriends = makeResult({
      friends: [
        makeFriend({ friend_id: "a", name: "小明", distance_m: 2000, duration_s: 300 }),
        makeFriend({ friend_id: "b", name: "小華", distance_m: 4000, duration_s: 600 }),
        makeFriend({ friend_id: "c", name: "小美", distance_m: 3000, duration_s: 450 }),
      ],
    });
    render(<ResultPanel result={threeFriends} objective="minimax" onObjective={onObjective} />);

    const group = screen.getByRole("radiogroup", { name: "集合點目標" });
    const fair = screen.getByRole("radio", { name: "公平" });
    const fast = screen.getByRole("radio", { name: "省時" });
    expect(group.textContent).toBe("公平省時");
    expect(fair.getAttribute("aria-checked")).toBe("true");
    expect(fast.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector(".objective-callout")).toBeNull();

    await user.click(fair);
    expect(onObjective).not.toHaveBeenCalled();

    await user.click(fast);
    expect(onObjective).toHaveBeenCalledTimes(1);
    expect(onObjective).toHaveBeenCalledWith("min_sum");
  });

  it("hides the toggle for fixed destination, fewer than 3 friends, or missing onObjective", () => {
    const onObjective = vi.fn();
    const threeFriends = makeResult({
      friends: [
        makeFriend({ friend_id: "a", name: "小明", distance_m: 2000 }),
        makeFriend({ friend_id: "b", name: "小華", distance_m: 4000 }),
        makeFriend({ friend_id: "c", name: "小美", distance_m: 3000 }),
      ],
    });
    const { rerender } = render(
      <ResultPanel result={threeFriends} title="目的地" objective="minimax" onObjective={onObjective} />,
    );
    expect(screen.queryByRole("radiogroup", { name: "集合點目標" })).toBeNull();

    rerender(
      <ResultPanel result={makeResult()} objective="minimax" onObjective={onObjective} />,
    );
    expect(screen.queryByRole("radiogroup", { name: "集合點目標" })).toBeNull();

    rerender(
      <ResultPanel
        result={makeResult({ friends: [makeFriend({ friend_id: "only", name: "一人" })] })}
        objective="minimax"
        onObjective={onObjective}
      />,
    );
    expect(screen.queryByRole("radiogroup", { name: "集合點目標" })).toBeNull();

    rerender(<ResultPanel result={threeFriends} objective="minimax" />);
    expect(screen.queryByRole("radiogroup", { name: "集合點目標" })).toBeNull();
  });

  it("disables the toggle buttons while solving", () => {
    const onObjective = vi.fn();
    const threeFriends = makeResult({
      friends: [
        makeFriend({ friend_id: "a", name: "小明", distance_m: 2000 }),
        makeFriend({ friend_id: "b", name: "小華", distance_m: 4000 }),
        makeFriend({ friend_id: "c", name: "小美", distance_m: 3000 }),
      ],
    });
    render(<ResultPanel result={threeFriends} objective="minimax" onObjective={onObjective} solving />);

    expect((screen.getByRole("radio", { name: "公平" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("radio", { name: "省時" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("ResultPanel navigation handoff", () => {
  it("points hero Google 地圖導航 link to /maps/dir/ and adds avoid=highways for scooter riders", () => {
    const { rerender } = render(<ResultPanel result={makeResult()} objective="minimax" />);
    const carNav = screen.getByRole("link", { name: "Google 地圖導航" });
    expect(carNav.getAttribute("href")).toContain("https://www.google.com/maps/dir/");
    expect(carNav.getAttribute("href")).not.toContain("avoid=highways");

    const scooterResult = makeResult({
      friends: [
        makeFriend({ friend_id: "a", name: "小明", mode: "scooter", distance_m: 2000 }),
        makeFriend({ friend_id: "b", name: "小華", mode: "car", distance_m: 4000 }),
      ],
    });
    rerender(<ResultPanel result={scooterResult} objective="minimax" />);
    const mixedNav = screen.getByRole("link", { name: "Google 地圖導航" });
    expect(mixedNav.getAttribute("href")).toContain("https://www.google.com/maps/dir/");
    expect(mixedNav.getAttribute("href")).toContain("avoid=highways");
  });
});
