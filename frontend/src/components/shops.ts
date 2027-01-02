import type { FairShop, SolveOk } from "../types/api";
import { formatKm, formatLocation } from "./format";
import {
  googleMapsDirectionsUrl,
  googleMapsPlaceUrl,
  type GoogleMapsDirectionsOptions,
} from "./nearbyPlaces";
import { travelTimeText } from "./resultView";

/** The shop to draw. An unknown id falls back to the fairest one. */
export function selectedShop(shops: readonly FairShop[], placeId: string | null): FairShop | null {
  if (shops.length === 0) return null;
  return shops.find((shop) => shop.place_id === placeId) ?? shops[0] ?? null;
}

/**
 * Point the meeting pin and each friend's route at one shop.
 * Search stats (visited nodes, time) stay on the original friend rows.
 */
export function applySelectedShop(result: SolveOk, placeId: string | null): SolveOk {
  const shops = result.shops ?? [];
  const shop = selectedShop(shops, placeId);
  if (shop === null) return result;
  const legs = new Map(shop.friends.map((leg) => [leg.friend_id, leg]));
  const first = shops[0];
  return {
    ...result,
    meeting: {
      ...result.meeting,
      name: shop.name,
      lon: shop.lon,
      lat: shop.lat,
      county: shop.county,
      district: shop.district,
      road: first !== undefined && shop.place_id === first.place_id ? result.meeting.road : null,
      google_place_id: shop.google_place_id ?? null,
    },
    total_distance_m: shop.total_distance_m,
    max_distance_m: shop.max_distance_m,
    total_duration_s: shop.total_duration_s ?? null,
    max_duration_s: shop.max_duration_s ?? null,
    friends: result.friends.map((friend) => {
      const leg = legs.get(friend.friend_id);
      if (leg === undefined) return friend;
      return {
        ...friend,
        name: leg.name,
        distance_m: leg.distance_m,
        duration_s: leg.duration_s ?? null,
        path: leg.path,
      };
    }),
  };
}

/** Text for a LINE group: shop, each friend's drive time & distance, plus separate navigate and store-info links. */
export function shopShareText(
  shop: FairShop,
  googlePlaceId?: string | null,
  options?: GoogleMapsDirectionsOptions,
): string {
  const where = formatLocation(shop.county, shop.district);
  const kind = where === "無法判斷縣市" ? shop.category : `${shop.category}，${where}`;
  const legs = shop.friends
    .map(
      (leg) =>
        `${leg.name} ${travelTimeText(leg.duration_s, leg.distance_m)}（${formatKm(leg.distance_m)}）`,
    )
    .join("、");
  const place = { ...shop, googlePlaceId };
  return (
    `${shop.name}（${kind}）\n${legs}\n` +
    `導航：${googleMapsDirectionsUrl(place, options)}\n` +
    `店家資訊：${googleMapsPlaceUrl(place)}`
  );
}
