import { formatLocation } from "../components/format";
import {
  googleMapsDirectionsUrl,
  googleMapsPlaceUrl,
  type GoogleMapsDirectionsOptions,
} from "../components/nearbyPlaces";

export interface SelectedPoint {
  lat: number;
  lon: number;
  county: string | null;
  district: string | null;
  /** Road at the selected 路口, when the graph has a name for it. */
  road?: string | null;
  /** Shop name when the pin sits on a real shop. */
  name?: string | null;
  /** Optional verified Google Maps place_id (never an OSM id). */
  googlePlaceId?: string | null;
}

/** 縣市, 區, and the road name. `href` opens store info (`/maps/search/`); `directionsHref` starts navigation (`/maps/dir/`). */
export function selectedPointLabel(
  point: SelectedPoint,
  options?: GoogleMapsDirectionsOptions,
): {
  text: string;
  href: string;
  directionsHref: string;
  lon: number;
  lat: number;
} {
  const where = formatLocation(point.county, point.district);
  const road = point.road?.trim();
  const place = road ? `${where} ${road}` : where;
  const name = point.name?.trim();
  return {
    text: name ? `${name} ${place}` : place,
    href: googleMapsPlaceUrl(point),
    directionsHref: googleMapsDirectionsUrl(point, options),
    lon: point.lon,
    lat: point.lat,
  };
}
