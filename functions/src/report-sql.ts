// ============================================================================
// REPORT SQL (pure)
//
// The response time reads behind the Reports page. Uptime and outages reuse the
// queries in time-weighted-uptime-sql.ts, so the page cannot disagree with the
// badge, the status pages or an SLA report.
//
// Response time counts answers only. A failed probe is stored with the time it
// took to give up (11 s on average), and failures are stored one by one while a
// healthy check is stored about once an hour, so counting them would say a site
// that was down for ten minutes answers in seconds.
//
// Kept free of the BigQuery client so it can be unit-tested and dry-run.
// ============================================================================

import { BigQuery } from "@google-cloud/bigquery";
import { DAILY_SUMMARY_TABLE } from "./daily-summary-sql";
import { SLA_HISTORY_TABLE } from "./sla-rollup-sql";
import { uptimeTableParams } from "./time-weighted-uptime-sql";

/** One row per UTC day from check_daily_summaries. Params: summaryDaysParams. */
export function buildSummaryDaysSql(): string {
  return `
SELECT FORMAT_DATE('%F', day) AS day, total_checks, online_checks, offline_checks,
  avg_response_time, min_response_time, max_response_time
FROM ${DAILY_SUMMARY_TABLE}
WHERE website_id IN UNNEST(@ids)
  AND user_id = @userId
  AND day >= @firstDay
  AND day <= @lastDay`;
}

/** Both day bounds are inclusive UTC days. */
export const summaryDaysParams = (websiteId: string, userId: string, firstDayMs: number, lastDayMs: number) =>
  uptimeTableParams([websiteId], userId, firstDayMs, lastDayMs);

/**
 * Answers per slot of raw history. The listed UTC days prune the partitions, so
 * the cost is the number of days named (about 6 MB each), not the span.
 */
export function buildRawResponseSql(): string {
  const online = "LOWER(status) IN ('online', 'up', 'redirect')";
  const answered = `${online} AND response_time > 0`;
  return `
SELECT DIV(UNIX_MILLIS(timestamp) - @anchorMs, @slotMs) AS slot,
  COUNT(*) AS total_checks,
  COUNTIF(${online}) AS online_checks,
  COUNTIF(LOWER(status) IN ('offline', 'down', 'reachable_with_error')
    AND COALESCE(confirmed, TRUE) AND NOT COALESCE(maintenance, FALSE)) AS offline_checks,
  COUNTIF(${answered}) AS samples,
  AVG(IF(${answered}, response_time, NULL)) AS avg_response_time,
  MIN(IF(${answered}, response_time, NULL)) AS min_response_time,
  MAX(IF(${answered}, response_time, NULL)) AS max_response_time
FROM ${SLA_HISTORY_TABLE}
WHERE website_id = @websiteId
  AND user_id = @userId
  AND timestamp >= @startTime
  AND timestamp < @endTime
  AND DATE(timestamp) IN UNNEST(@days)
GROUP BY slot`;
}

export interface RawResponseRead {
  /** Start of slot 0. Never after startMs. */
  anchorMs: number;
  slotMs: number;
  startMs: number;
  endMs: number;
  /** UTC days ('YYYY-MM-DD') to read. */
  days: string[];
}

/** The days must be BigQuery.date() values, see reportRowsParams in sla-rollup-sql.ts. */
export function rawResponseParams(websiteId: string, userId: string, read: RawResponseRead) {
  return {
    params: {
      websiteId,
      userId,
      anchorMs: read.anchorMs,
      slotMs: read.slotMs,
      startTime: new Date(read.startMs),
      endTime: new Date(read.endMs),
      days: read.days.map((day) => BigQuery.date(day)),
    },
    types: {
      websiteId: "STRING",
      userId: "STRING",
      anchorMs: "INT64",
      slotMs: "INT64",
      startTime: "TIMESTAMP",
      endTime: "TIMESTAMP",
      days: ["DATE"],
    },
  };
}
