// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FairShop, MetroRoute } from "../types/api";
import { findNearestMrt, MAX_WALK_MRT_M, POPULAR_MRT_STATIONS } from "./metroNearby";
import PlaceSearch from "./PlaceSearch";
import ShopList from "./ShopList";

afterEach(cleanup);

vi.mock("../api/client", () => ({
  getApi: () => Promise.resolve({ suggest: vi.fn().mockResolvedValue([]), geocode: vi.fn().mockResolvedValue([]) }),
}));

const SAMPLE_ROUTES: MetroRoute[] = [
  {
    id: "TRTC-BR",
    system: "臺北捷運",
    line_id: "BR",
    name: "文湖線",
    color: "#b57a25",
    paths: [],
    stations: [{ name: "忠孝復興", lon: 121.54377, lat: 25.04154 }],
  },
  {
    id: "TRTC-BL",
    system: "臺北捷運",
    line_id: "BL",
    name: "板南線",
    color: "#0a59ae",
    paths: [],
    stations: [
      { name: "臺北車站", lon: 121.51747, lat: 25.04624 },
      { name: "西門", lon: 121.50861, lat: 25.04271 },
    ],
  },
  {
    id: "KRTC-R",
    system: "高雄捷運",
    line_id: "R",
    name: "紅線",
    color: "#e30964",
    paths: [],
    stations: [{ name: "左營", lon: 120.30902, lat: 22.68817 }],
  },
];

describe("findNearestMrt", () => {
  it("returns the nearest station with rounded distance and walking minutes within 1500m", () => {
    // About 320m north of 忠孝復興 (lat +0.00288 ≈ 320m)
    const result = findNearestMrt(121.54377, 25.04442, SAMPLE_ROUTES);
    expect(result).not.toBeNull();
    expect(result?.stationName).toBe("忠孝復興");
    expect(result?.lineId).toBe("TRTC-BR");
    expect(result?.color).toBe("#b57a25");
    expect(result?.distanceM).toBeGreaterThanOrEqual(310);
    expect(result?.distanceM).toBeLessThanOrEqual(330);
    expect(result?.walkingMinutes).toBe(4);
    expect(result?.label).toBe("距忠孝復興約 320m・步行 4 分");
  });

  it("enforces at least 1 minute walking time when very close to a station", () => {
    const result = findNearestMrt(121.54377, 25.04154, SAMPLE_ROUTES);
    expect(result).not.toBeNull();
    expect(result?.distanceM).toBe(0);
    expect(result?.walkingMinutes).toBe(1);
    expect(result?.label).toBe("距忠孝復興約 0m・步行 1 分");
  });

  it("formats distances >= 1000m in kilometers and omits stations beyond 1500m", () => {
    // About 1200m north of 左營 (lat +0.0108 ≈ 1200m)
    const farWalkable = findNearestMrt(120.30902, 22.69897, SAMPLE_ROUTES);
    expect(farWalkable).not.toBeNull();
    expect(farWalkable?.stationName).toBe("左營");
    expect(farWalkable?.walkingMinutes).toBe(15);
    expect(farWalkable?.label).toBe("距左營約 1.2km・步行 15 分");

    // About 1600m north of 左營 (lat +0.0144 ≈ 1601m)
    expect(MAX_WALK_MRT_M).toBe(1500);
    const tooFar = findNearestMrt(120.30902, 22.70257, SAMPLE_ROUTES);
    expect(tooFar).toBeNull();
  });

  it("returns null when routes are empty or omit usable station coordinates", () => {
    expect(findNearestMrt(121.54377, 25.04154, [])).toBeNull();
    expect(
      findNearestMrt(121.54377, 25.04154, [
        {
          id: "TRTC-BL",
          system: "臺北捷運",
          line_id: "BL",
          name: "板南線",
          color: "#0a59ae",
          paths: [],
          stations: [
            { name: " ", lon: 121.54377, lat: 25.04154 },
            { name: "壞掉", lon: Number.NaN, lat: 25.04154 },
          ],
        },
      ]),
    ).toBeNull();
  });
});

describe("POPULAR_MRT_STATIONS", () => {
  it("covers Taipei, New Taipei, Taichung, and Kaohsiung with unique station entries", () => {
    const cities = new Set(POPULAR_MRT_STATIONS.map((s) => s.city));
    expect(cities).toEqual(new Set(["臺北", "新北", "臺中", "高雄"]));
    const keys = POPULAR_MRT_STATIONS.map((s) => `${s.city}:${s.name}`);
    expect(new Set(keys).size).toBe(POPULAR_MRT_STATIONS.length);
    for (const station of POPULAR_MRT_STATIONS) {
      expect(station.lon).toBeGreaterThanOrEqual(120.0);
      expect(station.lon).toBeLessThanOrEqual(122.1);
      expect(station.lat).toBeGreaterThanOrEqual(22.4);
      expect(station.lat).toBeLessThanOrEqual(25.3);
      expect(station.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });
});

function makeShop(id: string, name: string, lon: number, lat: number): FairShop {
  return {
    place_id: id,
    name,
    category: "餐廳",
    lon,
    lat,
    county: "臺北市",
    district: "大安區",
    total_distance_m: 1000,
    max_distance_m: 600,
    friends: [],
  };
}

describe("ShopList nearest-MRT badge", () => {
  it("renders the badge for shops within 1500m and omits it for distant shops", () => {
    const nearShop = makeShop("near", "近捷運好店", 121.54377, 25.04442);
    const farShop = makeShop("far", "遠離捷運店", 121.6, 25.1);
    render(
      createElement(ShopList, {
        shops: [nearShop, farShop],
        selectedId: "near",
        objective: "min_sum",
        metroRoutes: SAMPLE_ROUTES,
        onSelect: () => {},
      }),
    );

    const nearBtn = screen.getByRole("button", { name: /近捷運好店/ });
    const farBtn = screen.getByRole("button", { name: /遠離捷運店/ });
    expect(nearBtn.textContent).toContain("距忠孝復興約 320m・步行 4 分");
    expect(farBtn.textContent).not.toContain("步行");
  });

  it("omits MRT badges when metroRoutes prop is not provided", () => {
    const nearShop = makeShop("near", "近捷運好店", 121.54377, 25.04442);
    render(
      createElement(ShopList, {
        shops: [nearShop],
        selectedId: "near",
        objective: "min_sum",
        onSelect: () => {},
      }),
    );

    const nearBtn = screen.getByRole("button", { name: /近捷運好店/ });
    expect(nearBtn.textContent).not.toContain("距忠孝復興");
  });
});

describe("PlaceSearch popular MRT quick-picks", () => {
  it("shows quick-picks when focused and empty, hides when typing, and picks in one tap", async () => {
    const onPick = vi.fn();
    const user = userEvent.setup();
    render(
      createElement(PlaceSearch, {
        mode: "meeting",
        points: { hasDestination: false, friendCount: 0 },
        onPick,
      }),
    );

    expect(screen.queryByRole("group", { name: "熱門捷運站" })).toBeNull();

    const input = screen.getByRole("combobox", { name: "搜尋地點或地址" });
    await user.click(input);

    const group = screen.getByRole("group", { name: "熱門捷運站" });
    expect(within(group).getByRole("button", { name: "板橋" })).toBeTruthy();
    expect(within(group).getByRole("button", { name: "高鐵臺中" })).toBeTruthy();
    expect(within(group).getByRole("button", { name: "左營" })).toBeTruthy();

    await user.type(input, "咖啡");
    expect(screen.queryByRole("group", { name: "熱門捷運站" })).toBeNull();

    await user.clear(input);
    const groupAgain = screen.getByRole("group", { name: "熱門捷運站" });
    await user.click(within(groupAgain).getByRole("button", { name: "忠孝復興" }));

    expect(onPick).toHaveBeenCalledWith(121.54377, 25.04154, "忠孝復興站", "friend");
  });
});
