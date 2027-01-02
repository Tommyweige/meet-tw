export const GEOLOCATION_OPTIONS: PositionOptions = {
  enableHighAccuracy: false,
  timeout: 10_000,
};

export const GEOLOCATION_MESSAGES = {
  unsupported: "這台裝置不支援定位，請改用搜尋或直接點地圖",
  locating: "正在取得你的位置…",
  permissionDenied: "無法取得位置，請允許瀏覽器定位權限，或改用搜尋／點地圖",
  timeout: "定位逾時，請再試一次或改用搜尋／點地圖",
  unavailable: "目前無法定位，請改用搜尋或直接點地圖",
} as const;

export function geolocationErrorMessage(
  err: Pick<GeolocationPositionError, "code" | "PERMISSION_DENIED" | "TIMEOUT">,
): string {
  if (err.code === err.PERMISSION_DENIED) return GEOLOCATION_MESSAGES.permissionDenied;
  if (err.code === err.TIMEOUT) return GEOLOCATION_MESSAGES.timeout;
  return GEOLOCATION_MESSAGES.unavailable;
}

export interface LocateUserPositionOptions {
  onStatus: (message: string) => void;
  onLocate: (lng: number, lat: number) => void;
}

export function locateUserPosition({ onStatus, onLocate }: LocateUserPositionOptions): void {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    onStatus(GEOLOCATION_MESSAGES.unsupported);
    return;
  }
  onStatus(GEOLOCATION_MESSAGES.locating);
  navigator.geolocation.getCurrentPosition(
    (pos) => onLocate(pos.coords.longitude, pos.coords.latitude),
    (err) => onStatus(geolocationErrorMessage(err)),
    GEOLOCATION_OPTIONS,
  );
}
