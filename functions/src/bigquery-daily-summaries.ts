// The pre-aggregated daily summaries table (check_daily_summaries): the nightly
// aggregation, the backfill and the reads that fall back to raw history.
// Holds the negative cache of checks without summary rows: one instance, here.
// Must not import bigquery.ts, which re-exports everything in here.
import * as logger from 'firebase-functions/logger';
import { CONFIG } from './config';
import { chunkIds, rawFallbackStart, SUMMARY_QUERY_CHUNK, MAX_SUMMARY_WEBSITES } from './summary-batching';
import { buildDailySummaryMergeSql } from './daily-summary-sql';
import {
  bigquery,
  DATASET_ID,
  DAILY_SUMMARY_TABLE_ID,
  ensureDailySummaryTableSchema,
  ONE_DAY_MS,
  MAX_BATCH_WEBSITES,
  truncateWebsiteIds,
  resolveHistoryStart,
} from './bigquery-shared';
import { getCheckHistoryDailySummary, getCheckHistoryDailySummaryBatch } from './bigquery-history';
import type { DailySummary, BatchDailySummary } from './bigquery-history';
import { getCheckStatsBatch } from './bigquery-stats';
import type { BatchCheckStats } from './bigquery-stats';

// In-memory negative cache: website_ids known to have no summary rows (new/idle checks).
// Keyed `userId|websiteId` → expiry ms. Skips the raw fallback for these so an empty check
// isn't re-scanned on every dashboard refresh. Per-instance (warm instances absorb most
// repeats); entries naturally expire once a check starts producing daily summaries.
// Kept at 1h on purpose: the cache cannot tell an idle check from a brand-new one whose
// first probe row hasn't landed yet, and a longer TTL would leave a new check's stats
// blank for hours. The fallback it guards now scans only ~3 day partitions anyway.
const NO_DATA_NEG_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const noSummaryDataNegCache = new Map<string, number>();
const negCacheKey = (userId: string, websiteId: string) => `${userId}|${websiteId}`;

// ============================================================================
// PRE-AGGREGATED DAILY SUMMARIES
// ============================================================================
// These functions support a pre-aggregated daily summaries table that reduces
// timeline view query costs by 80-90% by avoiding real-time aggregation.

export interface PreAggregatedDailySummary {
  website_id: string;
  user_id: string;
  day: Date;
  total_checks: number;
  online_checks: number;
  offline_checks: number;
  issue_count: number;
  has_issues: boolean;
  avg_response_time: number | null;
  min_response_time: number | null;
  max_response_time: number | null;
  aggregated_at: Date;
}

/**
 * Aggregates daily summaries for a specific date and inserts them into the summaries table.
 * This should be called by a scheduled function once per day (e.g., at midnight UTC).
 * 
 * @param targetDate - The date to aggregate (defaults to yesterday)
 */
export const aggregateDailySummaries = async (targetDate?: Date): Promise<number> => {
  await ensureDailySummaryTableSchema();

  // Default to yesterday if no date provided
  const date = targetDate || new Date(Date.now() - 24 * 60 * 60 * 1000);
  // Use UTC dates to ensure consistent day boundaries regardless of local timezone
  const dayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  try {
    const params = {
      dayStart,
      dayEnd,
    };

    // An upsert, so re-running for the same day adds no duplicates.
    const [job] = await bigquery.createQueryJob({ query: buildDailySummaryMergeSql(), params });
    // Wait for the job to finish before reading stats. createQueryJob resolves as
    // soon as the job is *created* (still RUNNING), so numDmlAffectedRows isn't
    // populated yet — reading it immediately reports 0 even on a successful MERGE.
    await job.getQueryResults();
    const [metadata] = await job.getMetadata();
    const rowsAffected = Number(metadata.statistics?.query?.numDmlAffectedRows || 0);

    logger.info(`Daily summary aggregation completed for ${dayStart.toISOString().split('T')[0]}: ${rowsAffected} rows upserted`);
    return rowsAffected;
  } catch (error) {
    logger.error('Error aggregating daily summaries:', error);
    throw error;
  }
};

/**
 * Query pre-aggregated daily summaries for a website.
 * Falls back to real-time aggregation if pre-aggregated data is not available.
 * 
 * @param websiteId - The website ID to query
 * @param userId - The user ID
 * @param startDate - Start of the date range (timestamp)
 * @param endDate - End of the date range (timestamp)
 * @returns Array of daily summaries
 */
export const getPreAggregatedDailySummary = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number
): Promise<DailySummary[]> => {
  try {
    await ensureDailySummaryTableSchema();

    const query = `
      SELECT
        day,
        total_checks,
        issue_count,
        has_issues,
        avg_response_time
      FROM \`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\`
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND day >= DATE(@startDate)
        AND day <= DATE(@endDate)
      ORDER BY day ASC
    `;

    const params = {
      websiteId,
      userId,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
    };

    const [rows] = await bigquery.query({ query, params });

    if (rows.length === 0) {
      // No pre-aggregated data available, fall back to real-time aggregation
      logger.info(`No pre-aggregated data for website ${websiteId}, falling back to real-time aggregation`);
      return getCheckHistoryDailySummary(websiteId, userId, startDate, endDate);
    }

    return rows.map((row: { 
      day: { value?: string } | Date | string; 
      total_checks?: number; 
      issue_count?: number; 
      has_issues?: boolean;
      avg_response_time?: number | null;
    }) => {
      let dayDate: Date;
      if (row.day instanceof Date) {
        dayDate = row.day;
      } else if (typeof row.day === 'object' && row.day !== null && 'value' in row.day) {
        dayDate = new Date((row.day as { value: string }).value);
      } else {
        dayDate = new Date(row.day as string);
      }

      const issueCount = Number(row.issue_count || 0);
      const totalChecks = Number(row.total_checks || 0);
      const hasIssues = row.has_issues ?? issueCount > 0;
      const avgResponseTime = row.avg_response_time != null && Number.isFinite(Number(row.avg_response_time)) 
        ? Number(row.avg_response_time) 
        : undefined;

      return {
        day: dayDate,
        hasIssues,
        totalChecks,
        issueCount,
        avgResponseTime,
      };
    });
  } catch (error) {
    // If the table doesn't exist or query fails, fall back to real-time aggregation
    logger.warn('Pre-aggregated daily summary query failed, falling back to real-time:', error);
    return getCheckHistoryDailySummary(websiteId, userId, startDate, endDate);
  }
};

/**
 * Get uptime % from pre-aggregated daily summaries (check_daily_summaries).
 * Scans ~12 MB instead of ~92 MB compared to getCheckStatsBatch on check_history_new.
 * Returns the same BatchCheckStats shape for drop-in replacement.
 * The caller holds startDate inside the account's plan (planHistoryFloorMs).
 */
export const getUptimeFromDailySummaries = async (
  websiteIds: string[],
  userId: string,
  startDate: number,
  endDate?: number
): Promise<BatchCheckStats[]> => {
  if (!websiteIds.length) return [];

  const limitedIds = truncateWebsiteIds(websiteIds, MAX_SUMMARY_WEBSITES, 'getUptimeFromDailySummaries');
  const effectiveStart = resolveHistoryStart(startDate, endDate);
  const effectiveEnd = typeof endDate === 'number' && endDate > 0 ? endDate : Date.now();

  try {
    await ensureDailySummaryTableSchema();

    const query = `
      SELECT
        website_id,
        SUM(online_checks) AS online_checks,
        SUM(offline_checks) AS offline_checks,
        SUM(total_checks) AS total_checks,
        SAFE_DIVIDE(SUM(online_checks), SUM(total_checks)) * 100 AS uptime_percentage,
        AVG(avg_response_time) AS avg_response_time,
        MIN(min_response_time) AS min_response_time,
        MAX(max_response_time) AS max_response_time
      FROM \`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\`
      WHERE website_id IN UNNEST(@websiteIds)
        AND user_id = @userId
        AND day >= DATE(@startDate)
        AND day <= DATE(@endDate)
      GROUP BY website_id
    `;

    // Chunked, not truncated: every requested id must get an answer.
    const rowChunks = await Promise.all(
      chunkIds(limitedIds, SUMMARY_QUERY_CHUNK).map(async (idChunk) => {
        const [chunkRows] = await bigquery.query({
          query,
          params: {
            websiteIds: idChunk,
            userId,
            startDate: new Date(effectiveStart),
            endDate: new Date(effectiveEnd),
          },
        });
        return chunkRows;
      })
    );
    const rows = rowChunks.flat();

    const results = rows.map((row: Record<string, unknown>) => {
      const totalChecks = Number(row.total_checks) || 0;
      const onlineChecks = Number(row.online_checks) || 0;
      const offlineChecks = Number(row.offline_checks) || 0;
      const uptimePercentage = Number(row.uptime_percentage) || 0;

      return {
        websiteId: String(row.website_id || ''),
        totalChecks,
        onlineChecks,
        offlineChecks,
        uptimePercentage,
        // Duration fields not available from daily summaries — use count-based approximation
        totalDurationMs: 0,
        onlineDurationMs: 0,
        offlineDurationMs: 0,
        responseSampleCount: totalChecks,
        avgResponseTime: Number(row.avg_response_time) || 0,
        minResponseTime: Number(row.min_response_time) || 0,
        maxResponseTime: Number(row.max_response_time) || 0,
      } as BatchCheckStats;
    });

    // Fall back to the raw history table for any IDs missing from daily summaries, but:
    //  - skip checks recently confirmed to have no data (negative cache), and
    //  - isolate the fallback so a bytes-ceiling error yields empty stats for the missing
    //    checks instead of cascading into the catch-all that re-scans EVERY id.
    const foundIds = new Set(results.map(r => r.websiteId));
    const now = Date.now();
    const missingIds = limitedIds.filter(id => {
      if (foundIds.has(id)) return false;
      const exp = noSummaryDataNegCache.get(negCacheKey(userId, id));
      if (exp && exp > now) return false; // known-empty, skip the raw scan
      return true;
    });
    // Only the days the summary job may not have written yet (yesterday and today, UTC)
    // can hold raw rows for a check with no summary row, so the fallback scans just those
    // (~31 MiB instead of ~400 MiB for a 30-day window). A window that ends before them
    // has nothing to find.
    const fallbackStart = rawFallbackStart(effectiveStart, now);
    if (missingIds.length > 0 && fallbackStart < effectiveEnd) {
      try {
        const fallbackResults = await getCheckStatsBatch(missingIds, userId, fallbackStart, effectiveEnd, ONE_DAY_MS);
        results.push(...fallbackResults);
        // Any still-missing id genuinely has no recent data. Negative-cache it so repeated
        // dashboard refreshes don't re-scan the raw table for an empty check. Only ids the
        // fallback actually queried count: getCheckStatsBatch keeps the first
        // MAX_BATCH_WEBSITES, and an id past that cap was never looked at.
        const fallbackFound = new Set(fallbackResults.map(r => r.websiteId));
        for (const id of missingIds.slice(0, MAX_BATCH_WEBSITES)) {
          if (!fallbackFound.has(id)) {
            noSummaryDataNegCache.set(negCacheKey(userId, id), now + NO_DATA_NEG_CACHE_TTL_MS);
          }
        }
      } catch (fallbackError) {
        // maximumBytesBilled exceeded or transient failure: return what we have from
        // daily summaries rather than failing the whole batch.
        logger.warn('getUptimeFromDailySummaries: raw fallback failed; returning summary-only results', {
          missing: missingIds.length,
          error: (fallbackError as Error)?.message ?? String(fallbackError),
        });
      }
    }

    return results;
  } catch (error) {
    // Fall back to full check_history_new query on failure
    logger.warn('getUptimeFromDailySummaries failed, falling back to getCheckStatsBatch:', error);
    return getCheckStatsBatch(websiteIds, userId, startDate, endDate);
  }
};

/**
 * Batch query pre-aggregated daily summaries for multiple websites.
 * Replaces getCheckHistoryDailySummaryBatch for heartbeat views.
 * Scans check_daily_summaries (~12 MB) instead of check_history_new (~800 MB).
 */
export const getPreAggregatedDailySummaryBatch = async (
  websiteIds: string[],
  userId: string,
  startDate: number,
  endDate: number
): Promise<Map<string, BatchDailySummary[]>> => {
  if (!websiteIds.length) return new Map();

  const limitedIds = truncateWebsiteIds(websiteIds, MAX_SUMMARY_WEBSITES, 'getPreAggregatedDailySummaryBatch');

  try {
    await ensureDailySummaryTableSchema();

    const query = `
      SELECT
        website_id, day, total_checks, online_checks, offline_checks, issue_count, has_issues
      FROM \`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\`
      WHERE website_id IN UNNEST(@websiteIds)
        AND user_id = @userId
        AND day >= DATE(@startDate)
        AND day <= DATE(@endDate)
      ORDER BY website_id, day ASC
    `;

    // Chunked, not truncated: a status page showing 40 checks must get 40 histories back.
    const rowChunks = await Promise.all(
      chunkIds(limitedIds, SUMMARY_QUERY_CHUNK).map(async (idChunk) => {
        const [chunkRows] = await bigquery.query({
          query,
          params: {
            websiteIds: idChunk,
            userId,
            startDate: new Date(startDate),
            endDate: new Date(endDate),
          },
        });
        return chunkRows;
      })
    );
    const rows = rowChunks.flat();

    const resultMap = new Map<string, BatchDailySummary[]>();

    for (const row of rows as Array<{
      website_id: string;
      day: { value?: string } | Date | string;
      total_checks?: number;
      online_checks?: number;
      offline_checks?: number;
      issue_count?: number;
      has_issues?: boolean;
    }>) {
      const websiteId = String(row.website_id);

      let dayDate: Date;
      if (row.day instanceof Date) {
        dayDate = row.day;
      } else if (typeof row.day === 'object' && row.day !== null && 'value' in row.day) {
        dayDate = new Date((row.day as { value: string }).value);
      } else {
        dayDate = new Date(row.day as string);
      }

      const issueCount = Number(row.issue_count || 0);
      const totalChecks = Number(row.total_checks || 0);
      const onlineChecks = Number(row.online_checks || 0);
      const offlineChecks = Number(row.offline_checks || 0);
      const hasIssues = row.has_issues ?? issueCount > 0;

      const entry: BatchDailySummary = {
        websiteId,
        day: dayDate,
        hasIssues,
        totalChecks,
        issueCount,
        onlineChecks,
        offlineChecks,
      };

      const existing = resultMap.get(websiteId);
      if (existing) {
        existing.push(entry);
      } else {
        resultMap.set(websiteId, [entry]);
      }
    }

    return resultMap;
  } catch (error) {
    // Fall back to full check_history_new query on failure
    logger.warn('getPreAggregatedDailySummaryBatch failed, falling back to getCheckHistoryDailySummaryBatch:', error);
    return getCheckHistoryDailySummaryBatch(websiteIds, userId, startDate, endDate);
  }
};

// Delay between backfill operations to avoid BigQuery DML rate limits (20 concurrent DML statements)
const BACKFILL_DELAY_MS = 3000; // 3 seconds between days

/**
 * Backfill pre-aggregated daily summaries for a date range.
 * Useful for initial setup or when re-aggregating historical data.
 * 
 * Works in whole UTC days, both ends included. `message` says which days were left out.
 *
 * @param startDate - Start date for backfill
 * @param endDate - End date for backfill (defaults to yesterday)
 */
export const backfillDailySummaries = async (
  startDate: Date,
  endDate?: Date
): Promise<{ daysProcessed: number; totalRows: number; message?: string }> => {
  const utcMidnight = (ms: number) => Math.floor(ms / ONE_DAY_MS) * ONE_DAY_MS;
  const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const firstAsked = utcMidnight(startDate.getTime());
  const end = new Date(utcMidnight(endDate?.getTime() ?? Date.now() - ONE_DAY_MS));
  // Past the shortest plan retention some raw history is purged, and this upsert would
  // replace a good row with one built from what is left. Those days are never rebuilt here.
  const oldestWholeDay = utcMidnight(Date.now() - CONFIG.getHistoryRetentionDaysForTier('free') * ONE_DAY_MS) + ONE_DAY_MS;
  let message: string | undefined;
  if (firstAsked < oldestWholeDay) {
    message = end.getTime() < oldestWholeDay
      ? `Nothing rebuilt: ${isoDay(firstAsked)} to ${isoDay(end.getTime())} is too old. Raw history is only whole for every plan from ${isoDay(oldestWholeDay)}.`
      : `Days before ${isoDay(oldestWholeDay)} were left alone: raw history from then is not whole for every plan.`;
    logger.warn(`Backfill: ${message}`);
  }
  let currentDate = new Date(Math.max(firstAsked, oldestWholeDay));
  let daysProcessed = 0;
  let totalRows = 0;
  let consecutiveErrors = 0;
  const MAX_CONSECUTIVE_ERRORS = 5;

  while (currentDate <= end) {
    try {
      const rows = await aggregateDailySummaries(currentDate);
      totalRows += rows;
      daysProcessed++;
      consecutiveErrors = 0; // Reset on success
      logger.info(`Backfill: processed ${currentDate.toISOString().split('T')[0]} (${rows} rows)`);
    } catch (error) {
      consecutiveErrors++;
      logger.error(`Backfill failed for ${currentDate.toISOString().split('T')[0]}:`, error);
      
      // If we hit too many consecutive errors, wait longer
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        logger.warn(`Too many consecutive errors (${consecutiveErrors}), waiting 30s before retry...`);
        await new Promise(resolve => setTimeout(resolve, 30000));
        consecutiveErrors = 0;
      }
    }

    // Move to next day
    currentDate = new Date(currentDate.getTime() + 24 * 60 * 60 * 1000);
    
    // Add delay between days to avoid DML rate limits
    if (currentDate <= end) {
      await new Promise(resolve => setTimeout(resolve, BACKFILL_DELAY_MS));
    }
  }

  logger.info(`Backfill completed: ${daysProcessed} days, ${totalRows} total rows`);
  return { daysProcessed, totalRows, ...(message ? { message } : {}) };
};
