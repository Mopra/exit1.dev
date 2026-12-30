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
// A plain "latest entries" call uses the default window and costs 7. Free gets
// 700, about 100 default calls a day: plenty for looking up history by hand or
// through an agent, not enough for a script that polls history every 5 minutes
// (288 calls a day). That is on purpose. One such poller on Free would read
// about 50 GB a day, and polling for current state belongs on
// GET /v1/public/checks/status, which reads Firestore and is outside this
// budget. The 429 says so. Paid tiers fit a 5 minute poller on defaults.
// Worst case per user per day at about 25 MB a partition: Free 17 GB, Indie
// 105 GB, Nano 140 GB, Pro 175 GB. Before the window was bounded a Free key's
// 500 calls a day could each read 3.1 GB.
// A plan that is not known uses the Free budget.
export const HISTORY_SCAN_DAYS_PER_USER_DAILY: Record<RateLimitTier, number> = {
  free: 700,
  indie: 4200,
  nano: 5600,
  pro: 7000,
};

/** Body text of the 429 sent when the daily scan budget is spent. */
export function historyQuotaExceededMessage(budgetDays: number): string {
  return (
    `Daily history quota exceeded. The quota counts days of history scanned (${budgetDays} per day on your plan), ` +
    `and each request costs the number of days between from and to (${HISTORY_DEFAULT_WINDOW_DAYS} when from is omitted), ` +
    'so a narrower from/to window costs less. ' +
    'To poll current up/down state, use GET /v1/public/checks/status, which is not subject to this quota.'
  );
}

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

/** The stored columns one history entry is made of. BigQuery gives null for an empty one. */
export interface HistoryRow {
  id?: string | null;
  website_id?: string | null;
  status?: string | null;
  response_time?: number | null;
  status_code?: number | null;
  error?: string | null;
  redirect_location?: string | null;
  confirmed?: boolean | null;
}

/** One history entry as the API returns it. Fields that are not known are left out of the JSON. */
export function historyEntryView(row: HistoryRow, checkId: string, timestamp: number) {
  return {
    id: row.id || '',
    checkId: row.website_id || checkId,
    // Deprecated alias of checkId, kept so existing integrations don't break.
    websiteId: row.website_id || checkId,
    timestamp,
    status: row.status || 'unknown',
    responseTime: row.response_time ?? undefined,
    statusCode: row.status_code ?? undefined,
    error: row.error ?? undefined,
    redirectLocation: row.redirect_location ?? undefined,
    // False on a failure that did not count as downtime: the re-check or the
    // second region did not back it up. Not known for rows from before the
    // column existed and for events that are not probe results.
    confirmed: row.confirmed ?? undefined,
    createdAt: timestamp,
  };
}
