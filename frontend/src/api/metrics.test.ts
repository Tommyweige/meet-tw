import { afterEach, describe, expect, it, vi } from "vitest";
import { METRICS_EVENT_URL, classifyFunnelMode, trackFunnelEvent } from "./metrics";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("classifyFunnelMode", () => {
  it("classifies car, scooter, mixed, and empty mode lists", () => {
    expect(classifyFunnelMode(["car", "car"])).toBe("car");
    expect(classifyFunnelMode(["scooter", "scooter"])).toBe("scooter");
    expect(classifyFunnelMode(["car", "scooter"])).toBe("mixed");
    expect(classifyFunnelMode([])).toBe("car");
  });
});

describe("trackFunnelEvent", () => {
  it("sends minimal JSON payload via navigator.sendBeacon when available", async () => {
    const sendBeacon = vi.fn<(url: string, data: Blob) => boolean>(() => true);
    const fetchMock = vi.fn();
    vi.stubGlobal("navigator", { sendBeacon });
    vi.stubGlobal("fetch", fetchMock);

    // Runtime extra fields must not leak into the transmitted payload.
    trackFunnelEvent({
      event: "shop_select",
      mode: "mixed",
      room: true,
      shopName: "7-ELEVEN",
      lat: 25.03,
    } as never);

    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [url, blob] = sendBeacon.mock.calls[0]!;
    expect(url).toBe(METRICS_EVENT_URL);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("application/json");
    expect(JSON.parse(await blob.text())).toEqual({
      event: "shop_select",
      mode: "mixed",
      room: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to keepalive fetch when sendBeacon returns false or throws", () => {
    const sendBeacon = vi.fn(() => false);
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal("navigator", { sendBeacon });
    vi.stubGlobal("fetch", fetchMock);

    trackFunnelEvent({ event: "maps_open", mode: "scooter", room: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(METRICS_EVENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "maps_open", mode: "scooter", room: false }),
      keepalive: true,
    });

    sendBeacon.mockImplementationOnce(() => {
      throw new Error("beacon blocked");
    });
    trackFunnelEvent({ event: "share_copy", mode: "car", room: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never throws when offline or when fetch rejects", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("fetch", fetchMock);

    expect(() => {
      trackFunnelEvent({ event: "solve_ok", mode: "car", room: false });
    }).not.toThrow();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("drops invalid event, mode, or non-boolean room values without sending", () => {
    const sendBeacon = vi.fn(() => true);
    const fetchMock = vi.fn();
    vi.stubGlobal("navigator", { sendBeacon });
    vi.stubGlobal("fetch", fetchMock);

    trackFunnelEvent({ event: "invalid", mode: "car", room: false } as never);
    trackFunnelEvent({ event: "share_copy", mode: "train", room: false } as never);
    trackFunnelEvent({ event: "share_copy", mode: "car", room: "true" } as never);

    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
