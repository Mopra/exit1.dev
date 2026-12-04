// Time window for GET /v1/public/checks/:id/history.
//
// check_history_new is partitioned by day and its partitions are too small for
// clustering to prune, so a query costs by the days in its window no matter how
// few rows come back. Dry runs of this route's query on 2026-12-04:
//   no lower bound 3.1 GB, 90 days 1.5 GB, 60 days 1.3 GB, 7 days 175 MB
// (about 25 MB a day for recent days). A request with no `from` used to read
// every partition. The window is therefore always bounded:
//
// - no `from`: the HISTORY_DEFAULT_WINDOW_DAYS before `to`
// - `from` older than the plan's retention: moved up to the retention boundary
// - `to` minus `from` longer than HISTORY_MAX_WINDOW_DAYS: `from` is moved up
//   so the window ends at `to` and spans the maximum
//
// A too-old `from` is never an error. The response meta carries the window
// that was actually searched plus `windowClamped`, so a caller that asked for
// more can tell and page back with an earlier `to`.

import type { RateLimitTier } from "./public-api-rate-limits";

const DAY_MS = 24 * 60 * 60 * 1000;

export const HISTORY_DEFAULT_WINDOW_DAYS = 7;
export const HISTORY_MAX_WINDOW_DAYS = 90;
export const HISTORY_SEARCH_MAX_LENGTH = 200;

// Daily budget per user, in day partitions scanned (a 7 day window costs 7).
// A plain "latest entries" call uses the default window and costs 7. Free must
// fit what its key quota already promises, 500 calls a day, which also covers
// a script polling every 5 minutes (288 a day): 500 * 7 = 3500. The paid tiers
// step up from there to Pro's 1,000 default calls.
// Worst case per user per day at about 25 MB a partition: Free 87 GB, Indie
// 105 GB, Nano 140 GB, Pro 175 GB. Before the window was bounded a Free key's
// 500 calls a day could each read 3.1 GB.
export const HISTORY_SCAN_DAYS_PER_USER_DAILY: Record<RateLimitTier, number> = {
  free: 3500,
  indie: 4200,
  nano: 5600,
  pro: 7000,
};

export type HistoryWindow =
  | { from: number; to: number; days: number; clamped: boolean }
  | { error: string };

export function resolveHistoryWindow(input: {
  from?: number;
  to?: number;
  /** Plan retention in days. Null when the plan is not known: no retention clamp, the span cap still applies. */
  retentionDays: number | null;
  now: number;
}): HistoryWindow {
  const { now } = input;
  const retentionDays =
    input.retentionDays === null
      ? null
      : Number.isFinite(input.retentionDays) && input.retentionDays > 0 ? input.retentionDays : 60;
  const floor = retentionDays === null ? null : now - retentionDays * DAY_MS;

  const to = input.to !== undefined ? Math.min(input.to, now) : now;
  if (floor !== null && to <= floor) {
    return { error: `to is older than your plan's history retention (${retentionDays} days)` };
  }

  let from = input.from !== undefined ? input.from : to - HISTORY_DEFAULT_WINDOW_DAYS * DAY_MS;
  if (from > to) {
    return { error: 'from must be earlier than to' };
  }
  // Older than the plan keeps, or a longer span than one request may cover:
  // start later instead of failing, so "everything you have" style calls keep
  // working on every plan. `clamped` tells the caller the window was cut.
  let clamped = false;
  if (floor !== null && from < floor) {
    from = floor;
    clamped = true;
  }
  const spanFloor = to - HISTORY_MAX_WINDOW_DAYS * DAY_MS;
  if (from < spanFloor) {
    from = spanFloor;
    clamped = true;
  }

  const days = Math.max(1, Math.ceil((to - from) / DAY_MS));
  return { from, to, days, clamped };
}
