// ============================================================================
// REPORT ROLLUP SQL (pure)
//
// The BigQuery side of the Reports page's daily facts: the check_report_daily
// schema and the MERGE that builds one UTC day of it from check_history_new.
// A row holds what check_sla_daily does not: why each outage started, which
// false alarms were held back, and how fast the check answered.
//
// Kept free of the BigQuery client so the SQL and its parameters can be unit
// tested and run read only from a script.
//
// The rollup reads [dayStart - 2 days, cut), never more (cost rule).
// ============================================================================

import {
  SLA_DATASET_ID,
  SLA_HISTORY_TABLE,
  SLA_TABLE_EXPIRATION_MS,
  buildRowStateCaseSql,
  rollupParams,
  type CarryEntry,
} from "./sla-rollup-sql";

export const REPORT_DATASET_ID = SLA_DATASET_ID;
export const REPORT_TABLE_ID = "check_report_daily";
export const REPORT_TABLE = "`exit1-dev.checks.check_report_daily`";

/** Same as the history it is built from: the longest plan, 3 years. */
export const REPORT_TABLE_EXPIRATION_MS = SLA_TABLE_EXPIRATION_MS;

/** Raise when the meaning of a stored column changes. 2: outage ips start with the address that was used. */
export const REPORT_ROLLUP_VERSION = 2;

/**
 * Failures of one check are the same episode until its carry runs out: 3 h, or
 * twice the interval of a check slower than hourly. Never past the 2 days the
 * rollup looks back, or an episode could end in no day at all.
 */
export const MAX_EPISODE_GAP_MS = 2 * 24 * 60 * 60 * 1000;
/** A day with fewer answers gets no speed numbers. */
export const MIN_SPEED_SAMPLES = 12;
/** Longest stored error, in characters. */
export const MAX_ERROR_CHARS = 200;
/** Most addresses stored per outage. */
export const MAX_OUTAGE_IPS = 8;

interface ReportField {
  name: string;
  type: string;
  mode: "REQUIRED" | "NULLABLE" | "REPEATED";
  fields?: ReportField[];
}

const nullable = (name: string, type: string): ReportField => ({ name, type, mode: "NULLABLE" });

export const REPORT_DAILY_SCHEMA: ReportField[] = [
  { name: "website_id", type: "STRING", mode: "REQUIRED" },
  { name: "user_id", type: "STRING", mode: "REQUIRED" },
  { name: "day", type: "DATE", mode: "REQUIRED" },
  { name: "covered_to_ms", type: "INT64", mode: "REQUIRED" },
  nullable("samples", "INT64"),
  nullable("typical_ms", "INT64"),
  nullable("slow_ms", "INT64"),
  nullable("first_byte_share", "FLOAT64"),
  {
    name: "outages",
    type: "RECORD",
    mode: "REPEATED",
    fields: [
      nullable("start_ms", "INT64"),
      nullable("first_failure_ms", "INT64"),
      nullable("error", "STRING"),
      nullable("status_code", "INT64"),
      nullable("region", "STRING"),
      nullable("peer_region", "STRING"),
      nullable("peer_status", "STRING"),
      nullable("peer_checked_ms", "INT64"),
      nullable("alert_sent", "BOOL"),
      { name: "ips", type: "STRING", mode: "REPEATED" },
      nullable("org", "STRING"),
      nullable("cdn", "STRING"),
    ],
  },
  {
    name: "held",
    type: "RECORD",
    mode: "REPEATED",
    fields: [nullable("at_ms", "INT64"), nullable("region", "STRING")],
  },
  nullable("rollup_version", "INT64"),
  nullable("computed_at", "TIMESTAMP"),
];

const sqlType = (f: ReportField): string => {
  const type = f.fields ? `STRUCT<${f.fields.map((x) => `${x.name} ${sqlType(x)}`).join(", ")}>` : f.type;
  return f.mode === "REPEATED" ? `ARRAY<${type}>` : type;
};

/** An empty array of a repeated column's own type. */
const emptyArray = (column: string): string =>
  `${sqlType(REPORT_DAILY_SCHEMA.find((f) => f.name === column)!)}[]`;

/** Nearest rank percentile of a sorted array column; null below the sample minimum. */
const percentile = (column: string, share: number): string =>
  `IF(ARRAY_LENGTH(${column}) >= @minSamples, ${column}[OFFSET(CAST(CEIL(${share} * ARRAY_LENGTH(${column})) AS INT64) - 1)], NULL)`;

/**
 * One UTC day of every check, as a SELECT. Wrapped in a MERGE by
 * buildReportRollupMergeSql; run alone for dry runs and for checking.
 *
 * Midnight, so nothing is lost or counted twice:
 *   - An outage belongs to the day its first confirmed failure is in. A day
 *     that opens while the check is already down adds no outage. That is the
 *     start of the "down" segment in check_sla_daily, also when the carry of
 *     the last failure ran out in between.
 *   - A held alarm is only known to be one once it is over, so it belongs to
 *     the day it ENDED: at the next result, or one episode gap after its last
 *     failure. Its at_ms is its first failure and can lie before the day.
 *
 * Both look back at most 2 days, like the seed row of the SLA rollup.
 *
 * @rawIsWhole is false when the purge of raw history may have cut into the rows
 * read here. A check with nothing before the day is then left out: its first
 * row can be the middle of an outage, which would become an invented start.
 */
export function buildReportRollupSelectSql(): string {
  return `
  WITH
  day_rows AS (
    SELECT website_id, user_id, timestamp AS row_ts, status, confirmed, maintenance, error,
      region, peer_status, response_time, ttfb_ms, status_code, peer_region, peer_checked_at,
      alert_sent, target_ip, target_ips_json, target_org, cdn_provider
    FROM ${SLA_HISTORY_TABLE}
    WHERE timestamp >= @dayStart AND timestamp < @cut
      AND website_id IS NOT NULL AND user_id IS NOT NULL
  ),
  prior_rows AS (
    # What came before the day, state columns only. The lower bound is mandatory (cost rule).
    SELECT website_id, user_id, timestamp AS row_ts, status, confirmed, maintenance, error,
      region, peer_status
    FROM ${SLA_HISTORY_TABLE}
    WHERE timestamp >= TIMESTAMP_SUB(@dayStart, INTERVAL 2 DAY) AND timestamp < @dayStart
      AND website_id IS NOT NULL AND user_id IS NOT NULL
  ),
  all_rows AS (
    SELECT * FROM day_rows
    UNION ALL
    SELECT *, CAST(NULL AS FLOAT64), CAST(NULL AS FLOAT64), CAST(NULL AS INT64), CAST(NULL AS STRING),
      CAST(NULL AS TIMESTAMP), CAST(NULL AS BOOL), CAST(NULL AS STRING), CAST(NULL AS STRING),
      CAST(NULL AS STRING), CAST(NULL AS STRING)
    FROM prior_rows
  ),
  classed AS (
    SELECT s.*, COALESCE(c.carry_ms, @defaultCarryMs) AS carry_ms,
      LEAST(COALESCE(c.carry_ms, @defaultCarryMs), @maxEpisodeGapMs) AS gap_ms,
      ${buildRowStateCaseSql({ splitUnconfirmed: true })} AS kind
    FROM all_rows s
    LEFT JOIN UNNEST(@carry) c ON c.website_id = s.website_id
  ),
  # One row per check and moment, always the same one, so two runs agree.
  single AS (
    SELECT * FROM classed
    WHERE TRUE
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY website_id, user_id, row_ts
      ORDER BY kind, error, status_code, peer_checked_at, alert_sent, response_time
    ) = 1
  ),
  neighbours AS (
    SELECT *,
      LAG(kind) OVER w AS prev_kind, LAG(row_ts) OVER w AS prev_ts,
      LEAD(kind) OVER w AS next_kind, LEAD(row_ts) OVER w AS next_ts
    FROM single WINDOW w AS (PARTITION BY website_id, user_id ORDER BY row_ts)
  ),
  # A run is rows of one kind in a row, split by a gap.
  numbered AS (
    SELECT *,
      COUNTIF(prev_kind IS NULL OR kind != prev_kind OR TIMESTAMP_DIFF(row_ts, prev_ts, MILLISECOND) >= gap_ms)
        OVER (PARTITION BY website_id, user_id ORDER BY row_ts ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run
    FROM neighbours
  ),
  failing AS (
    SELECT website_id, user_id, run,
      MIN(row_ts) AS first_ts, MAX(row_ts) AS last_ts, ANY_VALUE(gap_ms) AS gap_ms,
      LOGICAL_AND(COALESCE(peer_status = 'online', FALSE)) AS peer_saw_it_up,
      ARRAY_AGG(STRUCT(region) ORDER BY row_ts LIMIT 1)[OFFSET(0)].region AS region,
      ARRAY_AGG(STRUCT(next_kind, next_ts) ORDER BY row_ts DESC LIMIT 1)[OFFSET(0)] AS after
    FROM numbered
    WHERE kind = 'unconfirmed'
    GROUP BY website_id, user_id, run
  ),
  held AS (
    SELECT website_id, user_id,
      ARRAY_AGG(STRUCT(UNIX_MILLIS(first_ts) AS at_ms, region) ORDER BY first_ts) AS held
    FROM (
      SELECT *, TIMESTAMP_ADD(last_ts, INTERVAL gap_ms MILLISECOND) AS gap_end FROM failing
    )
    WHERE peer_saw_it_up
      AND NOT COALESCE(after.next_kind = 'down' AND after.next_ts < gap_end, FALSE)
      AND LEAST(COALESCE(after.next_ts, gap_end), gap_end) >= @dayStart
      AND LEAST(COALESCE(after.next_ts, gap_end), gap_end) < @cut
    GROUP BY website_id, user_id
  ),
  outages AS (
    SELECT o.website_id, o.user_id,
      ARRAY_AGG(STRUCT(
        UNIX_MILLIS(o.row_ts) AS start_ms,
        UNIX_MILLIS(f.first_ts) AS first_failure_ms,
        SUBSTR(o.error, 1, @maxErrorChars) AS error,
        o.status_code AS status_code,
        o.region AS region,
        o.peer_region AS peer_region,
        o.peer_status AS peer_status,
        UNIX_MILLIS(o.peer_checked_at) AS peer_checked_ms,
        o.alert_sent AS alert_sent,
        # The address this check really used, then the stored list, which is refreshed
        # in the background and can still name the server from before a move.
        ARRAY(
          SELECT ip
          FROM UNNEST(ARRAY_CONCAT([o.target_ip], IFNULL(JSON_VALUE_ARRAY(SAFE.PARSE_JSON(o.target_ips_json)), []))) AS ip WITH OFFSET pos
          WHERE ip != ''
          GROUP BY ip ORDER BY MIN(pos) LIMIT @maxIps
        ) AS ips,
        o.target_org AS org,
        o.cdn_provider AS cdn
      ) ORDER BY o.row_ts) AS outages
    FROM numbered o
    LEFT JOIN failing f
      ON f.website_id = o.website_id AND f.user_id = o.user_id AND f.run = o.run - 1
      AND TIMESTAMP_DIFF(o.row_ts, f.last_ts, MILLISECOND) < f.gap_ms
    WHERE o.kind = 'down' AND o.row_ts >= @dayStart
      AND (o.prev_kind IS NULL OR o.prev_kind != 'down'
        OR TIMESTAMP_ADD(o.prev_ts, INTERVAL o.carry_ms MILLISECOND) < o.row_ts)
    GROUP BY o.website_id, o.user_id
  ),
  # Every check seen in the day or the 2 days before it, as in check_sla_daily.
  # Speed: answers that were good, in the day itself.
  speed AS (
    SELECT website_id, user_id, LOGICAL_OR(row_ts < @dayStart) AS seen_before,
      ARRAY_AGG(IF(good, response_time, NULL) IGNORE NULLS ORDER BY response_time) AS answers,
      ARRAY_AGG(IF(good, LEAST(SAFE_DIVIDE(ttfb_ms, response_time), 1), NULL) IGNORE NULLS
        ORDER BY SAFE_DIVIDE(ttfb_ms, response_time)) AS shares
    FROM (
      SELECT *, row_ts >= @dayStart AND kind = 'up' AND COALESCE(response_time > 0, FALSE) AS good FROM single
    )
    GROUP BY website_id, user_id
  )
  SELECT s.website_id, s.user_id, DATE(@dayStart) AS day,
    UNIX_MILLIS(@cut) AS covered_to_ms,
    IFNULL(ARRAY_LENGTH(s.answers), 0) AS samples,
    CAST(ROUND(${percentile("s.answers", 0.5)}) AS INT64) AS typical_ms,
    CAST(ROUND(${percentile("s.answers", 0.9)}) AS INT64) AS slow_ms,
    ROUND(${percentile("s.shares", 0.5)}, 4) AS first_byte_share,
    IFNULL(o.outages, ${emptyArray("outages")}) AS outages,
    IFNULL(h.held, ${emptyArray("held")}) AS held,
    @rollupVersion AS rollup_version,
    CURRENT_TIMESTAMP() AS computed_at
  FROM speed s
  LEFT JOIN outages o ON o.website_id = s.website_id AND o.user_id = s.user_id
  LEFT JOIN held h ON h.website_id = s.website_id AND h.user_id = s.user_id
  WHERE @rawIsWhole OR s.seen_before`;
}

const KEYS = ["website_id", "user_id", "day"];

/**
 * Writes one day, or overwrites what an earlier run wrote for it. A row the
 * SELECT no longer yields is left alone: after the purge of raw history that
 * is a row we still want, and only the purge may delete.
 */
export function buildReportRollupMergeSql(): string {
  const columns = REPORT_DAILY_SCHEMA.map((f) => f.name);
  const updates = columns.filter((c) => !KEYS.includes(c)).map((c) => `${c} = source.${c}`);
  return `
MERGE ${REPORT_TABLE} AS target
USING (${buildReportRollupSelectSql()}
) AS source
ON target.day = DATE(@dayStart)
   AND target.website_id = source.website_id AND target.user_id = source.user_id AND target.day = source.day
WHEN MATCHED THEN UPDATE SET
  ${updates.join(",\n  ")}
WHEN NOT MATCHED THEN INSERT (${columns.join(", ")})
  VALUES (${columns.map((c) => `source.${c}`).join(", ")})`;
}

/** Query parameters and their types for one day. The day checks are those of the SLA rollup. */
export function reportRollupParams(
  dayStartMs: number,
  cutMs: number,
  carry: CarryEntry[],
  opts: { rawIsWhole?: boolean } = {},
) {
  const shared = rollupParams(dayStartMs, cutMs, carry);
  return {
    params: {
      ...shared.params,
      rollupVersion: REPORT_ROLLUP_VERSION,
      maxEpisodeGapMs: MAX_EPISODE_GAP_MS,
      rawIsWhole: opts.rawIsWhole ?? true,
      minSamples: MIN_SPEED_SAMPLES,
      maxErrorChars: MAX_ERROR_CHARS,
      maxIps: MAX_OUTAGE_IPS,
    },
    types: {
      ...shared.types,
      maxEpisodeGapMs: "INT64",
      rawIsWhole: "BOOL",
      minSamples: "INT64",
      maxErrorChars: "INT64",
      maxIps: "INT64",
    },
  };
}
