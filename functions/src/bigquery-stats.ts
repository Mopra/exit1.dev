// Uptime and response time statistics computed from raw check history
// (check_history_new): one check, several ranges at once, batches, the 24 hour
// list figures and the latest status per check.
// Must not import bigquery.ts, which re-exports everything in here.
import * as logger from 'firebase-functions/logger';
import { measureUptimeWindows } from './time-weighted-uptime';
import {
  bigquery,
  DATASET_ID,
  TABLE_ID,
  DAILY_SUMMARY_TABLE_ID,
  ensureDailySummaryTableSchema,
  STATS_MAX_BYTES_BILLED,
  ONE_DAY_MS,
  MAX_BATCH_WEBSITES,
  truncateWebsiteIds,
} from './bigquery-shared';
import type { BigQueryLatestStatusRow } from './bigquery-history';

// Maximum lookback for raw-history stats queries to prevent full-table scans
const MAX_STATS_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

// Lookback cap for the RAW-table fallback (getCheckStatsBatch). This path only fires for
// checks missing from check_daily_summaries — i.e. brand-new or long-idle checks that have
// ~no data in the window anyway. Capping it well below the 90-day primary path stops a
// single missing check from triggering a 90-day raw scan (~0.7 GiB/call). Checks that HAVE
// summary data never reach this fallback, and timelines use a separate path entirely, so
// neither is affected. A genuine summary gap is repaired by backfillDailySummaries, not here.
const MAX_STATS_FALLBACK_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Every seed-row lookup (the last row before a window, `prior_row`/`prior_rows`) is bounded
// to 7 days before the window start. Unbounded, it read every partition of the table
// (~1.1 GiB per call, even for a today-only slice), since the day partitions are too small
// for clustering to prune. Active checks write a row at least every few hours whether up or
// down (the longest gap over 60 days, measured 2026-10-29, was under 3 days), so only a
// check disabled for a week loses its seed.

// New function to get aggregated statistics
export const getCheckStats = async (
  websiteId: string,
  userId: string,
  startDate?: number,
  endDate?: number
): Promise<{
  totalChecks: number;
  onlineChecks: number;
  offlineChecks: number;
  uptimePercentage: number;
  totalDurationMs: number;
  onlineDurationMs: number;
  offlineDurationMs: number;
  responseSampleCount: number;
  avgResponseTime: number;
  minResponseTime: number;
  maxResponseTime: number;
}> => {
  try {
    const minStartDate = Date.now() - MAX_STATS_LOOKBACK_MS;
    const effectiveStartDate = Math.max(typeof startDate === 'number' && startDate > 0 ? startDate : 0, minStartDate);
    const effectiveEndDate = typeof endDate === 'number' && endDate > 0 ? endDate : Date.now();

    const query = `
      WITH range_rows AS (
        SELECT timestamp, status, response_time, confirmed, maintenance
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id = @websiteId
          AND user_id = @userId
          AND timestamp >= @startDate
          AND timestamp <= @endDate
      ),
      prior_row AS (
        SELECT timestamp, status, confirmed, maintenance
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id = @websiteId
          AND user_id = @userId
          AND timestamp < @startDate
          AND timestamp >= TIMESTAMP_SUB(@startDate, INTERVAL 7 DAY)
        ORDER BY timestamp DESC
        LIMIT 1
      ),
      seeded AS (
        SELECT timestamp, status, confirmed, maintenance FROM range_rows
        UNION ALL
        SELECT @startDate AS timestamp, status, confirmed, maintenance FROM prior_row
      ),
      ordered AS (
        SELECT
          timestamp,
          CASE
            WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1
            ELSE 0
          END AS is_offline,
          LEAD(timestamp) OVER (ORDER BY timestamp) AS next_timestamp
        FROM seeded
        WHERE timestamp <= @endDate
      ),
      durations AS (
        SELECT
          is_offline,
          GREATEST(0, UNIX_MILLIS(COALESCE(next_timestamp, @endDate)) - UNIX_MILLIS(timestamp)) AS duration_ms
        FROM ordered
        WHERE timestamp < @endDate
      ),
      agg_counts AS (
        SELECT
          COUNT(*) AS totalChecks,
          COUNTIF(status IN ('online', 'UP', 'REDIRECT')) AS onlineChecks,
          COUNTIF((status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offlineChecks,
          COUNTIF(response_time > 0) AS responseSampleCount,
          AVG(IF(response_time > 0, response_time, NULL)) AS avgResponseTime,
          MIN(IF(response_time > 0, response_time, NULL)) AS minResponseTime,
          MAX(IF(response_time > 0, response_time, NULL)) AS maxResponseTime
        FROM range_rows
      ),
      agg_durations AS (
        SELECT
          SUM(duration_ms) AS totalDurationMs,
          SUM(IF(is_offline = 0, duration_ms, 0)) AS onlineDurationMs,
          SUM(IF(is_offline = 1, duration_ms, 0)) AS offlineDurationMs
        FROM durations
      )
      SELECT * FROM agg_counts CROSS JOIN agg_durations
    `;

    const params: Record<string, unknown> = {
      websiteId,
      userId,
      startDate: new Date(effectiveStartDate),
      endDate: new Date(effectiveEndDate),
    };

    const options = {
      query,
      params,
      maximumBytesBilled: STATS_MAX_BYTES_BILLED,
    };

    const [rows] = await bigquery.query(options);
    const row = rows[0];

    const totalChecks = Number(row.totalChecks) || 0;
    const onlineChecks = Number(row.onlineChecks) || 0;
    const offlineChecks = Number(row.offlineChecks) || 0;
    const totalDurationMs = Number(row.totalDurationMs) || 0;
    const onlineDurationMs = Number(row.onlineDurationMs) || 0;
    const offlineDurationMs = Number(row.offlineDurationMs) || 0;
    const responseSampleCount = Number(row.responseSampleCount) || 0;
    const uptimePercentage = totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0;
    
    return {
      totalChecks,
      onlineChecks,
      offlineChecks,
      uptimePercentage,
      totalDurationMs,
      onlineDurationMs,
      offlineDurationMs,
      responseSampleCount,
      avgResponseTime: Number(row.avgResponseTime) || 0,
      minResponseTime: Number(row.minResponseTime) || 0,
      maxResponseTime: Number(row.maxResponseTime) || 0
    };
  } catch (error) {
    logger.error('Error querying check stats from BigQuery:', error);
    throw error;
  }
};

// Single-range stats result shape (reused by multi-range)
export interface CheckStatsResult {
  totalChecks: number;
  onlineChecks: number;
  offlineChecks: number;
  uptimePercentage: number;
  totalDurationMs: number;
  onlineDurationMs: number;
  offlineDurationMs: number;
  responseSampleCount: number;
  avgResponseTime: number;
  minResponseTime: number;
  maxResponseTime: number;
}

// Allowed predefined range windows for multi-range queries
const RANGE_DURATIONS_MS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '60d': 60 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

export const ALLOWED_RANGES = Object.keys(RANGE_DURATIONS_MS);
const MAX_RANGES = 5;

export const parseRangeToStartDate = (range: string, endDate: number): number | null => {
  const durationMs = RANGE_DURATIONS_MS[range];
  if (!durationMs) return null;
  return endDate - durationMs;
};

// Multi-range stats orchestrator. Two independent halves:
//
// - Uptime % and durations: time up / (time up + confirmed downtime) over
//   exactly [endDate - range, endDate), under the SLA rules for every range
//   (time-weighted-uptime.ts). Maintenance, blocked and no-data time are in
//   none of the durations. Nothing measured reads as 0 of 0 ms.
// - Check counts and response times: ranges longer than a day come from
//   `check_daily_summaries` for the whole UTC days before today (~16 MB
//   regardless of range length) plus a `check_history_new` scan over today.
//   Shorter ranges scan `check_history_new` only. Falls back to a pure raw scan
//   when the summary query fails or has no rows for the window (new check).
//   Daily summaries snap the start to a UTC midnight, so the counts of long
//   ranges include the rest of that first day.
//
// `historyFloorMs`: nothing from before this moment, 0 for no limit. Both daily
// tables keep three years for everyone, so the caller passes the Free retention
// for a Free account.
export const getCheckStatsMultiRange = async (
  websiteId: string,
  userId: string,
  ranges: string[],
  endDate: number | undefined,
  historyFloorMs: number,
): Promise<Record<string, CheckStatsResult>> => {
  const effectiveEndDate = typeof endDate === 'number' && endDate > 0 ? endDate : Date.now();
  const validRanges = ranges.filter(r => RANGE_DURATIONS_MS[r]).slice(0, MAX_RANGES);

  if (!validRanges.length) {
    throw new Error(`No valid ranges. Allowed: ${ALLOWED_RANGES.join(', ')}`);
  }

  const rangeEntries = validRanges.map(name => ({
    name,
    startDate: Math.max(effectiveEndDate - RANGE_DURATIONS_MS[name], historyFloorMs),
    durationMs: RANGE_DURATIONS_MS[name],
  }));

  // A failed uptime read fails the request: a figure that misses part of the
  // window must not be answered, nor cached.
  const [counts, uptime] = await Promise.all([
    _getMultiRangeCounts(websiteId, userId, rangeEntries, effectiveEndDate),
    measureUptimeWindows(websiteId, userId, rangeEntries.map(r => r.startDate), effectiveEndDate),
  ]);

  const result: Record<string, CheckStatsResult> = {};
  rangeEntries.forEach((r, i) => {
    const { upMs, downMs, uptimePercentage } = uptime[i];
    result[r.name] = {
      ...counts[r.name],
      // The response has no "unknown": 0 with a totalDurationMs of 0 means no data.
      uptimePercentage: uptimePercentage ?? 0,
      totalDurationMs: upMs + downMs,
      onlineDurationMs: upMs,
      offlineDurationMs: downMs,
    };
  });
  return result;
};

type RangeEntry = { name: string; startDate: number; durationMs: number };
type RangeCounts = Omit<CheckStatsResult, 'uptimePercentage' | 'totalDurationMs' | 'onlineDurationMs' | 'offlineDurationMs'>;

const _getMultiRangeCounts = async (
  websiteId: string,
  userId: string,
  rangeEntries: RangeEntry[],
  effectiveEndDate: number,
): Promise<Record<string, RangeCounts>> => {
  // Daily summaries cover whole UTC days strictly before endDate's UTC day.
  const endDateObj = new Date(effectiveEndDate);
  const todayUtcStart = Date.UTC(
    endDateObj.getUTCFullYear(),
    endDateObj.getUTCMonth(),
    endDateObj.getUTCDate(),
  );

  // Only route ranges strictly longer than a day through daily summaries.
  // 1d (and shorter) are kept on the raw scan path: the daily-summary
  // boundary error would be too high relative to the range duration.
  const multiDayRanges = rangeEntries.filter(r => r.durationMs > ONE_DAY_MS);

  // No long ranges → raw scan handles everything in ≤24h of data.
  if (multiDayRanges.length === 0) {
    return _runMultiRangeRawScan(websiteId, userId, rangeEntries, effectiveEndDate);
  }

  try {
    const hybrid = await _runMultiRangeHybrid(
      websiteId,
      userId,
      rangeEntries,
      multiDayRanges,
      effectiveEndDate,
      todayUtcStart,
    );
    if (hybrid) return hybrid;
  } catch (err) {
    logger.warn('Daily-summary hybrid stats failed, falling back to raw scan', {
      error: (err as Error)?.message ?? String(err),
      websiteId,
    });
  }
  return _runMultiRangeRawScan(websiteId, userId, rangeEntries, effectiveEndDate);
};

// Counts and response times straight from `check_history_new`, over the widest
// requested range with conditional aggregation per sub-range. Used directly
// when every requested range is a day or less, and as a safety net when the
// hybrid path can't produce a result (daily summaries empty, query error, etc.).
const _runMultiRangeRawScan = async (
  websiteId: string,
  userId: string,
  rangeEntries: RangeEntry[],
  effectiveEndDate: number,
): Promise<Record<string, RangeCounts>> => {
  const widestStartDate = Math.min(...rangeEntries.map(r => r.startDate));

  // Build conditional aggregation columns for each range
  // Safe: range names are validated against RANGE_DURATIONS_MS keys, param names are deterministic
  const countCols = rangeEntries.flatMap(r => {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    return [
      `COUNTIF(timestamp >= @start_${s}) AS totalChecks_${s}`,
      `COUNTIF(timestamp >= @start_${s} AND status IN ('online', 'UP', 'REDIRECT')) AS onlineChecks_${s}`,
      `COUNTIF(timestamp >= @start_${s} AND (status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offlineChecks_${s}`,
      `COUNTIF(timestamp >= @start_${s} AND response_time > 0) AS responseSampleCount_${s}`,
      `AVG(IF(timestamp >= @start_${s} AND response_time > 0, response_time, NULL)) AS avgResponseTime_${s}`,
      `MIN(IF(timestamp >= @start_${s} AND response_time > 0, response_time, NULL)) AS minResponseTime_${s}`,
      `MAX(IF(timestamp >= @start_${s} AND response_time > 0, response_time, NULL)) AS maxResponseTime_${s}`,
    ];
  });

  const query = `
    SELECT ${countCols.join(',\n      ')}
    FROM \`exit1-dev.checks.${TABLE_ID}\`
    WHERE website_id = @websiteId
      AND user_id = @userId
      AND timestamp >= @widestStartDate
      AND timestamp <= @endDate
  `;

  // Build params: widestStartDate, endDate, websiteId, userId, plus per-range start dates
  const params: Record<string, unknown> = {
    websiteId,
    userId,
    widestStartDate: new Date(widestStartDate),
    endDate: new Date(effectiveEndDate),
  };
  for (const r of rangeEntries) {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    params[`start_${s}`] = new Date(r.startDate);
  }

  try {
    const [rows] = await bigquery.query({ query, params });
    const row = rows[0];

    const result: Record<string, RangeCounts> = {};
    for (const r of rangeEntries) {
      const s = r.name.replace(/[^a-z0-9]/g, '');
      result[r.name] = {
        totalChecks: Number(row[`totalChecks_${s}`]) || 0,
        onlineChecks: Number(row[`onlineChecks_${s}`]) || 0,
        offlineChecks: Number(row[`offlineChecks_${s}`]) || 0,
        responseSampleCount: Number(row[`responseSampleCount_${s}`]) || 0,
        avgResponseTime: Number(row[`avgResponseTime_${s}`]) || 0,
        minResponseTime: Number(row[`minResponseTime_${s}`]) || 0,
        maxResponseTime: Number(row[`maxResponseTime_${s}`]) || 0,
      };
    }
    return result;
  } catch (error) {
    logger.error('Error querying multi-range check stats from BigQuery:', error);
    throw error;
  }
};

// Hybrid path for multi-range counts and response times. Splits each multi-day
// range into (a) a pre-today portion served by `check_daily_summaries` and (b) a
// today portion served by a focused `check_history_new` scan over the
// last ≤24h. Returns null when daily summaries hold no data for the
// requested window (caller falls back to a pure raw scan).
const _runMultiRangeHybrid = async (
  websiteId: string,
  userId: string,
  rangeEntries: RangeEntry[],
  multiDayRanges: RangeEntry[],
  effectiveEndDate: number,
  todayUtcStart: number,
): Promise<Record<string, RangeCounts> | null> => {
  await ensureDailySummaryTableSchema();

  // Daily-summary aggregation: pre-today portion of every multi-day range,
  // computed in a single ~12 MB scan with conditional sums per range.
  // Names are validated by the orchestrator against RANGE_DURATIONS_MS;
  // sanitisation keeps the param suffix safe for SQL interpolation.
  const dailyCols = multiDayRanges.flatMap(r => {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    return [
      `COALESCE(SUM(IF(day >= DATE(@start_${s}), total_checks, 0)), 0) AS totalChecks_${s}`,
      `COALESCE(SUM(IF(day >= DATE(@start_${s}), online_checks, 0)), 0) AS onlineChecks_${s}`,
      `COALESCE(SUM(IF(day >= DATE(@start_${s}), offline_checks, 0)), 0) AS offlineChecks_${s}`,
      // Sample-count-weighted average across days where avg is non-null.
      `SAFE_DIVIDE(
        SUM(IF(day >= DATE(@start_${s}) AND avg_response_time IS NOT NULL, avg_response_time * total_checks, 0)),
        SUM(IF(day >= DATE(@start_${s}) AND avg_response_time IS NOT NULL, total_checks, 0))
      ) AS avgResponseTime_${s}`,
      `MIN(IF(day >= DATE(@start_${s}), min_response_time, NULL)) AS minResponseTime_${s}`,
      `MAX(IF(day >= DATE(@start_${s}), max_response_time, NULL)) AS maxResponseTime_${s}`,
    ];
  });

  const widestMultiDayStart = Math.min(...multiDayRanges.map(r => r.startDate));
  const dailyQuery = `
    SELECT ${dailyCols.join(',\n      ')}
    FROM \`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\`
    WHERE website_id = @websiteId
      AND user_id = @userId
      AND day >= DATE(@widestStart)
      AND day < DATE(@todayStart)
  `;
  const dailyParams: Record<string, unknown> = {
    websiteId,
    userId,
    widestStart: new Date(widestMultiDayStart),
    todayStart: new Date(todayUtcStart),
  };
  for (const r of multiDayRanges) {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    dailyParams[`start_${s}`] = new Date(r.startDate);
  }

  // Today-slice scan: the existing raw scan, narrowed enough to serve
  // (a) every non-multi-day range from the original request, and (b) a
  // synthetic `__today__` range used to add today's contribution to each
  // multi-day result. Sub-day ranges may have `startDate < todayUtcStart`
  // (e.g. 1d), in which case the scan widens to cover them — still ≤48h
  // total for any defined range.
  const multiDayNames = new Set(multiDayRanges.map(r => r.name));
  const subDayRanges = rangeEntries.filter(r => !multiDayNames.has(r.name));
  const todaySliceDurationMs = Math.max(0, effectiveEndDate - todayUtcStart);
  const todayScanRanges = [
    ...subDayRanges,
    // Later than midnight only when the plan's limit falls inside this last day.
    { name: '__today__', startDate: Math.max(todayUtcStart, widestMultiDayStart), durationMs: todaySliceDurationMs },
  ];

  const [[dailyRows], todayScanResult] = await Promise.all([
    bigquery.query({ query: dailyQuery, params: dailyParams }),
    _runMultiRangeRawScan(websiteId, userId, todayScanRanges, effectiveEndDate),
  ]);

  const dailyRow = (dailyRows[0] ?? {}) as Record<string, number | null>;

  // Sanity check: if the daily summaries table has zero rows for the
  // widest multi-day range, the aggregation hasn't caught up (or the
  // check is too new). Fall back so callers don't get under-counted
  // stats for old days.
  const widestRange = multiDayRanges.reduce((acc, r) => (r.startDate < acc.startDate ? r : acc), multiDayRanges[0]);
  const widestSuffix = widestRange.name.replace(/[^a-z0-9]/g, '');
  if (!Number(dailyRow[`totalChecks_${widestSuffix}`])) {
    return null;
  }

  const todaySlice = todayScanResult['__today__'];
  const result: Record<string, RangeCounts> = {};

  // Sub-day ranges: pass-through from the today-slice scan.
  for (const r of subDayRanges) {
    result[r.name] = todayScanResult[r.name];
  }

  // Multi-day ranges: combine daily-summary aggregate + today's exact slice.
  for (const r of multiDayRanges) {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    const dailyTotal = Number(dailyRow[`totalChecks_${s}`]) || 0;
    const dailyOnline = Number(dailyRow[`onlineChecks_${s}`]) || 0;
    const dailyOffline = Number(dailyRow[`offlineChecks_${s}`]) || 0;
    const dailyAvgRt = Number(dailyRow[`avgResponseTime_${s}`]) || 0;
    const dailyMinRtRaw = dailyRow[`minResponseTime_${s}`];
    const dailyMaxRtRaw = dailyRow[`maxResponseTime_${s}`];
    const dailyMinRt = dailyMinRtRaw != null ? Number(dailyMinRtRaw) : null;
    const dailyMaxRt = dailyMaxRtRaw != null ? Number(dailyMaxRtRaw) : null;

    const totalChecks = dailyTotal + todaySlice.totalChecks;
    const onlineChecks = dailyOnline + todaySlice.onlineChecks;
    const offlineChecks = dailyOffline + todaySlice.offlineChecks;

    // Sample-count-weighted average; min/max combine the daily aggregate
    // bounds with the today slice's exact bounds.
    const todaySamples = todaySlice.responseSampleCount;
    const totalSamples = dailyTotal + todaySamples;
    const avgResponseTime = totalSamples > 0
      ? (dailyAvgRt * dailyTotal + todaySlice.avgResponseTime * todaySamples) / totalSamples
      : 0;
    const todayMinRt = todaySlice.minResponseTime > 0 ? todaySlice.minResponseTime : null;
    const todayMaxRt = todaySlice.maxResponseTime > 0 ? todaySlice.maxResponseTime : null;
    const minResponseTime = [dailyMinRt, todayMinRt].filter((x): x is number => x != null && x > 0).reduce(
      (m, v) => (m === 0 || v < m ? v : m),
      0,
    );
    const maxResponseTime = Math.max(dailyMaxRt ?? 0, todayMaxRt ?? 0);

    result[r.name] = {
      totalChecks,
      onlineChecks,
      offlineChecks,
      // `check_daily_summaries` doesn't track sample count separately;
      // total_checks is a tight upper bound since virtually every row
      // has a non-null response_time.
      responseSampleCount: totalChecks,
      avgResponseTime,
      minResponseTime,
      maxResponseTime,
    };
  }

  return result;
};

// Batch stats interface for multi-website queries
export interface BatchCheckStats {
  websiteId: string;
  totalChecks: number;
  onlineChecks: number;
  offlineChecks: number;
  uptimePercentage: number;
  totalDurationMs: number;
  onlineDurationMs: number;
  offlineDurationMs: number;
  responseSampleCount: number;
  avgResponseTime: number;
  minResponseTime: number;
  maxResponseTime: number;
}

// Batch query for stats across multiple websites in a single query (cost optimized)
export const getCheckStatsBatch = async (
  websiteIds: string[],
  userId: string,
  startDate?: number,
  endDate?: number,
  // How far before the window the seed-row lookup reaches. Callers that already know
  // older rows can't exist (the daily-summary fallback) pass less to scan fewer partitions.
  seedLookbackMs: number = 7 * ONE_DAY_MS
): Promise<BatchCheckStats[]> => {
  if (!websiteIds.length) {
    return [];
  }

  // Limit to prevent excessive scans
  const limitedIds = truncateWebsiteIds(websiteIds, MAX_BATCH_WEBSITES, 'getCheckStatsBatch');

  // This is the raw-table fallback path — cap its lookback far below the 90-day primary
  // (daily-summaries) path so a check missing from summaries can't trigger a 90-day scan.
  const minStartDate = Date.now() - MAX_STATS_FALLBACK_LOOKBACK_MS;
  const effectiveStartDate = Math.max(typeof startDate === 'number' && startDate > 0 ? startDate : 0, minStartDate);
  const effectiveEndDate = typeof endDate === 'number' && endDate > 0 ? endDate : Date.now();

  try {
    const query = `
      WITH range_rows AS (
        SELECT website_id, timestamp, status, response_time, confirmed, maintenance
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id IN UNNEST(@websiteIds)
          AND user_id = @userId
          AND timestamp >= @startDate
          AND timestamp <= @endDate
      ),
      prior_rows AS (
        SELECT website_id, timestamp, status, confirmed, maintenance
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id IN UNNEST(@websiteIds)
          AND user_id = @userId
          AND timestamp < @startDate
          AND timestamp >= @seedStart
        QUALIFY ROW_NUMBER() OVER (PARTITION BY website_id ORDER BY timestamp DESC) = 1
      ),
      seeded AS (
        SELECT website_id, timestamp, status, confirmed, maintenance FROM range_rows
        UNION ALL
        SELECT website_id, @startDate AS timestamp, status, confirmed, maintenance FROM prior_rows
      ),
      ordered AS (
        SELECT
          website_id,
          timestamp,
          CASE
            WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1
            ELSE 0
          END AS is_offline,
          LEAD(timestamp) OVER (PARTITION BY website_id ORDER BY timestamp) AS next_timestamp
        FROM seeded
        WHERE timestamp <= @endDate
      ),
      durations AS (
        SELECT
          website_id,
          is_offline,
          GREATEST(0, UNIX_MILLIS(COALESCE(next_timestamp, @endDate)) - UNIX_MILLIS(timestamp)) AS duration_ms
        FROM ordered
        WHERE timestamp < @endDate
      ),
      agg_counts AS (
        SELECT
          website_id,
          COUNT(*) AS totalChecks,
          COUNTIF(status IN ('online', 'UP', 'REDIRECT')) AS onlineChecks,
          COUNTIF((status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offlineChecks,
          COUNTIF(response_time > 0) AS responseSampleCount,
          AVG(IF(response_time > 0, response_time, NULL)) AS avgResponseTime,
          MIN(IF(response_time > 0, response_time, NULL)) AS minResponseTime,
          MAX(IF(response_time > 0, response_time, NULL)) AS maxResponseTime
        FROM range_rows
        GROUP BY website_id
      ),
      agg_durations AS (
        SELECT
          website_id,
          SUM(duration_ms) AS totalDurationMs,
          SUM(IF(is_offline = 0, duration_ms, 0)) AS onlineDurationMs,
          SUM(IF(is_offline = 1, duration_ms, 0)) AS offlineDurationMs
        FROM durations
        GROUP BY website_id
      )
      SELECT 
        agg_counts.website_id,
        agg_counts.totalChecks,
        agg_counts.onlineChecks,
        agg_counts.offlineChecks,
        agg_counts.responseSampleCount,
        agg_counts.avgResponseTime,
        agg_counts.minResponseTime,
        agg_counts.maxResponseTime,
        COALESCE(agg_durations.totalDurationMs, 0) AS totalDurationMs,
        COALESCE(agg_durations.onlineDurationMs, 0) AS onlineDurationMs,
        COALESCE(agg_durations.offlineDurationMs, 0) AS offlineDurationMs
      FROM agg_counts
      LEFT JOIN agg_durations USING (website_id)
    `;

    const params: Record<string, unknown> = {
      websiteIds: limitedIds,
      userId,
      startDate: new Date(effectiveStartDate),
      endDate: new Date(effectiveEndDate),
      seedStart: new Date(effectiveStartDate - seedLookbackMs),
    };

    const [rows] = await bigquery.query({ query, params, maximumBytesBilled: STATS_MAX_BYTES_BILLED });

    return rows.map((row: Record<string, unknown>) => {
      const totalDurationMs = Number(row.totalDurationMs) || 0;
      const onlineDurationMs = Number(row.onlineDurationMs) || 0;
      const uptimePercentage = totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0;
      
      return {
        websiteId: String(row.website_id || ''),
        totalChecks: Number(row.totalChecks) || 0,
        onlineChecks: Number(row.onlineChecks) || 0,
        offlineChecks: Number(row.offlineChecks) || 0,
        uptimePercentage,
        totalDurationMs,
        onlineDurationMs,
        offlineDurationMs: Number(row.offlineDurationMs) || 0,
        responseSampleCount: Number(row.responseSampleCount) || 0,
        avgResponseTime: Number(row.avgResponseTime) || 0,
        minResponseTime: Number(row.minResponseTime) || 0,
        maxResponseTime: Number(row.maxResponseTime) || 0,
      };
    });
  } catch (error) {
    logger.error('Error querying batch check stats from BigQuery:', error);
    throw error;
  }
};

// Last-24h uptime and average response time for a page of checks
// (GET /v1/public/checks?include=uptime). Same duration-weighted maths as
// getCheckStatsBatch, but the seed-row lookup (the status in force when the
// window opens) is bounded to 1 day before the window, so the scan covers 3 day
// partitions (~31 MiB) instead of 9 (~95 MiB, measured 2026-12-04).
// The runner writes an hourly sample row, so an active check almost always has a
// row in that day: on 2026-12-04, 10 of 4,830 checks with rows in the last 24h had
// none. A check without a seed is measured from its first row inside the window,
// the same path a brand-new check takes. A check with no row in 48h gets no
// figure at all (uptime24h: null), never a guessed one.
// Bytes scanned do not depend on the number of ids (it is a column scan of the
// day partitions), so the cap matches the API's largest page (MAX_CHECKS_PAGE_SIZE).
const LIST_24H_SEED_LOOKBACK_MS = ONE_DAY_MS;
export const LIST_24H_MAX_IDS = 1000;

export const getListUptime24h = async (
  websiteIds: string[],
  userId: string,
): Promise<Map<string, { uptime: number | null; avgResponseTime: number | null }>> => {
  const out = new Map<string, { uptime: number | null; avgResponseTime: number | null }>();
  if (!websiteIds.length) return out;

  const ids = truncateWebsiteIds(websiteIds, LIST_24H_MAX_IDS, 'getListUptime24h');
  const endDate = Date.now();
  const startDate = endDate - ONE_DAY_MS;

  const query = `
    WITH range_rows AS (
      SELECT website_id, timestamp, status, response_time, confirmed, maintenance
      FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
      WHERE website_id IN UNNEST(@websiteIds)
        AND user_id = @userId
        AND timestamp >= @startDate
        AND timestamp <= @endDate
    ),
    prior_rows AS (
      SELECT website_id, timestamp, status, confirmed, maintenance
      FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
      WHERE website_id IN UNNEST(@websiteIds)
        AND user_id = @userId
        AND timestamp < @startDate
        AND timestamp >= @seedStart
      QUALIFY ROW_NUMBER() OVER (PARTITION BY website_id ORDER BY timestamp DESC) = 1
    ),
    seeded AS (
      SELECT website_id, timestamp, status, confirmed, maintenance FROM range_rows
      UNION ALL
      SELECT website_id, @startDate AS timestamp, status, confirmed, maintenance FROM prior_rows
    ),
    ordered AS (
      SELECT
        website_id,
        timestamp,
        CASE
          WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1
          ELSE 0
        END AS is_offline,
        LEAD(timestamp) OVER (PARTITION BY website_id ORDER BY timestamp) AS next_timestamp
      FROM seeded
    ),
    agg_durations AS (
      SELECT
        website_id,
        SUM(GREATEST(0, UNIX_MILLIS(COALESCE(next_timestamp, @endDate)) - UNIX_MILLIS(timestamp))) AS totalDurationMs,
        SUM(IF(is_offline = 0, GREATEST(0, UNIX_MILLIS(COALESCE(next_timestamp, @endDate)) - UNIX_MILLIS(timestamp)), 0)) AS onlineDurationMs
      FROM ordered
      WHERE timestamp < @endDate
      GROUP BY website_id
    ),
    agg_response AS (
      SELECT website_id, AVG(IF(response_time > 0, response_time, NULL)) AS avgResponseTime
      FROM range_rows
      GROUP BY website_id
    )
    SELECT agg_durations.website_id, totalDurationMs, onlineDurationMs, agg_response.avgResponseTime
    FROM agg_durations
    LEFT JOIN agg_response USING (website_id)
  `;

  const [rows] = await bigquery.query({
    query,
    params: {
      websiteIds: ids,
      userId,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      seedStart: new Date(startDate - LIST_24H_SEED_LOOKBACK_MS),
    },
    maximumBytesBilled: STATS_MAX_BYTES_BILLED,
  });

  for (const row of rows as Record<string, unknown>[]) {
    const total = Number(row.totalDurationMs) || 0;
    const online = Number(row.onlineDurationMs) || 0;
    const avg = row.avgResponseTime === null || row.avgResponseTime === undefined ? null : Number(row.avgResponseTime);
    out.set(String(row.website_id || ''), {
      uptime: total > 0 ? (online / total) * 100 : null,
      avgResponseTime: avg !== null && Number.isFinite(avg) ? avg : null,
    });
  }
  return out;
};

export const getLatestCheckStatuses = async (
  userId: string,
  checkIds: string[]
): Promise<BigQueryLatestStatusRow[]> => {
  if (!checkIds.length) {
    return [];
  }

  // Limit scan to last 7 days for partition pruning — we only need the most recent row
  const lookbackDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const query = `
    SELECT website_id, status, response_time, status_code, timestamp
    FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
    WHERE user_id = @userId
      AND website_id IN UNNEST(@checkIds)
      AND timestamp >= @lookbackDate
    QUALIFY ROW_NUMBER() OVER (PARTITION BY website_id ORDER BY timestamp DESC) = 1
  `;

  try {
    const [rows] = await bigquery.query({
      query,
      params: { userId, checkIds, lookbackDate },
    });
    return rows as BigQueryLatestStatusRow[];
  } catch (error) {
    logger.error('Error querying latest statuses from BigQuery:', error);
    return [];
  }
};
