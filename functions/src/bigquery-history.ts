// Reads of raw check history (check_history_new): pages, export, counts and
// the per-day roll-ups computed from raw rows.
// Must not import bigquery.ts, which re-exports everything in here.
import * as logger from 'firebase-functions/logger';
import {
  bigquery,
  TABLE_ID,
  ensureCheckHistoryTableSchema,
  resolveHistoryStart,
  MAX_BATCH_WEBSITES,
  truncateWebsiteIds,
} from './bigquery-shared';
import { readsPageInTwoQueries } from './history-page-policy';

export interface BigQueryCheckHistoryRow {
  id: string;
  website_id: string;
  user_id: string;
  timestamp: { value: string };
  status: string;
  response_time?: number;
  status_code?: number;
  error?: string;
  dns_ms?: number;
  connect_ms?: number;
  tls_ms?: number;
  ttfb_ms?: number;

  target_hostname?: string;
  target_ip?: string;
  target_ips_json?: string;
  target_ip_family?: number;
  target_country?: string;
  target_region?: string;
  target_city?: string;
  target_latitude?: number;
  target_longitude?: number;
  target_asn?: string;
  target_org?: string;
  target_isp?: string;
  ping_ttl?: number;
  ping_packet_loss?: number;
  cdn_provider?: string;
  edge_pop?: string;
  edge_ray_id?: string;
  edge_headers_json?: string;
  redirect_location?: string;
  response_body_sample?: string;
  maintenance?: boolean;
  // Multi-region (Phase 1 + Phase 2)
  region?: string;
  peer_region?: string;
  peer_status?: 'online' | 'offline';
  peer_response_time?: number;
  peer_status_code?: number;
  peer_checked_at?: { value: string } | string | number;
  peer_reachable?: boolean;
  confirmed?: boolean;
  alert_sent?: boolean;
}

export interface BigQueryLatestStatusRow {
  website_id: string;
  status: string;
  timestamp: unknown;
  response_time?: number;
  status_code?: number;
}

// Minimal columns for list views (optimized for cost).
// confirmed/alert_sent are tiny BOOLs that drive the table's Transient and
// Bell badges; peer_checked_at is the canonical "peer was consulted"
// predicate that drives the Peer badge's PRESENCE. Rich peer detail
// (peer_status, peer_reachable, peer_response_time, peer_status_code,
// peer_region) is deliberately kept OUT of MINIMAL — the tooltip in the
// list view will surface "peer consulted" only; clicking through to the
// detail sheet (which uses FULL_HISTORY_COLUMNS) renders the full peer
// audit panel. This keeps paginated scan bytes close to pre-change levels.
const MINIMAL_HISTORY_COLUMNS = `
  id,
  website_id,
  user_id,
  timestamp,
  status,
  response_time,
  status_code,
  error,
  redirect_location,
  confirmed,
  alert_sent,
  peer_checked_at
`;

// Full columns including all metadata (for detail views)
const FULL_HISTORY_COLUMNS = `
  id,
  website_id,
  user_id,
  timestamp,
  status,
  response_time,
  status_code,
  error,
  dns_ms,
  connect_ms,
  tls_ms,
  ttfb_ms,
  target_hostname,
  target_ip,
  target_ips_json,
  target_ip_family,
  target_country,
  target_region,
  target_city,
  target_latitude,
  target_longitude,
  target_asn,
  target_org,
  target_isp,
  ping_ttl,
  ping_packet_loss,
  cdn_provider,
  edge_pop,
  edge_ray_id,
  edge_headers_json,
  redirect_location,
  response_body_sample,
  region,
  peer_region,
  peer_status,
  peer_response_time,
  peer_status_code,
  peer_checked_at,
  peer_reachable,
  confirmed,
  alert_sent
`;

// Columns for the export on the Logs page: the list view plus which region ran
// the check and what the second region saw. No body samples or edge headers,
// because an export holds thousands of rows.
const EXPORT_HISTORY_COLUMNS = `
  id,
  website_id,
  user_id,
  timestamp,
  status,
  response_time,
  status_code,
  error,
  region,
  peer_region,
  peer_status,
  peer_response_time,
  peer_status_code,
  peer_checked_at,
  peer_reachable
`;

// What the table on the Logs page shows, searches and filters on. Opening a row
// reads the full columns for that one row. Keep in step with LogRow in
// src/pages/LogsBigQuery.tsx.
const TABLE_HISTORY_COLUMNS = `
  id,
  website_id,
  user_id,
  timestamp,
  status,
  response_time,
  status_code,
  error,
  dns_ms,
  connect_ms,
  tls_ms,
  ttfb_ms,
  target_hostname,
  target_ip,
  target_country,
  target_region,
  target_city,
  target_asn,
  target_org,
  cdn_provider,
  edge_pop,
  edge_ray_id,
  peer_status,
  peer_checked_at,
  peer_reachable,
  confirmed,
  alert_sent
`;

export const getCheckHistory = async (
  websiteId: string,
  userId: string,
  limit: number = 100,
  offset: number = 0,
  startDate?: number,
  endDate?: number,
  statusFilter?: string,
  searchTerm?: string,
  includeFullDetails: boolean | 'export' = false
): Promise<BigQueryCheckHistoryRow[]> => {
  try {
    // Full-detail queries select newly added columns (e.g. response_body_sample);
    // ensure schema evolution ran before referencing them, or the SELECT 500s
    // with "Unrecognized name" until the first post-deploy insert adds them.
    if (includeFullDetails) {
      await ensureCheckHistoryTableSchema();
    }
    const columns = includeFullDetails === 'export'
      ? EXPORT_HISTORY_COLUMNS
      : includeFullDetails ? FULL_HISTORY_COLUMNS : MINIMAL_HISTORY_COLUMNS;
    let query = `
      SELECT ${columns}
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId 
        AND user_id = @userId
    `;
    
    const params: Record<string, unknown> = {
      websiteId,
      userId,
      limit,
      offset
    };
    
    // Always bounded below, whatever the caller passed (see resolveHistoryStart).
    query += ` AND timestamp >= @startDate`;
    params.startDate = new Date(resolveHistoryStart(startDate, endDate));
    
    if (endDate && endDate > 0) {
      query += ` AND timestamp <= @endDate`;
      params.endDate = new Date(endDate);
    }
    
    // Add status filtering
    if (statusFilter && statusFilter !== 'all') {
      query += ` AND status = @statusFilter`;
      params.statusFilter = statusFilter;
    }
    
    // Add search term filtering (search in error messages)
    if (searchTerm && searchTerm.trim()) {
      query += ` AND (error LIKE @searchTerm OR status LIKE @searchTerm)`;
      params.searchTerm = `%${searchTerm.trim()}%`;
    }
    
    query += `
      ORDER BY timestamp DESC
      LIMIT @limit
      OFFSET @offset
    `;

    const options = {
      query,
      params,
    };

    const [rows] = await bigquery.query(options);
    return rows;
  } catch (error) {
    logger.error('Error querying check history from BigQuery:', error);
    throw error;
  }
};

/**
 * One page for the table on the Logs page: same rows and order as
 * `getCheckHistory`, with TABLE_HISTORY_COLUMNS. A longer period takes two
 * queries, because that bills far less (see readsPageInTwoQueries).
 * Two rows with the same timestamp are both returned, so the answer can hold
 * more than `limit` rows; `hasNext` is the truth about a next page.
 */
export const getCheckHistoryTablePage = async (
  websiteId: string,
  userId: string,
  limit: number,
  offset: number,
  startDate?: number,
  endDate?: number,
  statusFilter?: string,
  searchTerm?: string
): Promise<{ rows: BigQueryCheckHistoryRow[]; hasNext: boolean }> => {
  try {
    const start = resolveHistoryStart(startDate, endDate);
    const hasEnd = typeof endDate === 'number' && endDate > 0;
    const params: Record<string, unknown> = { websiteId, userId, startDate: new Date(start) };
    let where = `
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND timestamp >= @startDate`;
    if (hasEnd) {
      where += ` AND timestamp <= @endDate`;
      params.endDate = new Date(endDate);
    }
    if (statusFilter && statusFilter !== 'all') {
      where += ` AND status = @statusFilter`;
      params.statusFilter = statusFilter;
    }
    if (searchTerm && searchTerm.trim()) {
      where += ` AND (error LIKE @searchTerm OR status LIKE @searchTerm)`;
      params.searchTerm = `%${searchTerm.trim()}%`;
    }

    // One row more than the page tells whether there is a next page.
    const pageOf = async (columns: string) => {
      const [rows] = await bigquery.query({
        query: `
          SELECT ${columns}
          FROM \`exit1-dev.checks.${TABLE_ID}\`
          ${where}
          ORDER BY timestamp DESC
          LIMIT @limit
          OFFSET @offset
        `,
        params: { ...params, limit: limit + 1, offset },
      });
      return { rows: rows.slice(0, limit), hasNext: rows.length > limit };
    };

    if (!readsPageInTwoQueries(start, hasEnd ? endDate : Date.now(), limit + 1)) {
      return await pageOf(TABLE_HISTORY_COLUMNS);
    }

    const found = await pageOf('timestamp');
    if (found.rows.length === 0) return { rows: [], hasNext: false };

    // The values go back exactly as BigQuery gave them, so none is rounded.
    const timestamps = found.rows.map((row: { timestamp: unknown }) => row.timestamp);
    const [rows] = await bigquery.query({
      query: `
        SELECT ${TABLE_HISTORY_COLUMNS}
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        ${where}
          AND timestamp >= @oldest
          AND timestamp <= @newest
          AND timestamp IN UNNEST(@timestamps)
        ORDER BY timestamp DESC
      `,
      params: { ...params, timestamps, newest: timestamps[0], oldest: timestamps[timestamps.length - 1] },
    });
    return { rows, hasNext: found.hasNext };
  } catch (error) {
    logger.error('Error querying the Logs table from BigQuery:', error);
    throw error;
  }
};

/**
 * User-scoped history scan for CSV export. Unlike `getCheckHistory` (which
 * pages a single website), this returns every row for every check owned by
 * the caller within the given window — minimal columns only, since the CSV
 * surface is meant to be compact and portable.
 *
 * Caller is responsible for enforcing row caps / window caps; this helper
 * just applies `limit` and streams back what it finds.
 */
export const getUserCheckHistoryForExport = async (
  userId: string,
  startDate: number,
  endDate: number,
  limit: number,
): Promise<BigQueryCheckHistoryRow[]> => {
  try {
    const query = `
      SELECT
        id,
        website_id,
        user_id,
        timestamp,
        status,
        response_time,
        status_code,
        error
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE user_id = @userId
        AND timestamp >= @startDate
        AND timestamp <= @endDate
      ORDER BY timestamp DESC
      LIMIT @limit
    `;

    const [rows] = await bigquery.query({
      query,
      params: {
        userId,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        limit,
      },
    });
    return rows;
  } catch (error) {
    logger.error('Error querying user check history for export:', error);
    throw error;
  }
};

export interface DailySummary {
  day: Date; // Start of day (00:00:00)
  hasIssues: boolean; // true if any check that day had DOWN or ERROR status
  totalChecks: number;
  issueCount: number;
  avgResponseTime?: number; // Average response time in milliseconds for the day
}

export const getCheckHistoryDailySummary = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number
): Promise<DailySummary[]> => {
  try {
    // Aggregate by day: check if any entry had issues
    // Issues = (status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)
    //   OR (error IS NOT NULL AND error != '') OR status_code >= 400 OR status_code < 0
    // Note: status_code < 0 catches timeouts and connection errors (e.g., -1)
    // Note: BigQuery stores timestamp as TIMESTAMP, so we use DATE() function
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
      segments AS (
        SELECT
          timestamp AS start_time,
          COALESCE(next_timestamp, @endDate) AS end_time,
          is_offline
        FROM ordered
        WHERE timestamp < @endDate
      ),
      days AS (
        SELECT day
        FROM UNNEST(GENERATE_DATE_ARRAY(DATE(@startDate), DATE(@endDate))) AS day
      ),
      day_bounds AS (
        SELECT
          day,
          TIMESTAMP(day) AS day_start,
          TIMESTAMP(DATE_ADD(day, INTERVAL 1 DAY)) AS day_end
        FROM days
      ),
      issue_days AS (
        SELECT
          day_bounds.day AS day,
          COUNTIF(
            segments.is_offline = 1
            AND segments.start_time < day_bounds.day_end
            AND segments.end_time > day_bounds.day_start
          ) AS issue_count
        FROM day_bounds
        LEFT JOIN segments
          ON segments.start_time < day_bounds.day_end
         AND segments.end_time > day_bounds.day_start
        GROUP BY day_bounds.day
      ),
      daily_counts AS (
        SELECT DATE(timestamp) AS day, COUNT(*) AS total_checks
        FROM range_rows
        GROUP BY day
      ),
      daily_response_time AS (
        SELECT 
          DATE(timestamp) AS day,
          AVG(response_time) AS avg_response_time
        FROM range_rows
        WHERE response_time IS NOT NULL AND response_time > 0
        GROUP BY day
      )
      SELECT
        issue_days.day AS day,
        COALESCE(daily_counts.total_checks, 0) AS total_checks,
        issue_days.issue_count AS issue_count,
        daily_response_time.avg_response_time AS avg_response_time
      FROM issue_days
      LEFT JOIN daily_counts USING(day)
      LEFT JOIN daily_response_time USING(day)
      ORDER BY day ASC
    `;
    
    const params: Record<string, unknown> = {
      websiteId,
      userId,
      startDate: new Date(startDate),
      endDate: new Date(endDate)
    };
    
    const options = {
      query,
      params,
    };
    
    const [rows] = await bigquery.query(options);
    
    logger.info(`Daily summary query returned ${rows.length} rows for website ${websiteId} (date range: ${new Date(startDate).toISOString()} to ${new Date(endDate).toISOString()})`);
    
    const summaries = rows.map((row: { day: { value?: string } | Date | string; total_checks?: number; issue_count?: number; avg_response_time?: number | null }) => {
      // Handle BigQuery DATE type - it returns as { value: string }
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
      const hasIssues = issueCount > 0;
      const avgResponseTime = row.avg_response_time != null && Number.isFinite(Number(row.avg_response_time)) 
        ? Number(row.avg_response_time) 
        : undefined;
      
      // Log all days with data, especially those with issues
      if (hasIssues) {
        logger.info(`Day ${dayDate.toISOString().split('T')[0]}: ${issueCount}/${totalChecks} checks had issues`);
      } else if (totalChecks > 0) {
        logger.debug(`Day ${dayDate.toISOString().split('T')[0]}: ${totalChecks} checks, all online`);
      }
      
      return {
        day: dayDate,
        hasIssues,
        totalChecks,
        issueCount,
        avgResponseTime,
      };
    });
    
    // Log summary
    const daysWithIssues = summaries.filter(s => s.hasIssues).length;
    logger.info(`Daily summary: ${daysWithIssues} days with issues out of ${summaries.length} days with data`);
    
    return summaries;
  } catch (error) {
    logger.error('Error querying daily summary from BigQuery:', error);
    throw error;
  }
};

export const getCheckHistoryCount = async (
  websiteId: string,
  userId: string,
  startDate?: number,
  endDate?: number,
  statusFilter?: string,
  searchTerm?: string
): Promise<number> => {
  try {
    let query = `
      SELECT COUNT(*) as count
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId 
        AND user_id = @userId
    `;
    
    const params: Record<string, unknown> = {
      websiteId,
      userId
    };
    
    // Always bounded below, whatever the caller passed (see resolveHistoryStart).
    query += ` AND timestamp >= @startDate`;
    params.startDate = new Date(resolveHistoryStart(startDate, endDate));
    
    if (endDate && endDate > 0) {
      query += ` AND timestamp <= @endDate`;
      params.endDate = new Date(endDate);
    }
    
    // Add status filtering
    if (statusFilter && statusFilter !== 'all') {
      query += ` AND status = @statusFilter`;
      params.statusFilter = statusFilter;
    }
    
    // Add search term filtering (search in error messages)
    if (searchTerm && searchTerm.trim()) {
      query += ` AND (error LIKE @searchTerm OR status LIKE @searchTerm)`;
      params.searchTerm = `%${searchTerm.trim()}%`;
    }
    
    const options = {
      query,
      params,
    };

    const [rows] = await bigquery.query(options);
    return Number(rows[0]?.count || 0);
  } catch (error) {
    logger.error('Error querying check history count from BigQuery:', error);
    throw error;
  }
};

// Maximum rows to return for stats queries to prevent unbounded scans
const MAX_STATS_ROWS = 50000;

// Function to get check history for statistics (with time range) - uses minimal columns
export const getCheckHistoryForStats = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number,
  limit: number = MAX_STATS_ROWS
): Promise<BigQueryCheckHistoryRow[]> => {
  try {
    const safeEndDate = typeof endDate === 'number' && Number.isFinite(endDate) && endDate > 0 ? endDate : Date.now();
    // Only fetch columns needed for stats calculations
    const query = `
      SELECT 
        id,
        website_id,
        user_id,
        timestamp,
        status,
        response_time,
        status_code,
        error
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId 
        AND user_id = @userId
        AND timestamp >= @startDate
        AND timestamp <= @endDate
      ORDER BY timestamp DESC
      LIMIT @limit
    `;
    
    const params: Record<string, unknown> = {
      websiteId,
      userId,
      // A start of 0 (or anything else unusable) used to read every partition.
      startDate: new Date(resolveHistoryStart(startDate, safeEndDate)),
      endDate: new Date(safeEndDate),
      limit: Math.min(limit, MAX_STATS_ROWS),
    };

    const options = {
      query,
      params,
    };

    const [rows] = await bigquery.query(options);
    return rows;
  } catch (error) {
    logger.error('Error querying check history for stats from BigQuery:', error);
    throw error;
  }
};

// Batch daily summary type for multiple checks
export interface BatchDailySummary {
  websiteId: string;
  day: Date;
  hasIssues: boolean;
  totalChecks: number;
  issueCount: number;
  onlineChecks: number;
  offlineChecks: number;
}

// Batch query for daily summaries across multiple checks in a single query (cost optimized)
export const getCheckHistoryDailySummaryBatch = async (
  websiteIds: string[],
  userId: string,
  startDate: number,
  endDate: number
): Promise<Map<string, BatchDailySummary[]>> => {
  if (!websiteIds.length) {
    return new Map();
  }

  // Limit to prevent excessive scans
  const limitedIds = truncateWebsiteIds(websiteIds, MAX_BATCH_WEBSITES, 'getCheckHistoryDailySummaryBatch');

  try {
    const query = `
      WITH range_rows AS (
        SELECT website_id, timestamp, status, confirmed, maintenance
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
          AND timestamp >= TIMESTAMP_SUB(@startDate, INTERVAL 7 DAY)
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
      segments AS (
        SELECT
          website_id,
          timestamp AS start_time,
          COALESCE(next_timestamp, @endDate) AS end_time,
          is_offline
        FROM ordered
        WHERE timestamp < @endDate
      ),
      days AS (
        SELECT day
        FROM UNNEST(GENERATE_DATE_ARRAY(DATE(@startDate), DATE(@endDate))) AS day
      ),
      day_bounds AS (
        SELECT
          day,
          TIMESTAMP(day) AS day_start,
          TIMESTAMP(DATE_ADD(day, INTERVAL 1 DAY)) AS day_end
        FROM days
      ),
      issue_days AS (
        SELECT
          segments.website_id,
          day_bounds.day AS day,
          COUNTIF(
            segments.is_offline = 1
            AND segments.start_time < day_bounds.day_end
            AND segments.end_time > day_bounds.day_start
          ) AS issue_count
        FROM day_bounds
        CROSS JOIN (SELECT DISTINCT website_id FROM seeded) AS websites
        LEFT JOIN segments
          ON segments.website_id = websites.website_id
          AND segments.start_time < day_bounds.day_end
          AND segments.end_time > day_bounds.day_start
        GROUP BY segments.website_id, day_bounds.day
      ),
      daily_counts AS (
        SELECT
          website_id,
          DATE(timestamp) AS day,
          COUNT(*) AS total_checks,
          COUNTIF(status IN ('online', 'UP', 'REDIRECT')) AS online_checks,
          COUNTIF((status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offline_checks
        FROM range_rows
        GROUP BY website_id, day
      )
      SELECT
        issue_days.website_id,
        issue_days.day AS day,
        COALESCE(daily_counts.total_checks, 0) AS total_checks,
        COALESCE(daily_counts.online_checks, 0) AS online_checks,
        COALESCE(daily_counts.offline_checks, 0) AS offline_checks,
        issue_days.issue_count AS issue_count
      FROM issue_days
      LEFT JOIN daily_counts
        ON issue_days.website_id = daily_counts.website_id
        AND issue_days.day = daily_counts.day
      WHERE issue_days.website_id IS NOT NULL
      ORDER BY issue_days.website_id, issue_days.day ASC
    `;
    
    const params: Record<string, unknown> = {
      websiteIds: limitedIds,
      userId,
      startDate: new Date(startDate),
      endDate: new Date(endDate)
    };
    
    const [rows] = await bigquery.query({ query, params });
    
    // Group results by websiteId
    const resultMap = new Map<string, BatchDailySummary[]>();
    
    for (const row of rows as Array<{ website_id: string; day: { value?: string } | Date | string; total_checks?: number; issue_count?: number; online_checks?: number; offline_checks?: number }>) {
      const websiteId = String(row.website_id || '');
      if (!websiteId) continue;

      // Handle BigQuery DATE type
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
      const hasIssues = issueCount > 0;

      if (!resultMap.has(websiteId)) {
        resultMap.set(websiteId, []);
      }

      resultMap.get(websiteId)!.push({
        websiteId,
        day: dayDate,
        hasIssues,
        totalChecks,
        issueCount,
        onlineChecks,
        offlineChecks,
      });
    }
    
    logger.info(`Batch daily summary query returned data for ${resultMap.size} websites`);
    return resultMap;
  } catch (error) {
    logger.error('Error querying batch daily summary from BigQuery:', error);
    throw error;
  }
};
