// The nightly purge of history older than each plan's retention (rules in
// history-retention.ts) and the storage and query usage figures.
// Must not import bigquery.ts, which re-exports everything in here.
import * as logger from 'firebase-functions/logger';
import { buildPurgeStatement, type PurgeCandidate, type PurgeRequest } from './history-retention';
import {
  bigquery,
  DATASET_ID,
  TABLE_ID,
  DAILY_SUMMARY_TABLE_ID,
  ensureCheckHistoryTableSchema,
  ensureDailySummaryTableSchema,
} from './bigquery-shared';
import { REPORT_TABLE_ID } from './report-rollup-sql';
import { SLA_TABLE_ID } from './sla-rollup-sql';

// Written by badge-analytics.ts and onboarding.ts, which keep the names to themselves.
const BADGE_VIEWS_TABLE_ID = 'badge_views';
const ONBOARDING_TABLE_ID = 'onboarding_responses';

// The candidate scan reads two columns of every partition older than the shortest
// retention, which grows with Pro history, so it gets more room than the default.
const PURGE_MAX_BYTES_BILLED = String(20 * 1024 * 1024 * 1024); // 20 GiB

const listAccountsByTimestamp = async (
  tableId: string,
  olderThanMs: number,
  floorMs: number,
): Promise<PurgeCandidate[]> => {
  const [rows] = await bigquery.query({
    query: `
      SELECT user_id, UNIX_MILLIS(MIN(timestamp)) AS oldest_ms
      FROM \`${bigquery.projectId}.${DATASET_ID}.${tableId}\`
      WHERE timestamp >= @floor
        AND timestamp < @olderThan
      GROUP BY user_id
    `,
    params: { floor: new Date(floorMs), olderThan: new Date(olderThanMs) },
    maximumBytesBilled: PURGE_MAX_BYTES_BILLED,
  });
  return (rows as Array<{ user_id: string | null; oldest_ms: number }>)
    .filter((r) => r.user_id)
    .map((r) => ({ userId: r.user_id as string, oldestMs: Number(r.oldest_ms) }));
};

/** Accounts with rows in [floorMs, olderThanMs), and the oldest such row of each. */
export const listAccountsWithOldHistory = (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> =>
  listAccountsByTimestamp(TABLE_ID, olderThanMs, floorMs);

/** The same for a table with one row per UTC day. */
const listAccountsWithOldDays = async (
  tableId: string,
  olderThanMs: number,
  floorMs: number,
): Promise<PurgeCandidate[]> => {
  const [rows] = await bigquery.query({
    query: `
      SELECT user_id, UNIX_MILLIS(TIMESTAMP(MIN(day))) AS oldest_ms
      FROM \`${bigquery.projectId}.${DATASET_ID}.${tableId}\`
      WHERE day >= DATE(@floor)
        AND day < DATE(@olderThan)
      GROUP BY user_id
    `,
    params: { floor: new Date(floorMs), olderThan: new Date(olderThanMs) },
  });
  return (rows as Array<{ user_id: string; oldest_ms: number }>)
    .map((r) => ({ userId: r.user_id, oldestMs: Number(r.oldest_ms) }));
};

/** The same for check_daily_summaries. */
export const listAccountsWithOldSummaries = (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> =>
  listAccountsWithOldDays(DAILY_SUMMARY_TABLE_ID, olderThanMs, floorMs);

/**
 * The same for check_report_daily. The report rollup creates that table on its
 * first run; until then there is nothing to purge, which is not a failure.
 */
export const listAccountsWithOldReports = async (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> => {
  try {
    return await listAccountsWithOldDays(REPORT_TABLE_ID, olderThanMs, floorMs);
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (code === 404 && String(message).includes(REPORT_TABLE_ID)) {
      logger.info(`History purge: ${REPORT_TABLE_ID} does not exist yet`);
      return [];
    }
    throw error;
  }
};

/**
 * Delete the rows a purge request names and nothing else. Deciding who is in the
 * request is history-retention.ts. Returns the number of rows deleted.
 */
export const purgeOldCheckHistory = async (request: PurgeRequest): Promise<number> => {
  await ensureCheckHistoryTableSchema();
  return runPurgeStatement(buildPurgeStatement(`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}`, request));
};

/** The same for check_daily_summaries. */
export const purgeOldDailySummaries = async (request: PurgeRequest): Promise<number> => {
  await ensureDailySummaryTableSchema();
  return runPurgeStatement(buildPurgeStatement(`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}`, request, 'day'));
};

/** The same for check_report_daily: its rows hold error texts and addresses from the raw history. */
export const purgeOldReports = (request: PurgeRequest): Promise<number> =>
  runPurgeStatement(buildPurgeStatement(`${bigquery.projectId}.${DATASET_ID}.${REPORT_TABLE_ID}`, request, 'day'));

// The last three tables are not cut per plan. Only the purge of deleted accounts
// (deleted-account-purge.ts) lists and deletes from them.
const purgeTable = (tableId: string, request: PurgeRequest, column: 'timestamp' | 'day'): Promise<number> =>
  runPurgeStatement(buildPurgeStatement(`${bigquery.projectId}.${DATASET_ID}.${tableId}`, request, column));

export const listAccountsInSlaDaily = (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> =>
  listAccountsWithOldDays(SLA_TABLE_ID, olderThanMs, floorMs);
export const purgeSlaDaily = (request: PurgeRequest): Promise<number> => purgeTable(SLA_TABLE_ID, request, 'day');

export const listAccountsInBadgeViews = (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> =>
  listAccountsByTimestamp(BADGE_VIEWS_TABLE_ID, olderThanMs, floorMs);
export const purgeBadgeViews = (request: PurgeRequest): Promise<number> => purgeTable(BADGE_VIEWS_TABLE_ID, request, 'timestamp');

export const listAccountsInOnboarding = (olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]> =>
  listAccountsByTimestamp(ONBOARDING_TABLE_ID, olderThanMs, floorMs);
export const purgeOnboarding = (request: PurgeRequest): Promise<number> => purgeTable(ONBOARDING_TABLE_ID, request, 'timestamp');

const runPurgeStatement = async (statement: ReturnType<typeof buildPurgeStatement>): Promise<number> => {
  const [job] = await bigquery.createQueryJob({ ...statement, maximumBytesBilled: PURGE_MAX_BYTES_BILLED });
  await job.getQueryResults();
  const [metadata] = await job.getMetadata();
  return Number(metadata?.statistics?.query?.numDmlAffectedRows ?? 0);
};

export const getDatabaseUsage = async (): Promise<{
  totalRows: number;
  totalBytes: number;
  activeBytes: number;
  longTermBytes: number;
}> => {
  try {
    const query = `
      SELECT 
        sum(row_count) as total_rows,
        sum(size_bytes) as total_bytes,
        sum(active_logical_bytes) as active_bytes,
        sum(long_term_logical_bytes) as long_term_bytes
      FROM \`exit1-dev.checks.__TABLES__\`
    `;
    
    const [rows] = await bigquery.query({ query });
    const row = rows[0];
    
    return {
      totalRows: Number(row?.total_rows) || 0,
      totalBytes: Number(row?.total_bytes) || 0,
      activeBytes: Number(row?.active_bytes) || 0,
      longTermBytes: Number(row?.long_term_bytes) || 0
    };
  } catch (error) {
    logger.error('Error querying database usage:', error);
    // Return zeros instead of throwing to allow partial stats
    return { totalRows: 0, totalBytes: 0, activeBytes: 0, longTermBytes: 0 };
  }
};

export const getQueryUsage = async (): Promise<{
  totalBytesBilled: number;
  totalBytesProcessed: number;
}> => {
  // Try common regions
  // Add more specific regions if needed
  const regions = ['region-us', 'region-eu', 'region-us-central1', 'region-us-east1', 'region-us-west1'];
  
  let bestResult = { totalBytesBilled: 0, totalBytesProcessed: 0 };
  
  for (const region of regions) {
    try {
      const query = `
        SELECT 
          SUM(total_bytes_billed) as total_bytes_billed,
          SUM(total_bytes_processed) as total_bytes_processed
        FROM \`${region}\`.INFORMATION_SCHEMA.JOBS_BY_PROJECT
        WHERE creation_time >= TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), MONTH)
      `;
      
      const [rows] = await bigquery.query({ query });
      const row = rows[0];
      
      if (row) {
        const billed = Number(row.total_bytes_billed) || 0;
        const processed = Number(row.total_bytes_processed) || 0;
        
        logger.info(`Region ${region}: ${billed} billed, ${processed} processed`);
        
        // If we found usage, assume this is the active region and return
        if (billed > 0 || processed > 0) {
          return {
            totalBytesBilled: billed,
            totalBytesProcessed: processed
          };
        }
        
        // Keep partial result (e.g. 0) if we don't find anything better
        if (bestResult.totalBytesBilled === 0 && bestResult.totalBytesProcessed === 0) {
           bestResult = { totalBytesBilled: billed, totalBytesProcessed: processed };
        }
      }
    } catch (error) {
      // Log warning but continue to next region
      const msg = error instanceof Error ? error.message : String(error);
      // Don't spam logs with "Not found" errors which are expected for unused regions
      if (!msg.includes('Not found') && !msg.includes('404')) {
        logger.warn(`Error querying usage in ${region}:`, msg);
      }
    }
  }
  
  return bestResult;
};
