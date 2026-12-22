// Keep in step with floorUptime in functions/src/badge-svg.ts, so a badge and a
// status page never print different numbers for the same check.

/** Uptime rounded DOWN to two decimals. Null when there is no usable value. */
export function floorUptime(pct: number | null | undefined): number | null {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0) return null;
  if (pct >= 100) return 100;
  // The nudge absorbs floating point error (99.99 stored as 99.98999...). It is
  // far below 1 ms of downtime in 30 days, and the cap keeps it from reaching 100.
  return Math.min(9999, Math.floor(pct * 100 + 1e-7)) / 100;
}

/** "99.99%", "100%" only for a true 100, null when unknown. */
export function formatUptimePercent(pct: number | null | undefined): string | null {
  const floored = floorUptime(pct);
  if (floored === null) return null;
  return floored === 100 ? '100%' : `${floored.toFixed(2)}%`;
}

/** One heartbeat day. The fields are left out when nothing was measured. */
export interface MeasuredDay {
  upMs?: number | null;
  downMs?: number | null;
}

const measuredMs = (ms: number | null | undefined) =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;

/** Time up / (time up + confirmed downtime) over the days, in percent. Null when nothing was measured. */
export function timeWeightedUptime(days: readonly MeasuredDay[]): number | null {
  let up = 0;
  let down = 0;
  for (const day of days) {
    up += measuredMs(day.upMs);
    down += measuredMs(day.downMs);
  }
  return up + down > 0 ? (100 * up) / (up + down) : null;
}

/** The period the backend's own uptime number covers. */
export const BACKEND_UPTIME_DAYS = 30;

/**
 * Uptime for the window a viewer picked. The backend's 30-day number only
 * stands in for a 30-day window, so it never appears under another label.
 */
export function windowUptime(
  days: readonly MeasuredDay[],
  windowDays: number,
  backendUptime: number | null | undefined,
): number | null {
  return timeWeightedUptime(days) ?? (windowDays === BACKEND_UPTIME_DAYS ? backendUptime ?? null : null);
}
