import { describe, expect, it } from "vitest";
import type { FairShop, SolveOk } from "../types/api";
import { SHOP_CATEGORIES } from "./shopCategories";
import { applySelectedShop, selectedShop, shopShareText } from "./shops";

const HOTPOT: FairShop = {
  place_id: "hot",
  name: "紅鍋",
  category: "火鍋",
  lon: 121.55,
  lat: 25.04,
  county: "臺北市",
  district: "信義區",
  total_distance_m: 3000,
  max_distance_m: 2000,
  friends: [
    { friend_id: "a", name: "A", distance_m: 1000, path: [[121.5, 25.03], [121.55, 25.04]] },
    { friend_id: "b", name: "B", distance_m: 2000, path: [[121.51, 25.04], [121.55, 25.04]] },
  ],
};

const CAFE: FairShop = {
  ...HOTPOT,
  place_id: "cafe",
  name: "近的咖啡",
  category: "咖啡廳",
  lon: 121.56,
  lat: 25.05,
  total_distance_m: 9000,
  max_distance_m: 5000,
  friends: [
    { friend_id: "a", name: "A", distance_m: 4000, path: [[121.5, 25.03], [121.56, 25.05]] },
    { friend_id: "b", name: "B", distance_m: 5000, path: [[121.51, 25.04], [121.56, 25.05]] },
  ],
};

function result(): SolveOk {
  return {
    status: "ok",
    run_id: "run-1",
    objective: "min_sum",
    region_bbox: [121, 24, 122, 26],
    meeting: { node_id: 1, lon: 121.2, lat: 25.2, county: "舊", district: "區", road: "信義路", name: "紅鍋" },
    total_distance_m: 3000,
    max_distance_m: 2000,
    tie_note: "",
    friends: [
      {
        friend_id: "a",
        name: "A",
        color: "#4285F4",
        snapped_lon: 121.5,
        snapped_lat: 25.03,
        snap_distance_m: 1,
        distance_m: 1000,
        path: [[121.5, 25.03], [121.55, 25.04]],
        visited_nodes: 4,
        explored_edges: 5,
        execution_time_ms: 2,
      },
      {
        friend_id: "b",
        name: "B",
        color: "#DB4437",
        snapped_lon: 121.51,
        snapped_lat: 25.04,
        snap_distance_m: 1,
        distance_m: 2000,
        path: [[121.51, 25.04], [121.55, 25.04]],
        visited_nodes: 6,
        explored_edges: 7,
        execution_time_ms: 3,
      },
    ],
    nearby_places: [],
    shops: [HOTPOT, CAFE],
    notes: [],
  };
}

describe("shop categories", () => {
  it("lists the five kinds in the same order as the backend table", () => {
    expect(SHOP_CATEGORIES.map((cat) => cat.id)).toEqual([
      "hotpot",
      "yakiniku",
      "cafe",
      "convenience",
      "restaurant",
    ]);
    expect(SHOP_CATEGORIES.map((cat) => cat.label)).toEqual(["火鍋", "燒肉", "咖啡廳", "便利商店", "餐廳"]);
  });
});

describe("applySelectedShop", () => {
  it("draws the fairest shop until another is chosen", () => {
    const drawn = applySelectedShop(result(), null);
    expect(drawn.meeting.name).toBe("紅鍋");
    expect(drawn.meeting.road).toBe("信義路");
    expect(drawn.friends.map((friend) => friend.distance_m)).toEqual([1000, 2000]);
    expect(drawn.friends[0]?.visited_nodes).toBe(4);
  });

  it("switches routes to the tapped shop and drops the previous road name", () => {
    const drawn = applySelectedShop(result(), "cafe");
    expect(drawn.meeting).toMatchObject({ name: "近的咖啡", lon: 121.56, lat: 25.05, road: null });
    expect(drawn.total_distance_m).toBe(9000);
    expect(drawn.friends[1]?.path).toEqual([[121.51, 25.04], [121.56, 25.05]]);
    expect(drawn.friends[1]?.visited_nodes).toBe(6);
  });

  it("leaves an intersection result alone", () => {
    const plain = result();
    plain.shops = [];
    expect(applySelectedShop(plain, null)).toBe(plain);
  });

  it("atomically copies shop and leg duration_s values and clears stale durations", () => {
    const base = result();
    base.total_duration_s = 300;
    base.max_duration_s = 180;
    base.friends[0]!.duration_s = 120;
    base.friends[1]!.duration_s = 180;
    const withDur: FairShop = {
      ...HOTPOT,
      total_duration_s: 300,
      max_duration_s: 180,
      friends: [
        { ...HOTPOT.friends[0]!, duration_s: 120 },
        { ...HOTPOT.friends[1]!, duration_s: 180 },
      ],
    };
    const secondWithDur: FairShop = {
      ...CAFE,
      total_duration_s: 1500,
      max_duration_s: 900,
      friends: [
        { ...CAFE.friends[0]!, duration_s: 600 },
        { ...CAFE.friends[1]!, duration_s: 900 },
      ],
    };
    base.shops = [withDur, secondWithDur];

    const switched = applySelectedShop(base, "cafe");
    expect(switched.total_duration_s).toBe(1500);
    expect(switched.max_duration_s).toBe(900);
    expect(switched.friends.map((f) => f.duration_s)).toEqual([600, 900]);

    // Switching to a shop without duration_s must clear stale values rather than keeping shop #1's.
    base.shops = [withDur, CAFE];
    const cleared = applySelectedShop(base, "cafe");
    expect(cleared.total_duration_s).toBeNull();
    expect(cleared.max_duration_s).toBeNull();
    expect(cleared.friends.map((f) => f.duration_s)).toEqual([null, null]);
  });
});

describe("selectedShop", () => {
  it("falls back to the first shop when the id is from another run", () => {
    expect(selectedShop([HOTPOT, CAFE], "missing")?.place_id).toBe("hot");
  });
});

describe("shopShareText", () => {
  it("names the shop, each friend's road distance, and separate navigate and info Google Maps links", () => {
    const text = shopShareText(HOTPOT);
    expect(text).toBe(
      "紅鍋（火鍋，臺北市 信義區）\n" +
        "A 約 2 分鐘（1.00 公里）、B 約 3 分鐘（2.00 公里）\n" +
        "導航：https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving\n" +
        "店家資訊：https://www.google.com/maps/search/?api=1&query=25.04,121.55",
    );
    expect(text).not.toContain("query_place_id");
    expect(text).not.toContain("destination_place_id");
  });

  it("prefers real leg duration_s over distance-based estimate when present", () => {
    const shopWithDuration: FairShop = {
      ...HOTPOT,
      friends: [
        { ...HOTPOT.friends[0]!, duration_s: 600 },
        { ...HOTPOT.friends[1]!, duration_s: 1200 },
      ],
    };
    expect(shopShareText(shopWithDuration)).toBe(
      "紅鍋（火鍋，臺北市 信義區）\n" +
        "A 約 10 分鐘（1.00 公里）、B 約 20 分鐘（2.00 公里）\n" +
        "導航：https://www.google.com/maps/dir/?api=1&destination=25.04,121.55&travelmode=driving\n" +
        "店家資訊：https://www.google.com/maps/search/?api=1&query=25.04,121.55",
    );
  });

  it("adds avoid=highways for scooter directions and includes place_id when verified", () => {
    expect(shopShareText(HOTPOT, "ChIJ123", { avoidHighways: true })).toBe(
      "紅鍋（火鍋，臺北市 信義區）\n" +
        "A 約 2 分鐘（1.00 公里）、B 約 3 分鐘（2.00 公里）\n" +
        `導航：https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent("紅鍋 臺北市信義區")}&destination_place_id=ChIJ123&travelmode=driving&avoid=highways\n` +
        `店家資訊：https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("紅鍋 臺北市信義區")}&query_place_id=ChIJ123`,
    );
  });
});
