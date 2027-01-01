// ============================================================================
// ACCOUNT REPORT SQL (pure)
//
// One row per check with everything check_sla_daily holds for the range. One row
// per day would be 181,000 rows for 1,000 checks over 181 days.
//
// The day bounds are mandatory (cost rule). Dry runs on 2027-01-01: 22.8 MB for
// 62 days and 48.8 MB for 181, whatever the size of the account. The long one
// grows to about 100 MB as the older days fill up. One query per account and
// range until the next rollup, of which there are 4 a day.
// ============================================================================

import { BigQuery } from "@google-cloud/bigquery";
import type { ReportRange, ReportRow } from "./account-report-policy";
import { utcDaysForWindow, type SlaSegmentState } from "./sla-math";
import { SLA_TABLE } from "./sla-rollup-sql";

/**
 * `uptime` is one row per check, so a second table grouped the same way can be
 * joined on website_id.
 */
export function buildAccountReportSql(): string {
  return `
WITH uptime AS (
  SELECT website_id,
    UNIX_DATE(MIN(day)) AS first_day,
    UNIX_DATE(MAX(day)) AS last_day,
    # DISTINCT: a day stored twice must not hide a day that is missing.
    IF(COUNT(DISTINCT day) = DATE_DIFF(MAX(day), MIN(day), DAY) + 1, [], ARRAY_AGG(DISTINCT UNIX_DATE(day))) AS days_with_rows,
    ARRAY_AGG(
      IF(covered_to_ms < UNIX_MILLIS(TIMESTAMP(DATE_ADD(day, INTERVAL 1 DAY))), STRUCT(UNIX_DATE(day) AS day, covered_to_ms), NULL)
      IGNORE NULLS
    ) AS partial_days,
    ARRAY_CONCAT_AGG(segments) AS segments
  FROM ${SLA_TABLE}
  WHERE user_id = @userId
    AND day >= @firstDay
    AND day <= @lastDay
  GROUP BY website_id
)
SELECT * FROM uptime`;
}

/** The days must be BigQuery.date() values: see reportRowsParams in sla-rollup-sql.ts. */
export function accountReportParams(userId: string, range: ReportRange) {
  const { first, last } = utcDaysForWindow(range.startMs, range.endMs);
  return {
    params: { userId, firstDay: BigQuery.date(first), lastDay: BigQuery.date(last) },
    types: { userId: "STRING", firstDay: "DATE", lastDay: "DATE" },
  };
}

type Row = Record<string, unknown>;
const list = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : []);

export const toReportRow = (row: Row): ReportRow => ({
  checkId: String(row.website_id),
  firstDay: Number(row.first_day),
  lastDay: Number(row.last_day),
  daysWithRows: list(row.days_with_rows).map(Number),
  partialDays: list(row.partial_days).map((p) => ({ day: Number(p.day), coveredToMs: Number(p.covered_to_ms) })),
  segments: list(row.segments).map((s) => ({
    state: String(s.state) as SlaSegmentState,
    startMs: Number(s.start_ms),
    endMs: Number(s.end_ms),
  })),
});
