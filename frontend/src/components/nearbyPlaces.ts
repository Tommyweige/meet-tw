import type { NearbyPlace } from "../types/api";

/** 附近地點 from nearest to farthest. Equal distances keep their original order. */
export function placesNearestFirst(places: readonly NearbyPlace[]): NearbyPlace[] {
  return places
    .map((place, index) => ({ place, index }))
    .sort((a, b) => a.place.distance_m - b.place.distance_m || a.index - b.index)
    .map((row) => row.place);
}

const SYNTHETIC_PLACE_NAMES = new Set(["目的地", "我的位置"]);

function foldTai(value: string): string {
  return value.replace(/台/g, "臺");
}

export interface GoogleMapsPlaceInput {
  name?: string | null;
  lat: number;
  lon: number;
  county?: string | null;
  district?: string | null;
  googlePlaceId?: string | null;
}

export interface GoogleMapsDirectionsOptions {
  avoidHighways?: boolean;
  travelMode?: "driving" | "walking";
}

function verifiedPlaceQuery(place: GoogleMapsPlaceInput): { query: string; placeId: string } | null {
  const googlePlaceId = place.googlePlaceId?.trim();
  const trimmedName = place.name?.trim() ?? "";
  if (!googlePlaceId || !trimmedName || SYNTHETIC_PLACE_NAMES.has(trimmedName)) {
    return null;
  }
  const context = [place.county?.trim(), place.district?.trim()].filter(Boolean).join("");
  const query =
    context && !foldTai(trimmedName).includes(foldTai(context)) ? `${trimmedName} ${context}` : trimmedName;
  return { query, placeId: googlePlaceId };
}

/**
 * Google Maps search URL for viewing a place's info, hours, and ratings.
 * Always pins exact `latitude,longitude` unless a verified `googlePlaceId` is present,
 * so chain stores (e.g. 7-ELEVEN / 全家) never expand into a district-wide keyword search.
 */
export function googleMapsPlaceUrl(place: GoogleMapsPlaceInput): string {
  const verified = verifiedPlaceQuery(place);
  if (verified) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(verified.query)}&query_place_id=${encodeURIComponent(verified.placeId)}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lon}`;
}

/**
 * Google Maps directions URL (`/maps/dir/?api=1`) for turn-by-turn navigation handoff.
 * Uses `destination_place_id` only when a verified `googlePlaceId` and non-synthetic name exist,
 * and appends `&avoid=highways` when `avoidHighways` is true (e.g. scooter mode).
 */
export function googleMapsDirectionsUrl(
  place: GoogleMapsPlaceInput,
  options?: GoogleMapsDirectionsOptions,
): string {
  const travelMode = options?.travelMode ?? "driving";
  const verified = verifiedPlaceQuery(place);
  const destinationParams = verified
    ? `destination=${encodeURIComponent(verified.query)}&destination_place_id=${encodeURIComponent(verified.placeId)}`
    : `destination=${place.lat},${place.lon}`;
  const avoidParam = options?.avoidHighways ? "&avoid=highways" : "";
  return `https://www.google.com/maps/dir/?api=1&${destinationParams}&travelmode=${travelMode}${avoidParam}`;
}
