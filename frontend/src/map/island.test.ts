import { describe, expect, it } from "vitest";
import { onTaiwanIsland } from "./island";

/** Shoreline extremes and inland cities, which stay selectable. */
const ON_ISLAND: Array<[string, number, number]> = [
  ["富貴角", 121.5369, 25.2995],
  ["鵝鑾鼻", 120.8528, 21.9022],
  ["國聖港", 120.0358, 23.1008],
  ["三貂角", 122.0061, 25.0099],
  ["台北車站", 121.517, 25.0478],
  ["台中", 120.647, 24.147],
  ["高雄", 120.302, 22.627],
  ["花蓮", 121.605, 23.977],
  ["日月潭", 120.915, 23.857],
  ["漁人碼頭", 121.4105, 25.1825],
  ["高美濕地木棧道入口", 120.5499, 24.3125],
  ["高雄西子灣海岸", 120.2645, 22.6248],
  ["七星潭邊", 121.6285, 24.0277],
  ["蘇澳港邊", 121.8632, 24.5955],
];

/**
 * Ocean inside the old bounding box, plus Penghu, Kinmen, Matsu, outlying
 * islands and the mainland. None of these can be selected.
 */
const OFF_ISLAND: Array<[string, number, number]> = [
  ["台中外海", 120.35, 24.25],
  ["西部海峽", 120.2, 24.5],
  ["西南海面", 120.05, 22.8],
  ["西北海面", 120.5, 25.15],
  ["太平洋", 121.9, 23.5],
  ["澎湖馬公", 119.566, 23.569],
  ["金門", 118.317, 24.449],
  ["馬祖南竿", 119.95, 26.16],
  ["東引", 120.49, 26.37],
  ["綠島", 121.48, 22.66],
  ["蘭嶼", 121.55, 22.05],
  ["小琉球", 120.37, 22.34],
  ["廈門", 118.089, 24.479],
  ["平潭", 119.79, 25.5],
];

describe("onTaiwanIsland", () => {
  it.each(ON_ISLAND)("includes %s", (_name, lng, lat) => {
    expect(onTaiwanIsland(lng, lat)).toBe(true);
  });

  it.each(OFF_ISLAND)("excludes %s", (_name, lng, lat) => {
    expect(onTaiwanIsland(lng, lat)).toBe(false);
  });
});
