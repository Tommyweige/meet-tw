// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { GEOLOCATION_MESSAGES, GEOLOCATION_OPTIONS, locateUserPosition } from "./locateUserPosition";

function mockGeolocation(getCurrentPosition: Geolocation["getCurrentPosition"]) {
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: { getCurrentPosition },
  });
}

describe("locateUserPosition", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: undefined,
    });
  });

  it("reports unsupported when navigator.geolocation is unavailable", () => {
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: undefined,
    });
    const onStatus = vi.fn();
    const onLocate = vi.fn();

    locateUserPosition({ onStatus, onLocate });

    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith(GEOLOCATION_MESSAGES.unsupported);
    expect(onLocate).not.toHaveBeenCalled();
  });

  it("reports locating status and forwards coords with standard options", () => {
    const getCurrentPosition = vi.fn<Geolocation["getCurrentPosition"]>((success) => {
      success({ coords: { longitude: 121.5654, latitude: 25.033 } } as GeolocationPosition);
    });
    mockGeolocation(getCurrentPosition);
    const onStatus = vi.fn();
    const onLocate = vi.fn();

    locateUserPosition({ onStatus, onLocate });

    expect(onStatus).toHaveBeenCalledWith(GEOLOCATION_MESSAGES.locating);
    expect(getCurrentPosition).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      GEOLOCATION_OPTIONS,
    );
    expect(onLocate).toHaveBeenCalledWith(121.5654, 25.033);
  });

  it.each([
    { code: 1, expected: GEOLOCATION_MESSAGES.permissionDenied },
    { code: 3, expected: GEOLOCATION_MESSAGES.timeout },
    { code: 2, expected: GEOLOCATION_MESSAGES.unavailable },
  ])("maps geolocation error code $code to the localized status message", ({ code, expected }) => {
    const getCurrentPosition = vi.fn<Geolocation["getCurrentPosition"]>((_success, error) => {
      error?.({
        code,
        PERMISSION_DENIED: 1,
        POSITION_UNAVAILABLE: 2,
        TIMEOUT: 3,
        message: "geo error",
      } as GeolocationPositionError);
    });
    mockGeolocation(getCurrentPosition);
    const onStatus = vi.fn();
    const onLocate = vi.fn();

    locateUserPosition({ onStatus, onLocate });

    expect(onStatus).toHaveBeenNthCalledWith(1, GEOLOCATION_MESSAGES.locating);
    expect(onStatus).toHaveBeenNthCalledWith(2, expected);
    expect(onLocate).not.toHaveBeenCalled();
  });
});
