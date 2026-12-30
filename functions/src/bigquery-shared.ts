// What the BigQuery modules share: the one client of the process, the table
// names, the schema setup of both tables and a few small helpers.
// A leaf module: it must not import bigquery.ts or any bigquery-*.ts query module.
import { createBigQuery } from './bigquery-client';
import * as logger from 'firebase-functions/logger';
import { CONFIG } from './config';
import { capWebsiteIds } from './summary-batching';
import { ensurePartitionExpiry } from './partition-expiry';

export const bigquery = createBigQuery();

// Table configuration
export const DATASET_ID = 'checks';
// Main table - partitioned by timestamp, clustered by user_id, website_id
// Clustering reduces query costs by ~90% compared to unclustered tables
export const TABLE_ID = 'check_history_new';
// Pre-aggregated daily summaries table - partitioned by day, clustered by user_id, website_id
// This reduces timeline view query costs by 80-90% by avoiding real-time aggregation
export const DAILY_SUMMARY_TABLE_ID = 'check_daily_summaries';
// Retention: partition expiration is the widest tier retention. Each plan's own
// retention is applied nightly: rules in history-retention.ts, deletes in purgeOldCheckHistory()
// and purgeOldDailySummaries().
const HISTORY_RETENTION_DAYS = CONFIG.getMaxHistoryRetentionDays();
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Maximum lookback for incident intervals - most users care about recent incidents
// This limits expensive scans in getIncidentIntervals and related functions
const MAX_INCIDENT_LOOKBACK_DAYS = 30;
export const MAX_INCIDENT_LOOKBACK_MS = MAX_INCIDENT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

type SchemaField = { name: string; type: string; mode?: "NULLABLE" | "REQUIRED" | "REPEATED" };

const DESIRED_SCHEMA: SchemaField[] = [
  { name: "id", type: "STRING", mode: "REQUIRED" },
  { name: "website_id", type: "STRING", mode: "REQUIRED" },
  { name: "user_id", type: "STRING", mode: "REQUIRED" },
  { name: "timestamp", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "status", type: "STRING", mode: "REQUIRED" },
  { name: "response_time", type: "FLOAT", mode: "NULLABLE" },
  { name: "status_code", type: "INTEGER", mode: "NULLABLE" },
  { name: "error", type: "STRING", mode: "NULLABLE" },
  { name: "dns_ms", type: "FLOAT", mode: "NULLABLE" },
  { name: "connect_ms", type: "FLOAT", mode: "NULLABLE" },
  { name: "tls_ms", type: "FLOAT", mode: "NULLABLE" },
  { name: "ttfb_ms", type: "FLOAT", mode: "NULLABLE" },
  // Target metadata (best-effort)
  { name: "target_hostname", type: "STRING", mode: "NULLABLE" },
  { name: "target_ip", type: "STRING", mode: "NULLABLE" },
  { name: "target_ips_json", type: "STRING", mode: "NULLABLE" },
  { name: "target_ip_family", type: "INTEGER", mode: "NULLABLE" },
  { name: "target_country", type: "STRING", mode: "NULLABLE" },
  { name: "target_region", type: "STRING", mode: "NULLABLE" },
  { name: "target_city", type: "STRING", mode: "NULLABLE" },
  { name: "target_latitude", type: "FLOAT", mode: "NULLABLE" },
  { name: "target_longitude", type: "FLOAT", mode: "NULLABLE" },
  { name: "target_asn", type: "STRING", mode: "NULLABLE" },
  { name: "target_org", type: "STRING", mode: "NULLABLE" },
  { name: "target_isp", type: "STRING", mode: "NULLABLE" },
  // ICMP ping metadata
  { name: "ping_ttl", type: "INTEGER", mode: "NULLABLE" },
  { name: "ping_packet_loss", type: "FLOAT", mode: "NULLABLE" },
  // Edge hints (best-effort)
  { name: "cdn_provider", type: "STRING", mode: "NULLABLE" },
  { name: "edge_pop", type: "STRING", mode: "NULLABLE" },
  { name: "edge_ray_id", type: "STRING", mode: "NULLABLE" },
  { name: "edge_headers_json", type: "STRING", mode: "NULLABLE" },
  // Redirect checker
  { name: "redirect_location", type: "STRING", mode: "NULLABLE" },
  // Body snippet captured on content-validation failure ("what the checker saw")
  { name: "response_body_sample", type: "STRING", mode: "NULLABLE" },
  // Multi-region (Phase 1 reporting + Phase 2 peer confirmation).
  // The schema-evolution path below auto-adds these columns on next deploy.
  // Backfill plan for `region`: one-time `UPDATE check_history_new SET
  // region = 'vps-eu-1' WHERE region IS NULL` after this deploys (until
  // Phase 1 shipped, every check ran on Frankfurt — backfill is factually
  // correct, not a guess).
  { name: "region", type: "STRING", mode: "NULLABLE" },
  { name: "peer_region", type: "STRING", mode: "NULLABLE" },
  { name: "peer_status", type: "STRING", mode: "NULLABLE" },
  { name: "peer_response_time", type: "INTEGER", mode: "NULLABLE" },
  { name: "peer_status_code", type: "INTEGER", mode: "NULLABLE" },
  { name: "peer_checked_at", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "peer_reachable", type: "BOOL", mode: "NULLABLE" },
  // Confirmation/alert audit — populated by the runner; nullable for back-
  // compat. Incident calc treats NULL as `true` (assume confirmed) so legacy
  // rows aren't quietly dropped from past incident windows.
  { name: "confirmed", type: "BOOL", mode: "NULLABLE" },
  { name: "alert_sent", type: "BOOL", mode: "NULLABLE" },
  // Set when the row was recorded inside a maintenance window. Incident
  // calc filters these out so planned downtime never counts against the
  // user's outage minutes.
  { name: "maintenance", type: "BOOL", mode: "NULLABLE" },
];

let schemaReadyPromise: Promise<void> | null = null;

export async function ensureCheckHistoryTableSchema(): Promise<void> {
  if (schemaReadyPromise) return schemaReadyPromise;

  schemaReadyPromise = (async () => {
    const dataset = bigquery.dataset(DATASET_ID);
    const table = dataset.table(TABLE_ID);

    try {
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        // Best-effort: create dataset in US (common default). If your dataset is elsewhere, it already exists.
        await dataset.create({ location: "US" });
      }
    } catch (e) {
      logger.warn("BigQuery dataset ensure failed (continuing best-effort)", { error: (e as Error)?.message ?? String(e) });
    }

    try {
      const [tableExists] = await table.exists();
      if (!tableExists) {
        await table.create({
          schema: { fields: DESIRED_SCHEMA },
          timePartitioning: {
            type: "DAY",
            field: "timestamp",
            expirationMs: HISTORY_RETENTION_MS,
          },
          // Clustering dramatically reduces scanned bytes for queries filtering by user_id/website_id
          clustering: {
            fields: ["user_id", "website_id"],
          },
        });
        return;
      }
    } catch (e) {
      logger.warn("BigQuery table ensure failed (continuing best-effort)", { error: (e as Error)?.message ?? String(e) });
    }

    try {
      const [meta] = await table.getMetadata();
      await ensurePartitionExpiry(table, meta, HISTORY_RETENTION_MS);
      const existingFields: SchemaField[] = Array.isArray(meta?.schema?.fields)
        ? (meta.schema.fields as SchemaField[])
        : [];
      const existing = new Set(
        existingFields
          .map((f) => (typeof f.name === "string" ? f.name : undefined))
          .filter((name): name is string => Boolean(name))
      );

      const missing = DESIRED_SCHEMA.filter((f) => !existing.has(f.name));
      if (missing.length === 0) return;

      // Only add nullable columns (safe BigQuery schema evolution).
      const nextFields = existingFields.concat(missing.map((f) => ({ name: f.name, type: f.type, mode: f.mode ?? "NULLABLE" })));
      await table.setMetadata({ schema: { fields: nextFields } });
      logger.info(`BigQuery schema updated: added ${missing.length} column(s) to ${DATASET_ID}.${TABLE_ID}`);
    } catch (e) {
      logger.warn("BigQuery schema update failed (continuing best-effort)", { error: (e as Error)?.message ?? String(e) });
    }
  })();

  return schemaReadyPromise;
}

// Window a history read falls back to when the caller names no start. The table
// is partitioned by day and clustering cannot prune inside a partition, so a
// query with no lower time bound reads every partition (3.1 GB a call, dry run
// 2026-12-04; 90 days is 1.5 GB, 7 days 175 MB).
export const DEFAULT_HISTORY_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * The lower time bound for a raw history query. There is always one:
 * - no (or a non-positive, non-finite) start: DEFAULT_HISTORY_LOOKBACK_MS before the end,
 * - a start older than the table's retention: the retention boundary.
 * Callers that know the user's tier should clamp tighter themselves; this is
 * the floor nobody can get under.
 */
export function resolveHistoryStart(startDate: unknown, endDate: unknown, now: number = Date.now()): number {
  const floor = now - HISTORY_RETENTION_MS;
  const end = typeof endDate === 'number' && Number.isFinite(endDate) && endDate > 0 ? Math.min(endDate, now) : now;
  const start = typeof startDate === 'number' && Number.isFinite(startDate) && startDate > 0
    ? startDate
    : end - DEFAULT_HISTORY_LOOKBACK_MS;
  return Math.max(start, floor);
}

// Hard ceiling on bytes billed for raw check_history_new stats scans. A normal batch scan is
// ~0.7 GiB; this caps a runaway (e.g. clustering degradation as the table grows) so the job
// ERRORS instead of silently scanning hundreds of GB. Callers treat the error as "no data".
export const STATS_MAX_BYTES_BILLED = String(3 * 1024 * 1024 * 1024); // 3 GiB

export const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Maximum websites per batch query against the RAW history table, where breadth
// genuinely drives scan cost. Truncation here is a deliberate cost ceiling — but it
// must always be logged, never silent (see truncateWebsiteIds).
export const MAX_BATCH_WEBSITES = 25;

/**
 * Apply a hard cap, logging whenever it actually drops anything. Silent truncation is
 * how a 25-check ceiling hid behind a 50-check status page for months.
 */
export const truncateWebsiteIds = (ids: string[], limit: number, context: string): string[] => {
  const { ids: capped, notice } = capWebsiteIds(ids, limit);
  if (notice) {
    logger.warn(
      `[${context}] Truncating ${notice.requested} website ids to ${notice.limit}; the remainder will report no data`,
      notice
    );
  }
  return capped;
};

// Schema for daily summaries table
const DAILY_SUMMARY_SCHEMA: SchemaField[] = [
  { name: "website_id", type: "STRING", mode: "REQUIRED" },
  { name: "user_id", type: "STRING", mode: "REQUIRED" },
  { name: "day", type: "DATE", mode: "REQUIRED" },
  { name: "total_checks", type: "INTEGER", mode: "REQUIRED" },
  { name: "online_checks", type: "INTEGER", mode: "REQUIRED" },
  { name: "offline_checks", type: "INTEGER", mode: "REQUIRED" },
  { name: "issue_count", type: "INTEGER", mode: "REQUIRED" },
  { name: "has_issues", type: "BOOLEAN", mode: "REQUIRED" },
  { name: "avg_response_time", type: "FLOAT", mode: "NULLABLE" },
  { name: "min_response_time", type: "FLOAT", mode: "NULLABLE" },
  { name: "max_response_time", type: "FLOAT", mode: "NULLABLE" },
  { name: "aggregated_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

// Partitions live for the longest plan's retention and the nightly purge cuts each account at
// its own plan. The purge keeps rows it is unsure about, so readers do not rely on it: each
// takes a start inside the account's plan (planHistoryFloorMs), and a customer status page
// never reads past PAGE_HISTORY_DAYS. A new reader must do the same.
let dailySummarySchemaReady = false;

/**
 * Ensures the daily summaries table exists with the correct schema, and that its
 * partitions live as long as the longest plan promises.
 */
export async function ensureDailySummaryTableSchema(): Promise<void> {
  if (dailySummarySchemaReady) return;

  const dataset = bigquery.dataset(DATASET_ID);
  const table = dataset.table(DAILY_SUMMARY_TABLE_ID);

  try {
    const [tableExists] = await table.exists();
    if (!tableExists) {
      await table.create({
        schema: { fields: DAILY_SUMMARY_SCHEMA },
        timePartitioning: {
          type: "DAY",
          field: "day",
          expirationMs: HISTORY_RETENTION_MS,
        },
        clustering: {
          fields: ["user_id", "website_id"],
        },
      });
      logger.info(`Created daily summaries table: ${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}`);
    } else {
      const [meta] = await table.getMetadata();
      await ensurePartitionExpiry(table, meta, HISTORY_RETENTION_MS);
    }
    dailySummarySchemaReady = true;
  } catch (e) {
    logger.warn("Daily summary table ensure failed (continuing best-effort)", { 
      error: (e as Error)?.message ?? String(e) 
    });
  }
}
