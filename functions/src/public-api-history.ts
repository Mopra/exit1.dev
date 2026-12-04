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
// - `to` minus `from` longer than HISTORY_MAX_WINDOW_DAYS: refused, so a caller
//   pages through long spans in slices and is never silently short of rows

import type { RateLimitTier } from "./public-api-rate-limits";

const DAY_MS = 24 * 60 * 60 * 1000;

export const HISTORY_DEFAULT_WINDOW_DAYS = 7;
export const HISTORY_MAX_WINDOW_DAYS = 90;
export const HISTORY_SEARCH_MAX_LENGTH = 200;

// Daily budget per user, in day partitions scanned (a 7 day window costs 7).
// Worst case per user per day at about 25 MB a partition: Free 17 GB, Indie
// 52 GB, Nano 87 GB, Pro 175 GB. Before this, a Free key's 500 calls a day
// could each read 3.1 GB. A plain "latest entries" call uses the default
// window and costs 7, so Free still gets 100 of those a day and Pro 1,000.
export const HISTORY_SCAN_DAYS_PER_USER_DAILY: Record<RateLimitTier, number> = {
  free: 700,
  indie: 2100,
  nano: 3500,
  pro: 7000,
};

export type HistoryWindow =
  | { from: number; to: number; days: number }
  | { error: string };

export function resolveHistoryWindow(input: {
  from?: number;
  to?: number;
  retentionDays: number;
  now: number;
}): HistoryWindow {
  const { now } = input;
  const retentionDays = Number.isFinite(input.retentionDays) && input.retentionDays > 0 ? input.retentionDays : 60;
  const floor = now - retentionDays * DAY_MS;

  const to = input.to !== undefined ? Math.min(input.to, now) : now;
  if (to <= floor) {
    return { error: `to is older than your plan's history retention (${retentionDays} days)` };
  }

  let from = input.from !== undefined ? input.from : to - HISTORY_DEFAULT_WINDOW_DAYS * DAY_MS;
  if (from > to) {
    return { error: 'from must be earlier than to' };
  }
  // Older than the plan keeps: start at the boundary instead of failing, so
  // "everything you have" style calls keep working.
  if (from < floor) from = floor;

  const days = Math.max(1, Math.ceil((to - from) / DAY_MS));
  if (days > HISTORY_MAX_WINDOW_DAYS) {
    return {
      error: `The from/to window may span at most ${HISTORY_MAX_WINDOW_DAYS} days per request. Narrow it, or page through a longer span in slices.`,
    };
  }
  return { from, to, days };
}
