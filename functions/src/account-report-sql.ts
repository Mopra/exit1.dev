// ============================================================================
// ACCOUNT REPORT SQL (pure)
//
// One row per check with everything check_sla_daily holds for the range. One row
// per day would be 181,000 rows for 1,000 checks over 181 days.
//
// The daily facts of check_report_daily come along in the same query. Until
// their job has run, and when the table is missing, the query without them is
// used.
//
// Cost, and the one place that says it. The day bounds are mandatory (cost rule).
// Dry runs on 2027-01-01, whatever the size of the account:
//   short (62 days)   51 MB, or 23 MB without the facts
//   long (181 days)   98 MB, or 49 MB without, growing to about 150 MB as the
//                     older days, which have fewer checks, leave the range
//   the open days     2 MB, billed as 20 MB (10 MB per table is the least)
//
// Each check gives up to two rows: its closed days, which no rollup writes again,
// and its open ones. The closed rows are kept for the day, so when a rollup moves
// its table only the open days are read. The hourly run moves both tables at once,
// 20 times a day; the 4 big runs move them 15 minutes apart. So an account that is
// looked at all day causes per range 1 full query and at most 27 small ones, plus
// its custom ranges.
// ============================================================================

import { BigQuery } from "@google-cloud/bigquery";
import type { ReportRange, ReportRow, StoredOutage } from "./account-report-policy";
import { causeOf } from "./report-cause";
import { REPORT_TABLE } from "./report-rollup-sql";
import { utcDaysForWindow, type SlaSegmentState } from "./sla-math";
import { SLA_TABLE } from "./sla-rollup-sql";
import { utcDay } from "./sla-time";

/**
 * One row per check as well. The speed of a day is a short text, "day,typical,
 * slow,share of the first byte in percent", because 1,000 checks over 181 days
 * are 181,000 of them, and a struct each makes the answer several times larger.
 */
const FACTS_SQL = `,
facts AS (
  SELECT website_id, day >= @openDay AS is_open,
    ARRAY_CONCAT_AGG(outages) AS outages,
    ARRAY_CONCAT_AGG(ARRAY(SELECT at_ms FROM UNNEST(held))) AS held,
    STRING_AGG(CONCAT(
      CAST(UNIX_DATE(day) AS STRING), ',', CAST(typical_ms AS STRING), ',',
      IFNULL(CAST(slow_ms AS STRING), ''), ',', IFNULL(CAST(CAST(ROUND(100 * first_byte_share) AS INT64) AS STRING), '')
    ), ';' ORDER BY day) AS speed
  FROM ${REPORT_TABLE}
  WHERE user_id = @userId
    AND day >= @firstDay
    AND day <= @lastDay
  GROUP BY website_id, is_open
)`;

export function buildAccountReportSql(opts: { facts: boolean }): string {
  return `
WITH uptime AS (
  SELECT website_id, day >= @openDay AS is_open,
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
  GROUP BY website_id, is_open
)${opts.facts ? FACTS_SQL : ""}
SELECT * FROM uptime${opts.facts ? " FULL JOIN facts USING (website_id, is_open)" : ""}`;
}

/** The rows from `openFromMs` on, a UTC midnight, come apart. The days must be BigQuery.date() values: see reportRowsParams in sla-rollup-sql.ts. */
export function accountReportParams(userId: string, range: ReportRange, openFromMs: number) {
  const { first, last } = utcDaysForWindow(range.startMs, range.endMs);
  return {
    params: { userId, firstDay: BigQuery.date(first), lastDay: BigQuery.date(last), openDay: BigQuery.date(utcDay(openFromMs)) },
    types: { userId: "STRING", firstDay: "DATE", lastDay: "DATE", openDay: "DATE" },
  };
}

type Row = Record<string, unknown>;
const list = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : []);
/** BigQuery gives a TIMESTAMP or INT64 that is not there as null, and Number(null) is 0. */
const num = (value: unknown): number | null => (value === null || value === undefined || value === "" ? null : Number(value));
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

const toStoredOutage = (o: Row): StoredOutage => ({
  startMs: Number(o.start_ms),
  firstFailureMs: num(o.first_failure_ms),
  // Only a code goes on from here: the text would end up in the cache.
  cause: causeOf(text(o.error), num(o.status_code)),
  statusCode: num(o.status_code),
  region: text(o.region),
  peerRegion: text(o.peer_region),
  peerStatus: text(o.peer_status),
  peerCheckedMs: num(o.peer_checked_ms),
  alertSent: typeof o.alert_sent === "boolean" ? o.alert_sent : null,
  ips: list(o.ips).map(String),
  org: text(o.org),
  cdn: text(o.cdn),
});

const toSpeedDays = (value: unknown): ReportRow["speedDays"] =>
  (text(value)?.split(";") ?? []).map((entry) => {
    const [day, typicalMs, slowMs, firstBytePercent] = entry.split(",").map(num);
    return { day: day!, typicalMs: typicalMs!, slowMs, firstBytePercent };
  });

export const toReportRow = (row: Row): ReportRow => ({
  checkId: String(row.website_id),
  firstDay: num(row.first_day),
  lastDay: num(row.last_day),
  daysWithRows: list(row.days_with_rows).map(Number),
  partialDays: list(row.partial_days).map((p) => ({ day: Number(p.day), coveredToMs: Number(p.covered_to_ms) })),
  segments: list(row.segments).map((s) => ({
    state: String(s.state) as SlaSegmentState,
    startMs: Number(s.start_ms),
    endMs: Number(s.end_ms),
  })),
  outages: list(row.outages).map(toStoredOutage),
  held: list(row.held).map(Number),
  speedDays: toSpeedDays(row.speed),
});

export const isOpenRow = (row: Row): boolean => row.is_open === true;
