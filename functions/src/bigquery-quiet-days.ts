// History and stats of one check for the public API, without scanning the days
// the daily tables already answer for. Rules in quiet-days-policy.ts.
//
// Same answers as getCheckHistory(status = offline) and getCheckStats, which
// stay the fallback. Billed 2027-01-02 on a 30 day window: 348 to 24 MB for
// the offline history and 267 to 41 MB for the stats of a check without outages.
import * as logger from 'firebase-functions/logger';
import { CONFIG } from './config';
import {
  bigquery,
  DATASET_ID,
  TABLE_ID,
  DAILY_SUMMARY_TABLE_ID,
  ONE_DAY_MS,
  STATS_MAX_BYTES_BILLED,
  resolveHistoryStart,
} from './bigquery-shared';
import { getCheckHistory, type BigQueryCheckHistoryRow } from './bigquery-history';
import { getCheckStats, type CheckStatsResult } from './bigquery-stats';
import { REPORT_TABLE } from './report-rollup-sql';
import {
  QUIET_DAY_CLOSED_AFTER_MS,
  combineStats,
  planOfflineScan,
  planStatsScan,
  rangeCondition,
  worthReadingFacts,
  type ClosedDay,
  type StatsScanPlan,
} from './quiet-days-policy';

const HISTORY_TABLE = `\`exit1-dev.${DATASET_ID}.${TABLE_ID}\``;
const SUMMARY_TABLE = `\`exit1-dev.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\``;

/** As in getCheckStats. */
const MAX_STATS_LOOKBACK_MS = 90 * ONE_DAY_MS;

/** The facts only save bytes, so a slow lookup is not waited for. It takes about a second. */
export const FACTS_TIMEOUT_MS = 3000;

export type OfflineHistoryRow = Pick<
  BigQueryCheckHistoryRow,
  'id' | 'website_id' | 'timestamp' | 'status' | 'response_time' | 'status_code' | 'error' | 'redirect_location' | 'confirmed'
>;

type Row = Record<string, unknown>;
const numberOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The closed days of [startMs, endMs). `withSamples` also reads check_report_daily, which only stats need. */
export function buildClosedDaysSql(withSamples: boolean): string {
  const closed = (column: string) => `${column} >= TIMESTAMP_ADD(TIMESTAMP(day), INTERVAL @closedAfterMs MILLISECOND)`;
  const where = `website_id = @websiteId AND user_id = @userId AND day >= DATE(@startDate) AND day < DATE(@endDate)`;
  const days = `
    SELECT day, total_checks, online_checks${withSamples ? ', avg_response_time, min_response_time, max_response_time' : ''}
    FROM ${SUMMARY_TABLE}
    WHERE ${where} AND ${closed('aggregated_at')}`;
  if (!withSamples) return days;
  return `
    SELECT d.*, r.samples
    FROM (${days}
    ) d
    LEFT JOIN (
      SELECT day, samples FROM ${REPORT_TABLE} WHERE ${where} AND ${closed('computed_at')}
    ) r ON r.day = d.day`;
}

/** Rejects when the promise takes longer. The work itself is not stopped. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Empty when the lookup fails or is slow: every day is then scanned, as before. */
async function readClosedDays(websiteId: string, userId: string, startMs: number, endMs: number, withSamples: boolean): Promise<ClosedDay[]> {
  try {
    const lookup = bigquery.query({
      query: buildClosedDaysSql(withSamples),
      params: { websiteId, userId, startDate: new Date(startMs), endDate: new Date(endMs), closedAfterMs: QUIET_DAY_CLOSED_AFTER_MS },
    });
    const [rows] = await withTimeout(lookup, FACTS_TIMEOUT_MS);
    return (rows as Row[]).map((row) => ({
      day: String((row.day as { value?: string })?.value ?? row.day),
      total: Number(row.total_checks),
      online: Number(row.online_checks),
      samples: numberOrNull(row.samples),
      avgMs: numberOrNull(row.avg_response_time),
      minMs: numberOrNull(row.min_response_time),
      maxMs: numberOrNull(row.max_response_time),
    }));
  } catch (error) {
    logger.warn('[quiet-days] Daily facts read failed, scanning every day', {
      websiteId,
      error: (error as Error)?.message ?? String(error),
    });
    return [];
  }
}

export function buildOfflineHistorySql(rangeSql: string, withSearch: boolean): string {
  return `
    SELECT id, website_id, timestamp, status, response_time, status_code, error, redirect_location, confirmed
    FROM ${HISTORY_TABLE}
    WHERE website_id = @websiteId
      AND user_id = @userId
      AND timestamp >= @startDate
      AND timestamp <= @endDate
      AND ${rangeSql}
      AND status = 'offline'
      ${withSearch ? 'AND (error LIKE @searchTerm OR status LIKE @searchTerm)' : ''}
    ORDER BY timestamp DESC
    LIMIT @limit
    OFFSET @offset`;
}

/** The rows getCheckHistory returns for statusFilter 'offline', same order and paging. */
export async function getOfflineHistory(
  websiteId: string,
  userId: string,
  limit: number,
  offset: number,
  startDate: number,
  endDate: number,
  searchTerm: string,
): Promise<OfflineHistoryRow[]> {
  const start = resolveHistoryStart(startDate, endDate);
  const facts = worthReadingFacts(start, endDate) ? await readClosedDays(websiteId, userId, start, endDate, false) : [];
  if (facts.length === 0) {
    return getCheckHistory(websiteId, userId, limit, offset, startDate, endDate, 'offline', searchTerm);
  }
  const { sql, params } = rangeCondition(planOfflineScan(start, endDate, facts));
  const term = searchTerm.trim();
  try {
    const [rows] = await bigquery.query({
      query: buildOfflineHistorySql(sql, term !== ''),
      params: {
        ...params,
        websiteId,
        userId,
        limit,
        offset,
        startDate: new Date(start),
        endDate: new Date(endDate),
        ...(term ? { searchTerm: `%${term}%` } : {}),
      },
    });
    return rows as OfflineHistoryRow[];
  } catch (error) {
    logger.error('Error querying offline history from BigQuery:', error);
    throw error;
  }
}

/**
 * getCheckStats over the ranges of a plan, in one pass over the table.
 *
 * `known` adds a row at each moment the check is known to be online. It counts
 * as time, never as a check, and goes before a real row of the same moment. A row before the window only sets the state the
 * window opens with: its time is clipped to @startDate.
 */
export function buildPlannedStatsSql(rangeSql: string): string {
  return `
    WITH timeline AS (
      SELECT timestamp, status, response_time, confirmed, maintenance, timestamp >= @startDate AS counts, 1 AS tie
      FROM ${HISTORY_TABLE}
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND timestamp >= @scanStart
        AND timestamp <= @endDate
        AND ${rangeSql}
      UNION ALL
      SELECT known, 'online', NULL, NULL, NULL, FALSE, 0 FROM UNNEST(@onlineAt) AS known
    ),
    measured AS (
      SELECT *,
        UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) AND NOT COALESCE(maintenance, FALSE) AS is_offline,
        GREATEST(0, UNIX_MILLIS(COALESCE(LEAD(timestamp) OVER (ORDER BY timestamp, tie), @endDate))
          - UNIX_MILLIS(GREATEST(timestamp, @startDate))) AS duration_ms
      FROM timeline
    )
    SELECT
      COUNTIF(counts) AS totalChecks,
      COUNTIF(counts AND status IN ('online', 'UP', 'REDIRECT')) AS onlineChecks,
      COUNTIF(counts AND status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) AND NOT COALESCE(maintenance, FALSE)) AS offlineChecks,
      COUNTIF(counts AND response_time > 0) AS responseSampleCount,
      SUM(IF(counts AND response_time > 0, response_time, NULL)) AS responseSum,
      MIN(IF(counts AND response_time > 0, response_time, NULL)) AS minResponseTime,
      MAX(IF(counts AND response_time > 0, response_time, NULL)) AS maxResponseTime,
      SUM(duration_ms) AS totalDurationMs,
      SUM(IF(is_offline, duration_ms, 0)) AS offlineDurationMs
    FROM measured`;
}

async function runPlannedStats(websiteId: string, userId: string, startMs: number, endMs: number, plan: StatsScanPlan): Promise<CheckStatsResult> {
  const { sql, params } = rangeCondition(plan.ranges);
  const [rows] = await bigquery.query({
    query: buildPlannedStatsSql(sql),
    params: {
      ...params,
      websiteId,
      userId,
      scanStart: new Date(plan.ranges[0].startMs),
      startDate: new Date(startMs),
      endDate: new Date(endMs),
      // In a typed array the client sends a plain Date or an ISO string as NULL.
      onlineAt: plan.onlineAtMs.map((ms) => bigquery.timestamp(new Date(ms))),
    },
    types: { onlineAt: ['TIMESTAMP'] },
    maximumBytesBilled: STATS_MAX_BYTES_BILLED,
  });
  const row = rows[0] as Row;
  const count = (key: string) => Number(row[key]) || 0;
  return combineStats(
    {
      totalChecks: count('totalChecks'),
      onlineChecks: count('onlineChecks'),
      offlineChecks: count('offlineChecks'),
      responseSampleCount: count('responseSampleCount'),
      responseSum: count('responseSum'),
      minResponseTime: numberOrNull(row.minResponseTime),
      maxResponseTime: numberOrNull(row.maxResponseTime),
      totalDurationMs: count('totalDurationMs'),
      offlineDurationMs: count('offlineDurationMs'),
    },
    plan.skipped,
  );
}

/** The figures of getCheckStats for the same window. */
export async function getCheckStatsSkippingQuietDays(
  websiteId: string,
  userId: string,
  startDate?: number,
  endDate?: number,
): Promise<CheckStatsResult> {
  const now = Date.now();
  const start = Math.max(typeof startDate === 'number' && startDate > 0 ? startDate : 0, now - MAX_STATS_LOOKBACK_MS);
  const end = typeof endDate === 'number' && endDate > 0 ? endDate : now;
  if (worthReadingFacts(start, end)) {
    // From the day before the window on: it can settle the state the window opens with.
    const facts = await readClosedDays(websiteId, userId, start - ONE_DAY_MS, end, true);
    // The purge cuts raw history at the plan's retention, Free's being the shortest. One day to spare.
    const wholeFrom = now - (CONFIG.getHistoryRetentionDaysForTier('free') - 1) * ONE_DAY_MS;
    const plan = planStatsScan(start, end, facts, wholeFrom);
    if (plan) {
      try {
        return await runPlannedStats(websiteId, userId, start, end, plan);
      } catch (error) {
        logger.error('Error querying planned check stats from BigQuery:', error);
        throw error;
      }
    }
  }
  return getCheckStats(websiteId, userId, start, end);
}
