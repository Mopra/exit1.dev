// ============================================================================
// FINISHED DAYS OF ONE MONITOR (pure)
//
// A report over many days is the days the rollups have closed plus the open ones.
// The closed days are read from their tables once and kept, so a tab that asks
// every hour only reads the open days. These are the rules for when a kept day
// may still be used and how kept and fresh days become one.
//
// Everything is kept per UTC day, before any average over days is taken.
// buildReport (report-policy.ts) then works on the same days as without a cache,
// so the figures are the same.
// ============================================================================

import { MAX_REREAD_DAYS, type ResponsePoint } from "./report-policy";
import type { SlaDailyRow } from "./sla-math";
import { utcDay, utcDayStart } from "./sla-time";
import type { UptimeSpan } from "./time-weighted-uptime-sql";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** What the tables say about a run of closed UTC days. */
export interface TableDays {
  /** From check_sla_daily. */
  rows: SlaDailyRow[];
  /** One per day of check_daily_summaries. `unread` marks a day with failures. */
  summaries: ResponsePoint[];
  /** The days with failures that were looked up in raw history. */
  reread: string[];
  /** What was found there. A day whose raw rows are gone is not in it. */
  rereadPoints: ResponsePoint[];
}

/** The days [startMs, endMs), both UTC midnights. */
export interface KeptDays extends UptimeSpan {
  /** When the last day was read. */
  readAtMs: number;
  days: TableDays;
}

/**
 * check_daily_summaries gets a day again after it ended: the jobs of 02:00 and
 * 14:00 UTC (runDailySummaryAggregation), with half an hour to finish. A 02:00 run
 * that dies is picked up again when its lease ends at 02:30, hence 03:30. A last day
 * read before one of these moments is read again after it. check_sla_daily and
 * check_report_daily do not change a day after `completeThrough`.
 */
const SUMMARY_REWRITES_MS = [2.5 * HOUR_MS, 3.5 * HOUR_MS, 14.5 * HOUR_MS];

/** Up to where the kept days still say what the tables say. */
export function trustedEndMs(kept: KeptDays, nowMs: number): number {
  const rewritten = SUMMARY_REWRITES_MS.some((after) => kept.readAtMs < kept.endMs + after && kept.endMs + after <= nowMs);
  return rewritten ? kept.endMs - DAY_MS : kept.endMs;
}

/**
 * How much of the closed days [span) comes from what was kept. `missing` is what
 * the tables must still be asked for. `base` null: nothing kept is of use.
 *
 * Kept days are only used until the next day closes. So every closed day is read
 * again once a day, and a repair of old days shows within a day.
 */
export function planKeptDays(
  kept: KeptDays | null,
  span: UptimeSpan,
  closedEndMs: number,
  nowMs: number,
): { base: KeptDays | null; missing: UptimeSpan | null } {
  if (!kept || kept.endMs !== closedEndMs || kept.startMs > span.startMs) return { base: null, missing: span };
  const endMs = trustedEndMs(kept, nowMs);
  if (span.endMs <= endMs) return { base: kept, missing: null };
  return { base: { ...kept, endMs, days: cutDays(kept.days, { startMs: kept.startMs, endMs }) }, missing: { startMs: endMs, endMs: kept.endMs } };
}

/** The UTC days that [startMs, endMs) touches. */
export function cutDays(days: TableDays, { startMs, endMs }: UptimeSpan): TableDays {
  const first = utcDayStart(utcDay(startMs));
  const inside = (dayMs: number) => dayMs >= first && dayMs < endMs;
  return {
    rows: days.rows.filter((r) => inside(utcDayStart(r.day))),
    summaries: days.summaries.filter((p) => inside(p.startMs)),
    reread: days.reread.filter((d) => inside(utcDayStart(d))),
    rereadPoints: days.rereadPoints.filter((p) => inside(p.startMs)),
  };
}

export const joinDays = (a: TableDays, b: TableDays): TableDays => ({
  rows: [...a.rows, ...b.rows],
  summaries: [...a.summaries, ...b.summaries],
  reread: [...a.reread, ...b.reread],
  rereadPoints: [...a.rereadPoints, ...b.rereadPoints],
});

/**
 * The response times of the closed days. Only the newest MAX_REREAD_DAYS days
 * with failures are looked up, counted within the days asked for. Null when one
 * of them never was, which takes a monitor that fails on more days than that:
 * the days must then be read as a whole.
 */
export function closedResponsePoints(days: TableDays): ResponsePoint[] | null {
  const asked = new Set(days.reread);
  const due = days.summaries.filter((p) => p.unread).map((p) => utcDay(p.startMs)).sort().slice(-MAX_REREAD_DAYS);
  if (due.some((day) => !asked.has(day))) return null;
  const used = new Set(due);
  const fresh = new Map(days.rereadPoints.map((p) => [p.startMs, p]));
  // A day whose raw rows are gone keeps its summary, which then has no average.
  return days.summaries.map((p) => (used.has(utcDay(p.startMs)) ? fresh.get(p.startMs) ?? p : p));
}
