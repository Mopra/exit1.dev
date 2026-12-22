// ============================================================================
// DAILY SUMMARY SQL (pure)
//
// How one UTC day of check_history_new becomes one check_daily_summaries row per
// check. Used by the twice-daily job (aggregateDailySummaries in bigquery.ts) and
// by one-off rebuilds, so a rebuilt day follows the same rules as a live one.
//
// Kept free of the BigQuery client so it can be unit-tested and dry-run.
// ============================================================================

const HISTORY_TABLE = "`exit1-dev.checks.check_history_new`";
export const DAILY_SUMMARY_TABLE = "`exit1-dev.checks.check_daily_summaries`";

/** One row per check for the UTC day [@dayStart, @dayEnd). Reads that day and the two before it. */
export function buildDailySummarySelectSql(): string {
  return `
WITH daily_data AS (
  SELECT
    website_id,
    user_id,
    DATE(timestamp) AS day,
    COUNT(*) AS total_checks,
    COUNTIF(status IN ('online', 'UP', 'REDIRECT')) AS online_checks,
    COUNTIF((status IN ('offline', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE)) AS offline_checks,
    AVG(IF(response_time > 0, response_time, NULL)) AS avg_response_time,
    MIN(IF(response_time > 0, response_time, NULL)) AS min_response_time,
    MAX(IF(response_time > 0, response_time, NULL)) AS max_response_time
  FROM ${HISTORY_TABLE}
  WHERE timestamp >= @dayStart
    AND timestamp < @dayEnd
  GROUP BY website_id, user_id, day
),
-- Calculate issue_count using segment analysis (same logic as getCheckHistoryDailySummary in bigquery.ts)
range_rows AS (
  SELECT website_id, user_id, timestamp, status, confirmed, maintenance
  FROM ${HISTORY_TABLE}
  WHERE timestamp >= @dayStart
    AND timestamp < @dayEnd
),
prior_rows AS (
  SELECT website_id, user_id, timestamp, status, confirmed, maintenance
  FROM ${HISTORY_TABLE}
  WHERE timestamp >= TIMESTAMP_SUB(@dayStart, INTERVAL 2 DAY)
    AND timestamp < @dayStart
  QUALIFY ROW_NUMBER() OVER (PARTITION BY website_id, user_id ORDER BY timestamp DESC) = 1
),
seeded AS (
  SELECT website_id, user_id, timestamp, status, confirmed, maintenance FROM range_rows
  UNION ALL
  SELECT website_id, user_id, @dayStart AS timestamp, status, confirmed, maintenance FROM prior_rows
),
ordered AS (
  SELECT
    website_id,
    user_id,
    timestamp,
    CASE WHEN (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR') AND COALESCE(confirmed, TRUE) = TRUE AND COALESCE(maintenance, FALSE) = FALSE) THEN 1 ELSE 0 END AS is_offline,
    LEAD(timestamp) OVER (PARTITION BY website_id, user_id ORDER BY timestamp) AS next_timestamp
  FROM seeded
  WHERE timestamp <= @dayEnd
),
segments AS (
  SELECT
    website_id,
    user_id,
    timestamp AS start_time,
    COALESCE(next_timestamp, @dayEnd) AS end_time,
    is_offline
  FROM ordered
  WHERE timestamp < @dayEnd
),
issue_counts AS (
  SELECT
    website_id,
    user_id,
    COUNTIF(is_offline = 1 AND start_time < @dayEnd AND end_time > @dayStart) AS issue_count
  FROM segments
  GROUP BY website_id, user_id
)
SELECT
  daily_data.website_id,
  daily_data.user_id,
  daily_data.day,
  daily_data.total_checks,
  daily_data.online_checks,
  daily_data.offline_checks,
  COALESCE(issue_counts.issue_count, 0) AS issue_count,
  COALESCE(issue_counts.issue_count, 0) > 0 AS has_issues,
  daily_data.avg_response_time,
  daily_data.min_response_time,
  daily_data.max_response_time,
  CURRENT_TIMESTAMP() AS aggregated_at
FROM daily_data
LEFT JOIN issue_counts 
  ON daily_data.website_id = issue_counts.website_id 
  AND daily_data.user_id = issue_counts.user_id`;
}

/**
 * Writes that day. The day in the ON clause is a constant, so the MERGE reads one
 * partition of the target. Joining on source.day alone reads the whole table,
 * which keeps three years.
 */
export function buildDailySummaryMergeSql(): string {
  return `
MERGE INTO ${DAILY_SUMMARY_TABLE} AS target
USING (${buildDailySummarySelectSql()}
) AS source
ON target.day = DATE(@dayStart)
  AND target.website_id = source.website_id
  AND target.user_id = source.user_id
WHEN MATCHED THEN
  UPDATE SET
    total_checks = source.total_checks,
    online_checks = source.online_checks,
    offline_checks = source.offline_checks,
    issue_count = source.issue_count,
    has_issues = source.has_issues,
    avg_response_time = source.avg_response_time,
    min_response_time = source.min_response_time,
    max_response_time = source.max_response_time,
    aggregated_at = source.aggregated_at
WHEN NOT MATCHED THEN
  INSERT (website_id, user_id, day, total_checks, online_checks, offline_checks,
          issue_count, has_issues, avg_response_time, min_response_time, max_response_time, aggregated_at)
  VALUES (source.website_id, source.user_id, source.day, source.total_checks, source.online_checks,
          source.offline_checks, source.issue_count, source.has_issues, source.avg_response_time,
          source.min_response_time, source.max_response_time, source.aggregated_at)`;
}
