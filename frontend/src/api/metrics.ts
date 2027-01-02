export type FunnelEventName = "solve_ok" | "shop_select" | "maps_open" | "share_copy";
export type FunnelMode = "car" | "scooter" | "mixed";

export interface FunnelEventPayload {
  event: FunnelEventName;
  mode: FunnelMode;
  room: boolean;
}

export const METRICS_EVENT_URL = "/api/metrics/event";

const ALLOWED_EVENTS = new Set<string>(["solve_ok", "shop_select", "maps_open", "share_copy"]);
const ALLOWED_MODES = new Set<string>(["car", "scooter", "mixed"]);

/** Derive aggregate mode (`car` | `scooter` | `mixed`) from friend travel modes. */
export function classifyFunnelMode(modes: ReadonlyArray<string | undefined>): FunnelMode {
  let hasCar = false;
  let hasScooter = false;
  for (const mode of modes) {
    if (mode === "scooter") hasScooter = true;
    else hasCar = true;
  }
  if (hasCar && hasScooter) return "mixed";
  if (hasScooter) return "scooter";
  return "car";
}

/**
 * Fire-and-forget anonymous funnel event beacon.
 * Never throws and never blocks user actions, even when offline or when sendBeacon fails.
 */
export function trackFunnelEvent(payload: FunnelEventPayload): void {
  try {
    if (
      !ALLOWED_EVENTS.has(payload.event) ||
      !ALLOWED_MODES.has(payload.mode) ||
      typeof payload.room !== "boolean"
    ) {
      return;
    }
    const body = JSON.stringify({
      event: payload.event,
      mode: payload.mode,
      room: payload.room,
    });
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      try {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon(METRICS_EVENT_URL, blob)) return;
      } catch {
        // Fall through to keepalive fetch when sendBeacon throws.
      }
    }
    if (typeof fetch === "function") {
      void fetch(METRICS_EVENT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => undefined);
    }
  } catch {
    // Analytics must never interrupt user flows.
  }
}
