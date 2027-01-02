import { describe, expect, it } from "vitest";
import type { FriendResult, SolveOk } from "../types/api";
import {
  allDriveTimesSummary,
  cleanNotes,
  driveTimeText,
  effectiveDurationS,
  farthestFriend,
  rankFriends,
  snapNote,
  sortLegsByTravelTime,
  totalDurationSeconds,
  travelImbalanceHint,
} from "./resultView";

function friend(
  over: Pick<FriendResult, "friend_id" | "name" | "color" | "distance_m" | "snap_distance_m" | "mode">,
): FriendResult {
  return {
    snapped_lon: 121,
    snapped_lat: 25,
    path: [],
    visited_nodes: 0,
    explored_edges: 0,
    execution_time_ms: 0,
    ...over,
  };
}

function solve(friends: FriendResult[]): SolveOk {
  return {
    status: "ok",
    run_id: "run-1",
    objective: "min_sum",
    region_bbox: [120, 24, 122, 26],
    meeting: { node_id: 1, lon: 121, lat: 25, county: null, district: null },
    total_distance_m: 0,
    max_distance_m: 0,
    tie_note: "",
    friends,
    nearby_places: [],
    notes: [],
  };
}

describe("driveTimeText", () => {
  it("says under a minute when the estimate rounds to 0", () => {
    expect(driveTimeText(0)).toBe("不到 1 分鐘");
    expect(driveTimeText(300)).toBe("不到 1 分鐘");
  });

  it("states minutes under 60, then hours, omitting a zero remainder", () => {
    expect(driveTimeText(20_000)).toBe("約 30 分鐘");
    expect(driveTimeText(40_000)).toBe("約 1 小時");
    expect(driveTimeText(46_000)).toBe("約 1 小時 9 分鐘");
    expect(driveTimeText(60_000)).toBe("約 1 小時 30 分鐘");
    expect(driveTimeText(80_000)).toBe("約 2 小時");
    expect(driveTimeText(100_000)).toBe("約 2 小時 30 分鐘");
  });
});

describe("snapNote", () => {
  it("is quiet at or under 50 m and otherwise names the rounded offset", () => {
    expect(snapNote(50)).toBeNull();
    expect(snapNote(4)).toBeNull();
    expect(snapNote(50.4)).toBe("從 50 公尺外最近的道路算起");
    expect(snapNote(51)).toBe("從 51 公尺外最近的道路算起");
    expect(snapNote(51.6)).toBe("從 52 公尺外最近的道路算起");
  });
});

describe("rankFriends", () => {
  it("sorts by road distance, keeps tie order, and marks every friend who shares the max", () => {
    const result = solve([
      friend({ friend_id: "a", name: "遠", color: "#111111", distance_m: 5000, snap_distance_m: 10 }),
      friend({ friend_id: "b", name: "近", color: "#222222", distance_m: 1000, snap_distance_m: 80 }),
      friend({ friend_id: "c", name: "同樣遠", color: "#333333", distance_m: 5000, snap_distance_m: 51 }),
      friend({ friend_id: "d", name: "中", color: "#444444", distance_m: 2000, snap_distance_m: 4 }),
      friend({ friend_id: "e", name: "另一個中", color: "#555555", distance_m: 2000, snap_distance_m: 50 }),
    ]);

    expect(rankFriends(result)).toEqual([
      {
        friend_id: "b",
        name: "近",
        color: "#222222",
        mode: "car",
        distance_m: 1000,
        distanceText: "1.00 公里",
        driveText: "約 2 分鐘",
        snapNote: "從 80 公尺外最近的道路算起",
        farthest: false,
      },
      {
        friend_id: "d",
        name: "中",
        color: "#444444",
        mode: "car",
        distance_m: 2000,
        distanceText: "2.00 公里",
        driveText: "約 3 分鐘",
        snapNote: null,
        farthest: false,
      },
      {
        friend_id: "e",
        name: "另一個中",
        color: "#555555",
        mode: "car",
        distance_m: 2000,
        distanceText: "2.00 公里",
        driveText: "約 3 分鐘",
        snapNote: null,
        farthest: false,
      },
      {
        friend_id: "a",
        name: "遠",
        color: "#111111",
        mode: "car",
        distance_m: 5000,
        distanceText: "5.00 公里",
        driveText: "約 8 分鐘",
        snapNote: null,
        farthest: true,
      },
      {
        friend_id: "c",
        name: "同樣遠",
        color: "#333333",
        mode: "car",
        distance_m: 5000,
        distanceText: "5.00 公里",
        driveText: "約 8 分鐘",
        snapNote: "從 51 公尺外最近的道路算起",
        farthest: true,
      },
    ]);
  });

  it("marks nobody farthest when there is only one friend", () => {
    const result = solve([
      friend({ friend_id: "only", name: "一人", color: "#abcdef", distance_m: 8000, snap_distance_m: 12 }),
    ]);

    expect(rankFriends(result)).toEqual([
      {
        friend_id: "only",
        name: "一人",
        color: "#abcdef",
        mode: "car",
        distance_m: 8000,
        distanceText: "8.00 公里",
        driveText: "約 12 分鐘",
        snapNote: null,
        farthest: false,
      },
    ]);
  });
});

describe("farthestFriend", () => {
  it("is null with fewer than two friends", () => {
    expect(farthestFriend(solve([]))).toBeNull();
    expect(
      farthestFriend(
        solve([friend({ friend_id: "only", name: "一人", color: "#abcdef", distance_m: 8000, snap_distance_m: 0 })]),
      ),
    ).toBeNull();
  });

  it("is the last after ranking, and the first friend when several share that distance", () => {
    const unique = solve([
      friend({ friend_id: "near", name: "近", color: "#111111", distance_m: 1000, snap_distance_m: 0 }),
      friend({ friend_id: "far", name: "遠", color: "#222222", distance_m: 4000, snap_distance_m: 0 }),
      friend({ friend_id: "mid", name: "中", color: "#333333", distance_m: 2000, snap_distance_m: 0 }),
    ]);
    expect(farthestFriend(unique)?.friend_id).toBe("far");

    const tied = solve([
      friend({ friend_id: "a", name: "遠", color: "#111111", distance_m: 5000, snap_distance_m: 10 }),
      friend({ friend_id: "b", name: "近", color: "#222222", distance_m: 1000, snap_distance_m: 0 }),
      friend({ friend_id: "c", name: "同樣遠", color: "#333333", distance_m: 5000, snap_distance_m: 51 }),
    ]);
    expect(farthestFriend(tied)).toEqual({
      friend_id: "a",
      name: "遠",
      color: "#111111",
      mode: "car",
      distance_m: 5000,
      distanceText: "5.00 公里",
      driveText: "約 8 分鐘",
      snapNote: null,
      farthest: true,
    });
  });

  it("estimates scooter travel time using 30 km/h", () => {
    expect(driveTimeText(15_000, "scooter")).toBe("約 30 分鐘");
    const result = solve([
      friend({ friend_id: "a", name: "機車", color: "#111111", mode: "scooter", distance_m: 15_000, snap_distance_m: 0 }),
    ]);
    expect(rankFriends(result)[0]?.driveText).toBe("約 30 分鐘");
    expect(rankFriends(result)[0]?.mode).toBe("scooter");
  });

  it("ranks and marks farthest by duration_s when all friends have real durations", () => {
    const scooter = {
      ...friend({ friend_id: "s", name: "機車", color: "#111111", mode: "scooter", distance_m: 5_000, snap_distance_m: 0 }),
      duration_s: 900,
    };
    const car = {
      ...friend({ friend_id: "c", name: "汽車", color: "#222222", mode: "car", distance_m: 12_000, snap_distance_m: 0 }),
      duration_s: 600,
    };
    const ranked = rankFriends(solve([scooter, car]));
    expect(ranked.map((f) => f.friend_id)).toEqual(["c", "s"]);
    expect(ranked[0]?.driveText).toBe("約 10 分鐘");
    expect(ranked[0]?.farthest).toBe(false);
    expect(ranked[1]?.driveText).toBe("約 15 分鐘");
    expect(ranked[1]?.farthest).toBe(true);
    expect(farthestFriend(solve([scooter, car]))?.friend_id).toBe("s");
  });

  it("uses real duration_s for travelImbalanceHint when available", () => {
    const fastLong = {
      ...friend({ friend_id: "c", name: "汽車", color: "#111111", mode: "car", distance_m: 12_000, snap_distance_m: 0 }),
      duration_s: 300,
    };
    const slowShort = {
      ...friend({ friend_id: "s", name: "機車", color: "#222222", mode: "scooter", distance_m: 4_000, snap_distance_m: 0 }),
      duration_s: 1200,
    };
    const hint = travelImbalanceHint(solve([fastLong, slowShort]), "min_sum");
    expect(hint).toContain("機車");
    expect(hint).toContain("約 20 分鐘");
  });
});

describe("travelImbalanceHint", () => {
  it("suggests minimax when the farthest is more than three times the nearest distance", () => {
    const result = solve([
      friend({ friend_id: "a", name: "台北", color: "#0", distance_m: 10_000, snap_distance_m: 0 }),
      friend({ friend_id: "b", name: "台中", color: "#1", distance_m: 12_000, snap_distance_m: 0 }),
      friend({ friend_id: "c", name: "高雄", color: "#2", distance_m: 35_000, snap_distance_m: 0 }),
    ]);
    const hint = travelImbalanceHint(result, "min_sum");
    expect(hint).toContain("高雄");
    expect(hint).toContain("公平");
  });

  it("is null on minimax or balanced groups", () => {
    const balanced = solve([
      friend({ friend_id: "a", name: "A", color: "#0", distance_m: 10_000, snap_distance_m: 0 }),
      friend({ friend_id: "b", name: "B", color: "#1", distance_m: 11_000, snap_distance_m: 0 }),
    ]);
    expect(travelImbalanceHint(balanced, "min_sum")).toBeNull();
    expect(travelImbalanceHint(balanced, "minimax")).toBeNull();
  });
});

describe("allDriveTimesSummary", () => {
  it("lists every friend with a drive-time estimate", () => {
    const result = solve([
      friend({ friend_id: "a", name: "A", color: "#0", distance_m: 20_000, snap_distance_m: 0 }),
      friend({ friend_id: "b", name: "B", color: "#1", distance_m: 40_000, snap_distance_m: 0 }),
    ]);
    expect(allDriveTimesSummary(result)).toBe("A 約 30 分鐘、B 約 1 小時");
  });
});

describe("cleanNotes", () => {
  it("drops turn limits, rewrites the search area, trims one period, and keeps the first of each duplicate", () => {
    expect(cleanNotes(["未考慮轉彎限制", "結果只限分析區域內", "未考慮轉彎限制。", "x。", "x"])).toEqual([
      "只搜尋這幾個點周圍的道路",
      "x",
    ]);
  });
});

describe("effectiveDurationS", () => {
  it("uses finite duration_s and otherwise falls back to mode speed", () => {
    expect(effectiveDurationS(420, 20_000, "car")).toBe(420);
    expect(effectiveDurationS(null, 20_000, "car")).toBe(1800);
    expect(effectiveDurationS(Number.NaN, 15_000, "scooter")).toBe(1800);
  });
});

describe("sortLegsByTravelTime", () => {
  it("sorts by duration_s when all legs have it, else by distance_m without mutating input", () => {
    const withDurs = [
      { id: "slow", distance_m: 1_000, duration_s: 900 },
      { id: "fast", distance_m: 5_000, duration_s: 300 },
    ];
    expect(sortLegsByTravelTime(withDurs).map((l) => l.id)).toEqual(["fast", "slow"]);
    expect(withDurs.map((l) => l.id)).toEqual(["slow", "fast"]);

    const partialDurs = [
      { id: "far", distance_m: 5_000, duration_s: 300 },
      { id: "near", distance_m: 1_000, duration_s: undefined },
    ];
    expect(sortLegsByTravelTime(partialDurs).map((l) => l.id)).toEqual(["near", "far"]);
  });
});

describe("totalDurationSeconds", () => {
  it("prefers finite total_duration_s, else sums when all friends have finite durations, else null", () => {
    const withTotal = solve([
      { ...friend({ friend_id: "a", name: "A", color: "#0", distance_m: 1000, snap_distance_m: 0 }), duration_s: 300 },
      { ...friend({ friend_id: "b", name: "B", color: "#1", distance_m: 2000, snap_distance_m: 0 }), duration_s: 600 },
    ]);
    withTotal.total_duration_s = 960;
    expect(totalDurationSeconds(withTotal)).toBe(960);

    const summed = solve([
      { ...friend({ friend_id: "a", name: "A", color: "#0", distance_m: 1000, snap_distance_m: 0 }), duration_s: 300 },
      { ...friend({ friend_id: "b", name: "B", color: "#1", distance_m: 2000, snap_distance_m: 0 }), duration_s: 600 },
    ]);
    summed.total_duration_s = null;
    expect(totalDurationSeconds(summed)).toBe(900);

    const partial = solve([
      { ...friend({ friend_id: "a", name: "A", color: "#0", distance_m: 1000, snap_distance_m: 0 }), duration_s: 300 },
      friend({ friend_id: "b", name: "B", color: "#1", distance_m: 2000, snap_distance_m: 0 }),
    ]);
    expect(totalDurationSeconds(partial)).toBeNull();

    const none = solve([
      friend({ friend_id: "a", name: "A", color: "#0", distance_m: 1000, snap_distance_m: 0 }),
      friend({ friend_id: "b", name: "B", color: "#1", distance_m: 2000, snap_distance_m: 0 }),
    ]);
    expect(totalDurationSeconds(none)).toBeNull();
  });
});
