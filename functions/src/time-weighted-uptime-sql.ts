// ============================================================================
// TIME-WEIGHTED UPTIME SQL (pure)
//
// Uptime over a window as time, not as a count of rows. check_history_new gets
// one row an hour from a healthy check but one per probe from a failing one,
// so online rows / all rows overstates downtime.
//
// Same rules as SLA reporting: uptime = up / (up + down). Maintenance, blocked
// and no-data time stay out of the denominator. The rules themselves live in
// one place, buildRollupSelectSql(), which the raw fallback below wraps.
//
// Kept free of the BigQuery client so it can be unit-tested and dry-run.
// ============================================================================

import { buildRollupSelectSql, reportRowsParams, rollupParams, SLA_TABLE, type CarryEntry } from "./sla-rollup-sql";
import { windowFromRow, type SlaSegment, type SlaSegmentState } from "./sla-math";
import { utcDay, utcDayStart } from "./sla-time";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a caller may keep an answer marked incomplete (a query failed). Short
 * enough to heal soon, long enough that a busy page does not repeat the failing
 * query on every view.
 */
export const UPTIME_RETRY_TTL_MS = 60 * 1000;

/** Start of a window of `days` whole UTC days that ends with today. */
export function uptimeWindowStart(days: number, nowMs: number): number {
  return utcDayStart(utcDay(nowMs)) - (days - 1) * DAY_MS;
}

export interface TimeWeightedUptime {
  websiteId: string;
  /** 0 to 100, or null when no up or down time was measured (unknown, not 0). */
  uptimePercentage: number | null;
  upMs: number;
  downMs: number;
  maintenanceMs: number;
  blockedMs: number;
  noDataMs: number;
}

/** Measured time of one check on one UTC day. Other time is in neither. */
export interface DailyUptime {
  upMs: number;
  downMs: number;
}

export function uptimePercentage(upMs: number, downMs: number): number | null {
  const measuredMs = upMs + downMs;
  return measuredMs > 0 ? (100 * upMs) / measuredMs : null;
}

/** The answer for a check nothing is known about. */
export function unknownUptime(websiteId: string): TimeWeightedUptime {
  return { websiteId, uptimePercentage: null, upMs: 0, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 };
}

/** One result row of either query below. */
export function toTimeWeightedUptime(row: Record<string, unknown>): TimeWeightedUptime {
  const ms = (value: unknown) => Number(value) || 0;
  const upMs = ms(row.up_ms);
  const downMs = ms(row.down_ms);
  return {
    websiteId: String(row.website_id),
    uptimePercentage: uptimePercentage(upMs, downMs),
    upMs,
    downMs,
    maintenanceMs: ms(row.maintenance_ms),
    blockedMs: ms(row.blocked_ms),
    noDataMs: ms(row.no_data_ms),
  };
}

/**
 * websiteId -> uptime %, leaving out checks whose uptime is unknown. Callers go
 * through this and never through Number(uptimePercentage): Number(null) is 0,
 * which would show an unknown check as fully down.
 */
export function measuredUptimeMap(results: Iterable<TimeWeightedUptime>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of results) {
    if (r.uptimePercentage !== null) out.set(r.websiteId, r.uptimePercentage);
  }
  return out;
}

/** Totals per check from check_sla_daily. Both day bounds are mandatory (cost rule). */
export function buildUptimeTotalsSql(): string {
  return `
SELECT website_id,
  SUM(up_ms) AS up_ms, SUM(down_ms) AS down_ms, SUM(maintenance_ms) AS maintenance_ms,
  SUM(blocked_ms) AS blocked_ms, SUM(no_data_ms) AS no_data_ms
FROM ${SLA_TABLE}
WHERE website_id IN UNNEST(@ids)
  AND user_id = @userId
  AND day >= @firstDay
  AND day <= @lastDay
GROUP BY website_id`;
}

/** One row per check per day from check_sla_daily, with the same mandatory bounds. */
export function buildDailyUptimeSql(): string {
  return `
SELECT website_id, FORMAT_DATE('%F', day) AS day, up_ms, down_ms
FROM ${SLA_TABLE}
WHERE website_id IN UNNEST(@ids)
  AND user_id = @userId
  AND day >= @firstDay
  AND day <= @lastDay`;
}

/** Params of both table queries. Whole UTC days, from the day startMs falls in to the day endMs falls in. */
export function uptimeTableParams(ids: string[], userId: string, startMs: number, endMs: number) {
  const { params, types } = reportRowsParams(ids, utcDay(startMs), utcDay(endMs));
  return { params: { ...params, userId }, types: { ...types, userId: "STRING" } };
}

/**
 * The same figures straight from check_history_new, for checks the rollup has
 * not written yet. The rollup SELECT works on any [dayStart, cut), so one run
 * covers the whole fallback window.
 */
export function buildRawUptimeSql(): string {
  return `
SELECT website_id, up_ms, down_ms, maintenance_ms, blocked_ms, no_data_ms, covered_to_ms, segments
FROM (${buildRollupSelectSql()}
)
WHERE website_id IN UNNEST(@ids)
  AND user_id = @userId`;
}

/** Covers [the UTC midnight at or before startMs, endMs). */
export function rawUptimeParams(ids: string[], userId: string, startMs: number, endMs: number, carry: CarryEntry[]) {
  const dayStartMs = utcDayStart(utcDay(startMs));
  if (endMs <= dayStartMs) throw new Error("endMs must be after startMs");
  // rollupParams only accepts a cut inside the day; this window may span two.
  const { params, types } = rollupParams(dayStartMs, dayStartMs + 1, carry);
  return {
    params: { ...params, cut: new Date(endMs), ids, userId },
    types: { ...types, ids: ["STRING"], userId: "STRING" },
  };
}

/**
 * Splits one raw fallback row, which covers the whole fallback window, into UTC
 * days ('YYYY-MM-DD'). Days without any observation are left out, as the rollup
 * writes no row for them.
 */
export function splitRawUptimeByDay(row: Record<string, unknown>, startMs: number): Map<string, DailyUptime> {
  const coveredToMs = Number(row.covered_to_ms);
  const segments: SlaSegment[] = ((row.segments as Array<Record<string, unknown>> | null) ?? []).map((s) => ({
    state: String(s.state) as SlaSegmentState,
    startMs: Number(s.start_ms),
    endMs: Number(s.end_ms),
  }));
  const out = new Map<string, DailyUptime>();
  for (let dayStart = utcDayStart(utcDay(startMs)); dayStart < coveredToMs; dayStart += DAY_MS) {
    const day = utcDay(dayStart);
    const part = windowFromRow({ checkId: String(row.website_id), day, coveredToMs, segments }, dayStart, dayStart + DAY_MS);
    if (part.noDataMs < part.coveredMs) out.set(day, { upMs: part.upMs, downMs: part.downMs });
  }
  return out;
}
