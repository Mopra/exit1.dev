// Report queries over raw check history: incident intervals, response time
// buckets, the combined report metrics and the incidents of one hour.
// Must not import bigquery.ts, which re-exports everything in here.
import * as logger from 'firebase-functions/logger';
import { bigquery, TABLE_ID, MAX_INCIDENT_LOOKBACK_MS } from './bigquery-shared';
import type { BigQueryCheckHistoryRow } from './bigquery-history';

export interface BigQueryIncidentIntervalRow {
  started_at_ms: number;
  ended_at_ms: number;
}

export const getIncidentIntervals = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number
): Promise<BigQueryIncidentIntervalRow[]> => {
  // Enforce maximum incident lookback to reduce expensive scans
  // If date range exceeds MAX_INCIDENT_LOOKBACK_MS, adjust startDate
  const now = Date.now();
  const maxLookbackStart = now - MAX_INCIDENT_LOOKBACK_MS;
  const effectiveStartDate = Math.max(startDate, maxLookbackStart);
  
  // If the entire range is beyond the lookback window, return empty
  if (effectiveStartDate >= endDate) {
    return [];
  }

  try {
    const query = `
      WITH range_rows AS (
        SELECT timestamp, status, confirmed, maintenance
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
      base AS (
        SELECT
          timestamp,
          CASE
            WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1
            ELSE 0
          END AS is_offline,
          LAG(
            CASE
              WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1
              ELSE 0
            END
          ) OVER (ORDER BY timestamp) AS prev_is_offline
        FROM seeded
        WHERE timestamp <= @endDate
      ),
      segmented AS (
        SELECT
          timestamp,
          is_offline,
          SUM(
            CASE
              WHEN prev_is_offline IS NULL OR is_offline != prev_is_offline THEN 1
              ELSE 0
            END
          ) OVER (ORDER BY timestamp) AS segment_id
        FROM base
      ),
      segments AS (
        SELECT
          segment_id,
          is_offline,
          MIN(timestamp) AS start_time
        FROM segmented
        GROUP BY segment_id, is_offline
      ),
      all_segments AS (
        SELECT
          segment_id,
          is_offline,
          start_time,
          LEAD(start_time) OVER (ORDER BY start_time) AS next_start_time
        FROM segments
      )
      SELECT
        UNIX_MILLIS(start_time) AS started_at_ms,
        UNIX_MILLIS(COALESCE(next_start_time, @endDate)) AS ended_at_ms
      FROM all_segments
      WHERE is_offline = 1
      ORDER BY started_at_ms ASC
    `;

    const params: Record<string, unknown> = {
      websiteId,
      userId,
      startDate: new Date(effectiveStartDate),
      endDate: new Date(endDate),
    };

    const [rows] = await bigquery.query({ query, params });
    return rows as BigQueryIncidentIntervalRow[];
  } catch (error) {
    logger.error('Error querying incident intervals from BigQuery:', error);
    throw error;
  }
};

export interface BigQueryResponseTimeBucketRow {
  bucket_start_ms: number;
  avg_response_time: number;
  sample_count: number;
}

export const getResponseTimeBuckets = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number,
  bucketSizeMs: number
): Promise<BigQueryResponseTimeBucketRow[]> => {
  try {
    const query = `
      SELECT
        DIV(UNIX_MILLIS(timestamp), @bucketSizeMs) * @bucketSizeMs AS bucket_start_ms,
        AVG(response_time) AS avg_response_time,
        COUNT(response_time) AS sample_count
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND timestamp >= @startDate
        AND timestamp <= @endDate
        AND response_time IS NOT NULL
        AND response_time > 0
      GROUP BY bucket_start_ms
      ORDER BY bucket_start_ms ASC
    `;

    const params: Record<string, unknown> = {
      websiteId,
      userId,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      bucketSizeMs,
    };

    const [rows] = await bigquery.query({ query, params });
    return rows as BigQueryResponseTimeBucketRow[];
  } catch (error) {
    logger.error('Error querying response time buckets from BigQuery:', error);
    throw error;
  }
};

// Combined report metrics result interface
export interface CombinedReportMetrics {
  stats: {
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
  };
  incidents: BigQueryIncidentIntervalRow[];
  responseTimeBuckets: BigQueryResponseTimeBucketRow[];
}

/**
 * Combined query that fetches stats, incidents, and response time buckets in a SINGLE table scan.
 * This replaces 3-5 separate queries that each scanned the full date range.
 * Cost reduction: ~60-80% fewer bytes scanned.
 */
export const getReportMetricsCombined = async (
  websiteId: string,
  userId: string,
  startDate: number,
  endDate: number,
  bucketSizeMs: number
): Promise<CombinedReportMetrics> => {
  // Enforce maximum lookback to reduce expensive scans
  const now = Date.now();
  const maxLookbackStart = now - MAX_INCIDENT_LOOKBACK_MS;
  const effectiveStartDate = Math.max(startDate, maxLookbackStart);
  
  // If the entire range is beyond the lookback window, return empty metrics
  if (effectiveStartDate >= endDate) {
    return {
      stats: {
        totalChecks: 0,
        onlineChecks: 0,
        offlineChecks: 0,
        uptimePercentage: 0,
        totalDurationMs: 0,
        onlineDurationMs: 0,
        offlineDurationMs: 0,
        responseSampleCount: 0,
        avgResponseTime: 0,
        minResponseTime: 0,
        maxResponseTime: 0,
      },
      incidents: [],
      responseTimeBuckets: [],
    };
  }

  try {
    // Single query that computes all metrics in one scan
    // Uses a single CTE for the base data, then computes stats, incidents, and buckets
    const query = `
      WITH
      -- Fetch all rows in the date range
      range_rows AS (
        SELECT timestamp, status, response_time, confirmed, maintenance, 0 AS is_seed
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id = @websiteId
          AND user_id = @userId
          AND timestamp >= @startDate
          AND timestamp <= @endDate
      ),
      -- Get the most recent row before the start date (for duration seeding)
      prior_row AS (
        SELECT timestamp, status, CAST(NULL AS FLOAT64) AS response_time, confirmed, maintenance, 1 AS is_seed
        FROM \`exit1-dev.checks.${TABLE_ID}\`
        WHERE website_id = @websiteId
          AND user_id = @userId
          AND timestamp < @startDate
          AND timestamp >= TIMESTAMP_SUB(@startDate, INTERVAL 7 DAY)
        ORDER BY timestamp DESC
        LIMIT 1
      ),
      -- Combine range rows with prior row seed
      base_data AS (
        SELECT * FROM range_rows
        UNION ALL
        SELECT * FROM prior_row
      ),
      -- Seed the prior row with the startDate for duration calculation
      seeded AS (
        SELECT
          CASE WHEN is_seed = 1 THEN @startDate ELSE timestamp END AS timestamp,
          status,
          response_time, confirmed, maintenance,
          is_seed
        FROM base_data
      ),
      -- Add offline flag and next timestamp for duration calculation
      with_lead AS (
        SELECT
          timestamp,
          status,
          response_time,
          is_seed, confirmed, maintenance,
          CASE WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1 ELSE 0 END AS is_offline,
          LEAD(timestamp) OVER (ORDER BY timestamp) AS next_timestamp,
          LAG(CASE WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1 ELSE 0 END) OVER (ORDER BY timestamp) AS prev_is_offline
        FROM seeded
        WHERE timestamp <= @endDate
      ),
      -- Calculate durations
      durations AS (
        SELECT
          is_offline,
          GREATEST(0, UNIX_MILLIS(COALESCE(next_timestamp, @endDate)) - UNIX_MILLIS(timestamp)) AS duration_ms
        FROM with_lead
        WHERE timestamp < @endDate
      ),
      -- Aggregate stats from range rows only (exclude seed row)
      agg_counts AS (
        SELECT
          COUNT(*) AS totalChecks,
          COUNTIF(status IN ('online', 'UP', 'REDIRECT')) AS onlineChecks,
          COUNTIF((status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offlineChecks,
          COUNTIF(response_time > 0) AS responseSampleCount,
          AVG(IF(response_time > 0, response_time, NULL)) AS avgResponseTime,
          MIN(IF(response_time > 0, response_time, NULL)) AS minResponseTime,
          MAX(IF(response_time > 0, response_time, NULL)) AS maxResponseTime
        FROM with_lead
        WHERE is_seed = 0
      ),
      -- Aggregate durations
      agg_durations AS (
        SELECT
          SUM(duration_ms) AS totalDurationMs,
          SUM(IF(is_offline = 0, duration_ms, 0)) AS onlineDurationMs,
          SUM(IF(is_offline = 1, duration_ms, 0)) AS offlineDurationMs
        FROM durations
      ),
      -- Incident intervals using segment detection
      segmented AS (
        SELECT
          timestamp,
          is_offline,
          SUM(CASE WHEN prev_is_offline IS NULL OR is_offline != prev_is_offline THEN 1 ELSE 0 END) OVER (ORDER BY timestamp) AS segment_id
        FROM with_lead
      ),
      segments AS (
        SELECT
          segment_id,
          is_offline,
          MIN(timestamp) AS start_time
        FROM segmented
        GROUP BY segment_id, is_offline
      ),
      segments_with_end AS (
        SELECT
          segment_id,
          is_offline,
          start_time,
          COALESCE(LEAD(start_time) OVER (ORDER BY start_time), @endDate) AS end_time
        FROM segments
      ),
      incident_intervals AS (
        SELECT
          UNIX_MILLIS(start_time) AS started_at_ms,
          UNIX_MILLIS(end_time) AS ended_at_ms
        FROM segments_with_end
        WHERE is_offline = 1
      ),
      -- Response time buckets
      response_buckets AS (
        SELECT
          DIV(UNIX_MILLIS(timestamp), @bucketSizeMs) * @bucketSizeMs AS bucket_start_ms,
          AVG(response_time) AS avg_response_time,
          COUNT(response_time) AS sample_count
        FROM with_lead
        WHERE is_seed = 0 AND response_time IS NOT NULL AND response_time > 0
        GROUP BY bucket_start_ms
      )
      -- Return all results as JSON arrays for efficient single-row result
      SELECT
        (SELECT AS STRUCT * FROM agg_counts CROSS JOIN agg_durations) AS stats,
        ARRAY(SELECT AS STRUCT started_at_ms, ended_at_ms FROM incident_intervals ORDER BY started_at_ms) AS incidents,
        ARRAY(SELECT AS STRUCT bucket_start_ms, avg_response_time, sample_count FROM response_buckets ORDER BY bucket_start_ms) AS buckets
    `;

    const params: Record<string, unknown> = {
      websiteId,
      userId,
      startDate: new Date(effectiveStartDate),
      endDate: new Date(endDate),
      bucketSizeMs,
    };

    const [rows] = await bigquery.query({ query, params });
    const row = rows[0];

    if (!row) {
      return {
        stats: {
          totalChecks: 0,
          onlineChecks: 0,
          offlineChecks: 0,
          uptimePercentage: 0,
          totalDurationMs: 0,
          onlineDurationMs: 0,
          offlineDurationMs: 0,
          responseSampleCount: 0,
          avgResponseTime: 0,
          minResponseTime: 0,
          maxResponseTime: 0,
        },
        incidents: [],
        responseTimeBuckets: [],
      };
    }

    const stats = row.stats || {};
    const totalDurationMs = Number(stats.totalDurationMs) || 0;
    const onlineDurationMs = Number(stats.onlineDurationMs) || 0;

    return {
      stats: {
        totalChecks: Number(stats.totalChecks) || 0,
        onlineChecks: Number(stats.onlineChecks) || 0,
        offlineChecks: Number(stats.offlineChecks) || 0,
        uptimePercentage: totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0,
        totalDurationMs,
        onlineDurationMs,
        offlineDurationMs: Number(stats.offlineDurationMs) || 0,
        responseSampleCount: Number(stats.responseSampleCount) || 0,
        avgResponseTime: Number(stats.avgResponseTime) || 0,
        minResponseTime: Number(stats.minResponseTime) || 0,
        maxResponseTime: Number(stats.maxResponseTime) || 0,
      },
      incidents: (row.incidents || []).map((i: { started_at_ms: unknown; ended_at_ms: unknown }) => ({
        started_at_ms: Number(i.started_at_ms) || 0,
        ended_at_ms: Number(i.ended_at_ms) || 0,
      })),
      responseTimeBuckets: (row.buckets || []).map((b: { bucket_start_ms: unknown; avg_response_time: unknown; sample_count: unknown }) => ({
        bucket_start_ms: Number(b.bucket_start_ms) || 0,
        avg_response_time: Number(b.avg_response_time) || 0,
        sample_count: Number(b.sample_count) || 0,
      })),
    };
  } catch (error) {
    logger.error('Error querying combined report metrics from BigQuery:', error);
    throw error;
  }
};

// Maximum rows to return for hourly incident queries
const MAX_HOURLY_INCIDENT_ROWS = 1000;

// Function to get incidents for a specific hour - uses minimal columns
export const getIncidentsForHour = async (
  websiteId: string,
  userId: string,
  hourStart: number,
  hourEnd: number,
  limit: number = MAX_HOURLY_INCIDENT_ROWS
): Promise<BigQueryCheckHistoryRow[]> => {
  try {
    // Only fetch columns needed for incident display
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
        AND timestamp >= @hourStart
        AND timestamp < @hourEnd
      ORDER BY timestamp DESC
      LIMIT @limit
    `;
    
    const params: Record<string, unknown> = {
      websiteId,
      userId,
      hourStart: new Date(hourStart),
      hourEnd: new Date(hourEnd),
      limit: Math.min(limit, MAX_HOURLY_INCIDENT_ROWS),
    };

    const options = {
      query,
      params,
    };

    const [rows] = await bigquery.query(options);
    return rows;
  } catch (error) {
    logger.error('Error querying incidents from BigQuery:', error);
    throw error;
  }
};
