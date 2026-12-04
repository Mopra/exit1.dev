import { createBigQuery } from './bigquery-client';
import * as logger from 'firebase-functions/logger';
import { CONFIG } from './config';
import { chunkIds, capWebsiteIds, rawFallbackStart, SUMMARY_QUERY_CHUNK, MAX_SUMMARY_WEBSITES } from './summary-batching';

const bigquery = createBigQuery();

// Table configuration
const DATASET_ID = 'checks';
// Main table - partitioned by timestamp, clustered by user_id, website_id
// Clustering reduces query costs by ~90% compared to unclustered tables
const TABLE_ID = 'check_history_new';
// Pre-aggregated daily summaries table - partitioned by day, clustered by user_id, website_id
// This reduces timeline view query costs by 80-90% by avoiding real-time aggregation
const DAILY_SUMMARY_TABLE_ID = 'check_daily_summaries';

// Buffer size tuning: Reduced from 2000/500 for ~50% memory savings
// Trade-off: More frequent flushes, but batch size (400) remains the same
const MAX_BUFFER_SIZE = 1000;
const HIGH_WATERMARK = 300;
const DEFAULT_FLUSH_DELAY_MS = 2_000;
const IDLE_STOP_AFTER_MS = 25_000;
const LOG_SAMPLE_RATE = 0.05;
const MAX_BATCH_ROWS = 400;
const MAX_BATCH_BYTES = 9 * 1024 * 1024; // 9MB to stay under BigQuery 10MB limit
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;
const MAX_FAILURES_BEFORE_DROP = 10;
const FAILURE_TIMEOUT_MS = 10 * 60 * 1000;
// Retention: Partition expiration set to the widest tier retention (Pro = 1095 days / 3 years).
// Per-tier purging is handled in purgeOldCheckHistory().
const HISTORY_RETENTION_DAYS = CONFIG.getHistoryRetentionDaysForTier('pro');
const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Maximum lookback for incident intervals - most users care about recent incidents
// This limits expensive scans in getIncidentIntervals and related functions
const MAX_INCIDENT_LOOKBACK_DAYS = 30;
const MAX_INCIDENT_LOOKBACK_MS = MAX_INCIDENT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

export interface BigQueryCheckHistory {
  id: string;
  website_id: string;
  user_id: string;
  timestamp: number;
  status: string;
  response_time?: number;
  status_code?: number;
  error?: string;
  dns_ms?: number;
  connect_ms?: number;
  tls_ms?: number;
  ttfb_ms?: number;
  // Target metadata (best-effort)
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
  // ICMP ping metadata
  ping_ttl?: number;
  ping_packet_loss?: number;
  // Edge hints (best-effort)
  cdn_provider?: string;
  edge_pop?: string;
  edge_ray_id?: string;
  edge_headers_json?: string;
  // Redirect location
  redirect_location?: string;
  // First ~8 KB of the response body, persisted ONLY when content validation
  // (containsText / JSONPath) failed — lets the user see what the checker saw.
  response_body_sample?: string;
  // DNS record monitoring
  dns_records_json?: string;     // JSON of { [recordType]: { values, responseTimeMs } }
  // Maintenance mode flag
  maintenance?: boolean;
  // Multi-region: which VPS region executed this probe.
  // 'vps-eu-1' / 'vps-us-1'. Backfilled to 'vps-eu-1' for rows pre-dating
  // Phase 1 (until then every check ran on Frankfurt).
  region?: string;
  // Phase 2 peer confirmation. Populated only when the primary called the
  // peer for this probe (i.e., the probe observed offline AND peer-confirm
  // was eligible). `peer_checked_at IS NOT NULL` is the canonical
  // "peer was consulted" predicate for analytics queries.
  peer_region?: string;
  peer_status?: string;          // 'online' | 'offline'
  peer_response_time?: number;
  peer_status_code?: number;
  peer_checked_at?: number;      // unix-ms; converted to TIMESTAMP at insert
  peer_reachable?: boolean;
  // Confirmation/alert audit (added so the UI can distinguish transient
  // unconfirmed failures from confirmed transitions and show whether an
  // alert actually fired).
  //
  // confirmed semantics:
  //   - true  → status is the post-confirmation state (transition row, or
  //             ongoing confirmed offline / online heartbeat)
  //   - false → raw probe was offline but the confirmation streak hadn't
  //             reached downConfirmationAttempts yet, so check.status was
  //             held at "online" and no alert fired. The row is written
  //             only because the peer was consulted; it's an audit trail.
  //   - undefined on legacy rows pre-dating this column.
  //
  // alert_sent semantics:
  //   - true   → triggerAlert was called for this transition AND delivered
  //              at least one channel (email/SMS/webhook).
  //   - false  → triggerAlert was called but suppressed (throttle, budget,
  //              maintenance mode, settings).
  //   - undefined → no alert attempt for this row (transient failure,
  //                 heartbeat, peer-consulted non-transition).
  confirmed?: boolean;
  alert_sent?: boolean;
}

interface BigQueryInsertRow {
  id: string;
  website_id: string;
  user_id: string;
  timestamp: Date;
  status: string;
  response_time: number | null | undefined;
  status_code: number | null | undefined;
  error: string | null | undefined;
  dns_ms?: number | null | undefined;
  connect_ms?: number | null | undefined;
  tls_ms?: number | null | undefined;
  ttfb_ms?: number | null | undefined;
  target_hostname?: string | null | undefined;
  target_ip?: string | null | undefined;
  target_ips_json?: string | null | undefined;
  target_ip_family?: number | null | undefined;
  target_country?: string | null | undefined;
  target_region?: string | null | undefined;
  target_city?: string | null | undefined;
  target_latitude?: number | null | undefined;
  target_longitude?: number | null | undefined;
  target_asn?: string | null | undefined;
  target_org?: string | null | undefined;
  target_isp?: string | null | undefined;
  ping_ttl?: number | null | undefined;
  ping_packet_loss?: number | null | undefined;
  cdn_provider?: string | null | undefined;
  edge_pop?: string | null | undefined;
  edge_ray_id?: string | null | undefined;
  edge_headers_json?: string | null | undefined;
  redirect_location?: string | null | undefined;
  response_body_sample?: string | null | undefined;
  // Multi-region (Phase 2)
  region?: string | null | undefined;
  peer_region?: string | null | undefined;
  peer_status?: string | null | undefined;
  peer_response_time?: number | null | undefined;
  peer_status_code?: number | null | undefined;
  peer_checked_at?: Date | null | undefined;
  peer_reachable?: boolean | null | undefined;
  confirmed?: boolean | null | undefined;
  alert_sent?: boolean | null | undefined;
  // Marks rows recorded while the check was in maintenance mode. Incident
  // calc filters these out so planned downtime doesn't inflate the user's
  // outage minutes. (Previously declared on the source type but never
  // persisted — fix #4.)
  maintenance?: boolean | null | undefined;
}

interface BufferedBigQueryEntry {
  row: BigQueryInsertRow;
  approxBytes: number;
  snapshot: BigQueryCheckHistory;
}

interface FailureMeta {
  failures: number;
  nextRetryAt: number;
  firstFailureAt: number;
  lastErrorCode?: number | string;
  lastErrorMessage?: string;
}

interface FlushStats {
  successes: number;
  failures: number;
  dropped: number;
  skipped: number;
}

const bigQueryInsertBuffer = new Map<string, BufferedBigQueryEntry>();
const failureTracker = new Map<string, FailureMeta>();
const logSampledDebug = (message: string, meta?: Record<string, unknown>) => {
  if (Math.random() < LOG_SAMPLE_RATE) {
    if (meta) {
      logger.debug(message, meta);
    } else {
      logger.debug(message);
    }
  }
};
let queuedFlushTimer: NodeJS.Timeout | null = null;
let queuedFlushTime = Infinity;
let isFlushing = false;
let currentFlushPromise: Promise<void> | null = null;
let isShuttingDown = false;
let shutdownHandlersRegistered = false;
let idleStopTimer: NodeJS.Timeout | null = null;

// Lets an external lifecycle owner (the VPS runner's shutdown()) flip the
// same flag the Cloud Functions signal handler uses: backed-off entries are
// then force-promoted to 'ready' so the final flush retries them.
export const markShuttingDown = (): void => { isShuttingDown = true; };

// Exposed so the runner's shutdown can loop flushBigQueryInserts until the
// buffer is actually empty (straggler workers can enqueue rows mid-flush).
export const getBigQueryInsertBufferSize = (): number => bigQueryInsertBuffer.size;

export const insertCheckHistory = async (data: BigQueryCheckHistory): Promise<void> => {
  await enqueueCheckHistory(data);
};

export const insertCheckHistoryBatch = async (dataItems: BigQueryCheckHistory[]): Promise<void> => {
  if (dataItems.length === 0) return;
  for (const data of dataItems) {
    await enqueueCheckHistory(data);
  }
};

export const flushBigQueryInserts = async (): Promise<void> => {
  if (bigQueryInsertBuffer.size === 0) return;
  if (isFlushing) {
    return currentFlushPromise ?? Promise.resolve();
  }

  isFlushing = true;
  currentFlushPromise = (async () => {
    const snapshot = Array.from(bigQueryInsertBuffer.entries());
    const readyEntries: Array<[string, BufferedBigQueryEntry]> = [];
    let skipped = 0;
    let dropped = 0;

    for (const [id, entry] of snapshot) {
      const state = evaluateEntryState(id, entry);
      if (state === 'ready') {
        readyEntries.push([id, entry]);
      } else if (state === 'skipped') {
        skipped += 1;
      } else {
        dropped += 1;
      }
    }

    if (readyEntries.length === 0) {
      if (skipped || dropped) {
        logSampledDebug(`No BigQuery rows ready for flush (skipped=${skipped}, dropped=${dropped})`);
      }
      return;
    }

    const stats: FlushStats = {
      successes: 0,
      failures: 0,
      dropped,
      skipped,
    };

    const batches = chunkEntries(readyEntries);
    for (const batch of batches) {
      await processBatch(batch, stats);
    }

    const totalTouched = stats.successes + stats.failures + stats.dropped + stats.skipped;
    if (totalTouched >= 10) {
      logger.info(
        `BigQuery flush: ${stats.successes} inserted, ${stats.failures} deferred, ${stats.dropped} dropped, ${stats.skipped} waiting`
      );
    } else {
      logSampledDebug(
        `BigQuery flush small batch: ${stats.successes} inserted, ${stats.failures} deferred, ${stats.dropped} dropped, ${stats.skipped} waiting`
      );
    }
  })()
    .catch(error => {
      logger.error('Error during BigQuery flush:', error);
    })
    .finally(() => {
      isFlushing = false;
      currentFlushPromise = null;

      if (bigQueryInsertBuffer.size >= HIGH_WATERMARK) {
        queueFlushAfter(200);
      }
      scheduleNextBackoffFlush();
      if (!isShuttingDown) {
        touchIdleTimer();
      }
    });

  return currentFlushPromise;
};

const enqueueCheckHistory = async (data: BigQueryCheckHistory): Promise<void> => {
  ensureOnDemandScheduler();
  await ensureBufferCapacity();

  const row = convertToRow(data);
  const approxBytes = estimateRowBytes(row);

  bigQueryInsertBuffer.set(data.id, {
    row,
    approxBytes,
    snapshot: data,
  });
  failureTracker.delete(data.id);
  touchIdleTimer();

  if (bigQueryInsertBuffer.size >= HIGH_WATERMARK) {
    queueFlushAfter(200);
  } else {
    queueFlushAfter(DEFAULT_FLUSH_DELAY_MS);
  }
};

const ensureBufferCapacity = async () => {
  if (bigQueryInsertBuffer.size < MAX_BUFFER_SIZE) return;

  logger.warn(`BigQuery buffer reached ${bigQueryInsertBuffer.size}, forcing flush`);
  await flushBigQueryInserts();

  if (bigQueryInsertBuffer.size <= MAX_BUFFER_SIZE) return;

  const overflow = bigQueryInsertBuffer.size - MAX_BUFFER_SIZE;
  const iterator = bigQueryInsertBuffer.entries();

  for (let i = 0; i < overflow; i++) {
    const next = iterator.next();
    if (next.done) break;
    const [id, entry] = next.value;
    dropBufferedEntry(id, entry, 'Dropping oldest BigQuery row to protect memory');
  }
};

const convertToRow = (data: BigQueryCheckHistory): BigQueryInsertRow => ({
  id: data.id,
  website_id: data.website_id,
  user_id: data.user_id,
  timestamp: new Date(data.timestamp),
  status: data.status,
  response_time: data.response_time ?? null,
  status_code: data.status_code ?? null,
  error: data.error ?? null,
  dns_ms: data.dns_ms ?? null,
  connect_ms: data.connect_ms ?? null,
  tls_ms: data.tls_ms ?? null,
  ttfb_ms: data.ttfb_ms ?? null,
  target_hostname: data.target_hostname ?? null,
  target_ip: data.target_ip ?? null,
  target_ips_json: data.target_ips_json ?? null,
  target_ip_family: data.target_ip_family ?? null,
  target_country: data.target_country ?? null,
  target_region: data.target_region ?? null,
  target_city: data.target_city ?? null,
  target_latitude: data.target_latitude ?? null,
  target_longitude: data.target_longitude ?? null,
  target_asn: data.target_asn ?? null,
  target_org: data.target_org ?? null,
  target_isp: data.target_isp ?? null,
  ping_ttl: data.ping_ttl ?? null,
  ping_packet_loss: data.ping_packet_loss ?? null,
  cdn_provider: data.cdn_provider ?? null,
  edge_pop: data.edge_pop ?? null,
  edge_ray_id: data.edge_ray_id ?? null,
  edge_headers_json: data.edge_headers_json ?? null,
  redirect_location: data.redirect_location ?? null,
  response_body_sample: data.response_body_sample ?? null,
  region: data.region ?? null,
  peer_region: data.peer_region ?? null,
  peer_status: data.peer_status ?? null,
  // INTEGER column; ping peers report fractional ms (22.36) and BigQuery rejects
  // the row, failing every other row in the same insert batch with it.
  peer_response_time: typeof data.peer_response_time === 'number' ? Math.round(data.peer_response_time) : null,
  peer_status_code: data.peer_status_code ?? null,
  peer_checked_at: typeof data.peer_checked_at === 'number' ? new Date(data.peer_checked_at) : null,
  peer_reachable: typeof data.peer_reachable === 'boolean' ? data.peer_reachable : null,
  confirmed: typeof data.confirmed === 'boolean' ? data.confirmed : null,
  alert_sent: typeof data.alert_sent === 'boolean' ? data.alert_sent : null,
  maintenance: typeof data.maintenance === 'boolean' ? data.maintenance : null,
});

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

async function ensureCheckHistoryTableSchema(): Promise<void> {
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
      const timePartitioning = meta?.timePartitioning as { field?: string; expirationMs?: number | string; type?: string } | undefined;
      const currentExpirationMs = typeof timePartitioning?.expirationMs === 'string' 
        ? parseInt(timePartitioning.expirationMs, 10) 
        : timePartitioning?.expirationMs;
      if (timePartitioning?.field && currentExpirationMs !== HISTORY_RETENTION_MS) {
        await table.setMetadata({
          timePartitioning: {
            ...timePartitioning,
            expirationMs: String(HISTORY_RETENTION_MS),
          },
        });
        logger.info(`BigQuery retention updated: ${DATASET_ID}.${TABLE_ID} now expires after ${HISTORY_RETENTION_DAYS} days`);
      } else if (!timePartitioning?.field) {
        logger.warn(`BigQuery table ${DATASET_ID}.${TABLE_ID} is not partitioned; retention relies on scheduled cleanup.`);
      }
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

const estimateRowBytes = (row: BigQueryInsertRow): number => {
  try {
    return Buffer.byteLength(JSON.stringify(row), 'utf8');
  } catch {
    return 512;
  }
};

const chunkEntries = (
  entries: Array<[string, BufferedBigQueryEntry]>
): Array<Array<[string, BufferedBigQueryEntry]>> => {
  const chunks: Array<Array<[string, BufferedBigQueryEntry]>> = [];
  let current: Array<[string, BufferedBigQueryEntry]> = [];
  let currentBytes = 0;

  for (const entry of entries) {
    const [, value] = entry;
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_ROWS || currentBytes + value.approxBytes > MAX_BATCH_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(entry);
    currentBytes += value.approxBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
};

const processBatch = async (
  batchEntries: Array<[string, BufferedBigQueryEntry]>,
  stats: FlushStats
): Promise<void> => {
  if (batchEntries.length === 0) return;

  const rows = batchEntries.map(([, entry]) => entry.row);
  const table = bigquery.dataset(DATASET_ID).table(TABLE_ID);

  try {
    await ensureCheckHistoryTableSchema();
    await table.insert(rows);
    for (const [id, entry] of batchEntries) {
      markEntrySuccess(id, entry);
      stats.successes += 1;
    }
  } catch (error) {
    await handleBatchFailure(batchEntries, error, stats);
  }
};

const handleBatchFailure = async (
  batchEntries: Array<[string, BufferedBigQueryEntry]>,
  error: unknown,
  stats: FlushStats
): Promise<void> => {
  const failedIndices = extractFailedIndices(error, batchEntries);

  if (failedIndices.size === 0) {
    logger.warn(
      `BigQuery batch failed for ${batchEntries.length} entries, scheduling retry`,
      extractErrorMetadata(error)
    );
    for (const [id] of batchEntries) {
      recordFailure(id, error);
      stats.failures += 1;
    }
    return;
  }

  logger.warn(
    `BigQuery batch partially failed (${failedIndices.size}/${batchEntries.length}), scheduling retry`,
    extractErrorMetadata(error)
  );

  batchEntries.forEach(([id, entry], index) => {
    if (failedIndices.has(index)) {
      recordFailure(id, error);
      stats.failures += 1;
    } else {
      markEntrySuccess(id, entry);
      stats.successes += 1;
    }
  });
};

const extractFailedIndices = (
  error: unknown,
  batchEntries: Array<[string, BufferedBigQueryEntry]>
): Set<number> => {
  const failed = new Set<number>();
  const err = error as { errors?: Array<{ index?: number; row?: { id?: string } }>; code?: number | string };
  const entries = Array.isArray(err?.errors) ? err.errors : [];

  entries.forEach(item => {
    if (typeof item.index === 'number') {
      failed.add(item.index);
    } else if (item.row?.id) {
      const idx = batchEntries.findIndex(([, entry]) => entry.row.id === item.row?.id);
      if (idx >= 0) {
        failed.add(idx);
      }
    }
  });

  return failed;
};

const extractErrorMetadata = (error: unknown) => {
  if (!error || typeof error !== 'object') return { error };
  const err = error as {
    code?: number | string;
    message?: string;
    errors?: Array<{ errors?: Array<{ reason?: string; message?: string }> }>;
  };
  // PartialFailureError's message is generic; the real cause is per row. Rows that
  // were fine come back as reason "stopped", so report the first other reason.
  const rowErrors = Array.isArray(err.errors) ? err.errors.flatMap(e => e.errors ?? []) : [];
  const cause = rowErrors.find(e => e.reason !== 'stopped') ?? rowErrors[0];
  return {
    code: err.code,
    message: err.message,
    rowReason: cause?.reason,
    rowMessage: cause?.message,
  };
};

const markEntrySuccess = (id: string, snapshot: BufferedBigQueryEntry) => {
  const current = bigQueryInsertBuffer.get(id);
  if (current === snapshot) {
    bigQueryInsertBuffer.delete(id);
  }
  failureTracker.delete(id);
};

const dropBufferedEntry = (id: string, snapshot: BufferedBigQueryEntry, reason: string) => {
  const current = bigQueryInsertBuffer.get(id);
  if (current === snapshot) {
    bigQueryInsertBuffer.delete(id);
  }
  failureTracker.delete(id);
  logger.warn(`${reason} (row=${id})`);
};

const recordFailure = (id: string, error: unknown) => {
  const now = Date.now();
  const previous = failureTracker.get(id);
  const failures = (previous?.failures ?? 0) + 1;
  const meta: FailureMeta = {
    failures,
    nextRetryAt: now + calculateBackoffDelay(failures),
    firstFailureAt: previous?.firstFailureAt ?? now,
    lastErrorCode: (error as { code?: number | string })?.code,
    lastErrorMessage: (error as Error)?.message,
  };

  failureTracker.set(id, meta);
  scheduleNextBackoffFlush();

  if (failures === 1 || failures === 3 || failures === 5 || failures >= MAX_FAILURES_BEFORE_DROP) {
    logger.warn(
      `BigQuery insert for ${id} failed ${failures} time(s); next retry in ${meta.nextRetryAt - now}ms`,
      { code: meta.lastErrorCode }
    );
  }
};

const evaluateEntryState = (id: string, snapshot: BufferedBigQueryEntry): 'ready' | 'skipped' | 'dropped' => {
  const meta = failureTracker.get(id);
  if (!meta) return 'ready';

  const now = Date.now();
  const exceededFailures = meta.failures >= MAX_FAILURES_BEFORE_DROP;
  const exceededTimeout = now - meta.firstFailureAt >= FAILURE_TIMEOUT_MS;

  if (exceededFailures || exceededTimeout) {
    dropBufferedEntry(
      id,
      snapshot,
      `Dropping BigQuery row after ${meta.failures} failures${
        meta.lastErrorMessage ? ` (${meta.lastErrorMessage})` : ''
      }`
    );
    return 'dropped';
  }

  if (isShuttingDown) {
    return 'ready';
  }

  if (now < meta.nextRetryAt) {
    return 'skipped';
  }

  return 'ready';
};

const calculateBackoffDelay = (failures: number): number => {
  if (failures <= 0) return BACKOFF_INITIAL_MS;
  const delay = BACKOFF_INITIAL_MS * Math.pow(2, failures - 1);
  return Math.min(delay, BACKOFF_MAX_MS);
};

function scheduleNextBackoffFlush() {
  if (isShuttingDown) return;
  const now = Date.now();
  let earliest: number | null = null;

  for (const meta of failureTracker.values()) {
    if (meta.nextRetryAt <= now) {
      queueFlushAfter(0);
      return;
    }
    if (earliest === null || meta.nextRetryAt < earliest) {
      earliest = meta.nextRetryAt;
    }
  }

  if (earliest !== null) {
    queueFlushAt(earliest);
  }
}

function queueFlushAfter(delayMs: number) {
  queueFlushAt(Date.now() + Math.max(delayMs, 0));
}

function queueFlushAt(targetTime: number) {
  if (isShuttingDown) {
    return;
  }

  const now = Date.now();
  const delay = Math.max(targetTime - now, 0);

  if (queuedFlushTimer) {
    if (targetTime >= queuedFlushTime - 10) {
      return;
    }
    clearTimeout(queuedFlushTimer);
  }

  queuedFlushTime = targetTime;
  queuedFlushTimer = setTimeout(() => {
    queuedFlushTimer = null;
    queuedFlushTime = Infinity;
    flushBigQueryInserts().catch(err => logger.error('Error in queued BigQuery flush', err));
  }, delay);
}

const touchIdleTimer = () => {
  if (idleStopTimer) {
    clearTimeout(idleStopTimer);
  }
  if (isShuttingDown) {
    return;
  }

  idleStopTimer = setTimeout(() => {
    if (bigQueryInsertBuffer.size === 0 && failureTracker.size === 0) {
      idleStopTimer = null;
      return;
    }
    queueFlushAfter(0);
    touchIdleTimer();
  }, IDLE_STOP_AFTER_MS);
};

const ensureOnDemandScheduler = () => {
  if (isShuttingDown) return;
  registerShutdownHandlers();
  touchIdleTimer();
};

// QA: ensure shutdown drains all buffered rows and idle timer releases after inactivity.
const registerShutdownHandlers = () => {
  if (shutdownHandlersRegistered) return;
  shutdownHandlersRegistered = true;

  // Cloud Functions only (K_SERVICE is set on Cloud Run / Gen2). On the VPS
  // the runner's shutdown() calls flushBigQueryInserts() itself; a second
  // signal-driven flush loop here would race it for no benefit.
  if (!process.env.K_SERVICE) return;

  const handle = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`Received ${signal}, flushing BigQuery buffer before shutdown...`);

    if (queuedFlushTimer) {
      clearTimeout(queuedFlushTimer);
      queuedFlushTimer = null;
    }
    if (idleStopTimer) {
      clearTimeout(idleStopTimer);
      idleStopTimer = null;
    }

    while (bigQueryInsertBuffer.size > 0) {
      logger.info(`Shutdown flush: ${bigQueryInsertBuffer.size} BigQuery rows remaining...`);
      await flushBigQueryInserts();
    }
  };

  process.on('SIGTERM', () => handle('SIGTERM'));
  process.on('SIGINT', () => handle('SIGINT'));
};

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

export const getCheckHistory = async (
  websiteId: string,
  userId: string,
  limit: number = 100,
  offset: number = 0,
  startDate?: number,
  endDate?: number,
  statusFilter?: string,
  searchTerm?: string,
  includeFullDetails: boolean = false
): Promise<BigQueryCheckHistoryRow[]> => {
  try {
    // Full-detail queries select newly added columns (e.g. response_body_sample);
    // ensure schema evolution ran before referencing them, or the SELECT 500s
    // with "Unrecognized name" until the first post-deploy insert adds them.
    if (includeFullDetails) {
      await ensureCheckHistoryTableSchema();
    }
    const columns = includeFullDetails ? FULL_HISTORY_COLUMNS : MINIMAL_HISTORY_COLUMNS;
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
    console.error('Error querying check history from BigQuery:', error);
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
    console.error('Error querying user check history for export:', error);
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
    console.error('Error querying daily summary from BigQuery:', error);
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
    console.error('Error querying check history count from BigQuery:', error);
    throw error;
  }
};

// Maximum lookback for stats queries to prevent full-table scans
const MAX_STATS_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

// Lookback cap for the RAW-table fallback (getCheckStatsBatch). This path only fires for
// checks missing from check_daily_summaries — i.e. brand-new or long-idle checks that have
// ~no data in the window anyway. Capping it well below the 90-day primary path stops a
// single missing check from triggering a 90-day raw scan (~0.7 GiB/call). Checks that HAVE
// summary data never reach this fallback, and timelines use a separate path entirely, so
// neither is affected. A genuine summary gap is repaired by backfillDailySummaries, not here.
const MAX_STATS_FALLBACK_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Hard ceiling on bytes billed for raw check_history_new stats scans. A normal batch scan is
// ~0.7 GiB; this caps a runaway (e.g. clustering degradation as the table grows) so the job
// ERRORS instead of silently scanning hundreds of GB. Callers treat the error as "no data".
const STATS_MAX_BYTES_BILLED = String(3 * 1024 * 1024 * 1024); // 3 GiB

// Every seed-row lookup (the last row before a window, `prior_row`/`prior_rows`) is bounded
// to 7 days before the window start. Unbounded, it read every partition of the table
// (~1.1 GiB per call, even for a today-only slice), since the day partitions are too small
// for clustering to prune. Active checks write a row at least every few hours whether up or
// down (the longest gap over 60 days, measured 2026-10-29, was under 3 days), so only a
// check disabled for a week loses its seed.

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
    console.error('Error querying check stats from BigQuery:', error);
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

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Multi-range stats orchestrator.
//
// Ranges longer than a day (7d / 30d / 60d / 90d) are served by a hybrid:
// `check_daily_summaries` for whole UTC days strictly before today (~12 MB
// regardless of range length) plus a focused `check_history_new` scan over
// today's partial slice. Shorter ranges (1h / 6h / 1d) stay on the raw
// scan, which already only touches ≤24h of data. Falls back to a pure raw
// scan on any failure or when the daily-summary table is empty for the
// requested window (newly-created check, aggregation not run yet).
//
// Daily summaries snap the range start to the nearest UTC midnight, so
// long ranges include a small extra slice of the boundary day — at worst
// the hours-into-today of `endDate`. The relative error is bounded by
// `endDateHourUtc / rangeDurationHours`: ≤12% for 7d, ≤3% for 30d, ≤1%
// for 90d. Negligible for uptime monitoring.
export const getCheckStatsMultiRange = async (
  websiteId: string,
  userId: string,
  ranges: string[],
  endDate?: number
): Promise<Record<string, CheckStatsResult>> => {
  const effectiveEndDate = typeof endDate === 'number' && endDate > 0 ? endDate : Date.now();
  const validRanges = ranges.filter(r => RANGE_DURATIONS_MS[r]).slice(0, MAX_RANGES);

  if (!validRanges.length) {
    throw new Error(`No valid ranges. Allowed: ${ALLOWED_RANGES.join(', ')}`);
  }

  const rangeEntries = validRanges.map(name => ({
    name,
    startDate: effectiveEndDate - RANGE_DURATIONS_MS[name],
    durationMs: RANGE_DURATIONS_MS[name],
  }));

  // Daily summaries cover whole UTC days strictly before endDate's UTC day.
  const endDateObj = new Date(effectiveEndDate);
  const todayUtcStart = Date.UTC(
    endDateObj.getUTCFullYear(),
    endDateObj.getUTCMonth(),
    endDateObj.getUTCDate(),
  );

  // Only route ranges strictly longer than a day through daily summaries.
  // 1d (and shorter) are kept on the raw scan path — the daily-summary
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

// Original implementation, retained as the fallback path. Scans
// `check_history_new` over the widest requested range with conditional
// aggregation per sub-range. Used directly when every requested range
// fits within today's UTC day, and as a safety net when the hybrid path
// can't produce a result (daily summaries empty, query error, etc.).
const _runMultiRangeRawScan = async (
  websiteId: string,
  userId: string,
  rangeEntries: Array<{ name: string; startDate: number; durationMs: number }>,
  effectiveEndDate: number,
): Promise<Record<string, CheckStatsResult>> => {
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

  const durationCols = rangeEntries.flatMap(r => {
    const s = r.name.replace(/[^a-z0-9]/g, '');
    // Clip each duration segment to the sub-range window [start, endDate]
    const clip = `GREATEST(0, UNIX_MILLIS(LEAST(seg_end, @endDate)) - UNIX_MILLIS(GREATEST(seg_start, @start_${s})))`;
    const overlap = `seg_end > @start_${s} AND seg_start < @endDate`;
    return [
      `SUM(IF(${overlap}, ${clip}, 0)) AS totalDurationMs_${s}`,
      `SUM(IF(${overlap} AND is_offline = 0, ${clip}, 0)) AS onlineDurationMs_${s}`,
      `SUM(IF(${overlap} AND is_offline = 1, ${clip}, 0)) AS offlineDurationMs_${s}`,
    ];
  });

  const query = `
    WITH range_rows AS (
      SELECT timestamp, status, response_time, confirmed, maintenance
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND timestamp >= @widestStartDate
        AND timestamp <= @endDate
    ),
    prior_row AS (
      SELECT timestamp, status, confirmed, maintenance
      FROM \`exit1-dev.checks.${TABLE_ID}\`
      WHERE website_id = @websiteId
        AND user_id = @userId
        AND timestamp < @widestStartDate
        AND timestamp >= TIMESTAMP_SUB(@widestStartDate, INTERVAL 7 DAY)
      ORDER BY timestamp DESC
      LIMIT 1
    ),
    seeded AS (
      SELECT timestamp, status, confirmed, maintenance FROM range_rows
      UNION ALL
      SELECT @widestStartDate AS timestamp, status, confirmed, maintenance FROM prior_row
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
        timestamp AS seg_start,
        is_offline,
        COALESCE(next_timestamp, @endDate) AS seg_end
      FROM ordered
      WHERE timestamp < @endDate
    ),
    agg_counts AS (
      SELECT ${countCols.join(',\n        ')}
      FROM range_rows
    ),
    agg_durations AS (
      SELECT ${durationCols.join(',\n        ')}
      FROM durations
    )
    SELECT * FROM agg_counts CROSS JOIN agg_durations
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

    const result: Record<string, CheckStatsResult> = {};
    for (const r of rangeEntries) {
      const s = r.name.replace(/[^a-z0-9]/g, '');
      const totalDurationMs = Number(row[`totalDurationMs_${s}`]) || 0;
      const onlineDurationMs = Number(row[`onlineDurationMs_${s}`]) || 0;
      const offlineDurationMs = Number(row[`offlineDurationMs_${s}`]) || 0;
      result[r.name] = {
        totalChecks: Number(row[`totalChecks_${s}`]) || 0,
        onlineChecks: Number(row[`onlineChecks_${s}`]) || 0,
        offlineChecks: Number(row[`offlineChecks_${s}`]) || 0,
        uptimePercentage: totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0,
        totalDurationMs,
        onlineDurationMs,
        offlineDurationMs,
        responseSampleCount: Number(row[`responseSampleCount_${s}`]) || 0,
        avgResponseTime: Number(row[`avgResponseTime_${s}`]) || 0,
        minResponseTime: Number(row[`minResponseTime_${s}`]) || 0,
        maxResponseTime: Number(row[`maxResponseTime_${s}`]) || 0,
      };
    }
    return result;
  } catch (error) {
    console.error('Error querying multi-range check stats from BigQuery:', error);
    throw error;
  }
};

// Hybrid path for multi-range stats. Splits each multi-day range into
// (a) a pre-today portion served by `check_daily_summaries` and (b) a
// today portion served by a focused `check_history_new` scan over the
// last ≤24h. Returns null when daily summaries hold no data for the
// requested window (caller falls back to a pure raw scan).
//
// Bytes scanned: ~12 MB (daily summaries) + ~16 MB (today slice) vs
// ~478 MB for a 30-day raw scan.
const _runMultiRangeHybrid = async (
  websiteId: string,
  userId: string,
  rangeEntries: Array<{ name: string; startDate: number; durationMs: number }>,
  multiDayRanges: Array<{ name: string; startDate: number; durationMs: number }>,
  effectiveEndDate: number,
  todayUtcStart: number,
): Promise<Record<string, CheckStatsResult> | null> => {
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
    { name: '__today__', startDate: todayUtcStart, durationMs: todaySliceDurationMs },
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
  const result: Record<string, CheckStatsResult> = {};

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

    // Durations: today's slice carries exact segment-derived durations;
    // the daily portion is approximated from counts (daily summaries
    // don't carry segment data). The approximation matches the raw scan
    // within rounding for continuously-monitored checks.
    const multiDayPortionMs = Math.max(0, todayUtcStart - r.startDate);
    const dailyTotalCounted = dailyOnline + dailyOffline;
    const dailyTotalDurationMs = dailyTotal > 0 ? multiDayPortionMs : 0;
    const dailyOnlineDurationMs = dailyTotalCounted > 0
      ? Math.round(multiDayPortionMs * dailyOnline / dailyTotalCounted)
      : 0;
    const dailyOfflineDurationMs = dailyTotalCounted > 0
      ? Math.round(multiDayPortionMs * dailyOffline / dailyTotalCounted)
      : 0;

    const totalDurationMs = dailyTotalDurationMs + todaySlice.totalDurationMs;
    const onlineDurationMs = dailyOnlineDurationMs + todaySlice.onlineDurationMs;
    const offlineDurationMs = dailyOfflineDurationMs + todaySlice.offlineDurationMs;

    result[r.name] = {
      totalChecks,
      onlineChecks,
      offlineChecks,
      uptimePercentage: totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0,
      totalDurationMs,
      onlineDurationMs,
      offlineDurationMs,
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

// Maximum websites per batch query against the RAW history table, where breadth
// genuinely drives scan cost. Truncation here is a deliberate cost ceiling — but it
// must always be logged, never silent (see truncateWebsiteIds).
const MAX_BATCH_WEBSITES = 25;

/**
 * Apply a hard cap, logging whenever it actually drops anything. Silent truncation is
 * how a 25-check ceiling hid behind a 50-check status page for months.
 */
const truncateWebsiteIds = (ids: string[], limit: number, context: string): string[] => {
  const { ids: capped, notice } = capWebsiteIds(ids, limit);
  if (notice) {
    logger.warn(
      `[${context}] Truncating ${notice.requested} website ids to ${notice.limit}; the remainder will report no data`,
      notice
    );
  }
  return capped;
};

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
    console.error('Error querying batch check stats from BigQuery:', error);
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
    console.error('Error querying check history for stats from BigQuery:', error);
    throw error;
  }
};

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
    console.error('Error querying incident intervals from BigQuery:', error);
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
    console.error('Error querying response time buckets from BigQuery:', error);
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
    console.error('Error querying combined report metrics from BigQuery:', error);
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
    console.error('Error querying incidents from BigQuery:', error);
    throw error;
  }
};

/**
 * Purge BigQuery history rows past the retention boundary for each user's tier.
 *
 * @param nanoUserIds — IDs of users entitled to the longer "paid" retention.
 *   Callers pass every user whose resolved tier is Pro (they get the
 *   widest retention — 1095 days). The remainder are purged at Free's
 *   retention. This coarse-grained approach is intentional: we don't want to
 *   issue one DELETE per tier here; the backstop query at the end cleans up
 *   anything older than the widest tier anyway.
 */
// The purge reads every partition older than free retention, which grows with Pro
// history (kept 1095 days), so it gets more room than the client default.
const PURGE_MAX_BYTES_BILLED = String(20 * 1024 * 1024 * 1024); // 20 GiB

export const purgeOldCheckHistory = async (nanoUserIds?: string[]): Promise<void> => {
  const now = Date.now();
  const paidSet = new Set(nanoUserIds ?? []);

  try {
    await ensureCheckHistoryTableSchema();

    // 1. Purge free-tier rows older than free retention (60 days).
    const freeRetentionDays = CONFIG.getHistoryRetentionDaysForTier('free');
    const freeCutoff = new Date(now - freeRetentionDays * 24 * 60 * 60 * 1000);
    if (paidSet.size > 0) {
      // Delete rows older than free retention that do NOT belong to paid users
      const freeQuery = `
        DELETE FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
        WHERE timestamp < @cutoffDate
          AND user_id NOT IN UNNEST(@nanoUserIds)
      `;
      await bigquery.query({
        query: freeQuery,
        params: { cutoffDate: freeCutoff, nanoUserIds: Array.from(paidSet) },
        maximumBytesBilled: PURGE_MAX_BYTES_BILLED,
      });
    } else {
      // No paid users – purge everything older than free retention
      const allQuery = `
        DELETE FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
        WHERE timestamp < @cutoffDate
      `;
      await bigquery.query({
        query: allQuery,
        params: { cutoffDate: freeCutoff },
        maximumBytesBilled: PURGE_MAX_BYTES_BILLED,
      });
    }

    // 2. Backstop: purge anything older than the widest tier retention (Pro).
    //    Catches Nano data older than 60d (Nano's retention dropped from 365 → 60 in the
    //    tier restructure) and Pro data older than 1095d.
    const maxRetentionDays = CONFIG.getHistoryRetentionDaysForTier('pro');
    const maxCutoff = new Date(now - maxRetentionDays * 24 * 60 * 60 * 1000);
    const maxQuery = `
      DELETE FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
      WHERE timestamp < @cutoffDate
    `;
    await bigquery.query({
      query: maxQuery,
      params: { cutoffDate: maxCutoff },
      maximumBytesBilled: PURGE_MAX_BYTES_BILLED,
    });

    logger.info(`BigQuery retention purge completed (free cutoff=${freeCutoff.toISOString()}, max cutoff=${maxCutoff.toISOString()}, paid users=${paidSet.size})`);
  } catch (error) {
    logger.error('Error purging BigQuery history rows:', error);
    throw error;
  }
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
    console.error('Error querying database usage:', error);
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
        
        console.log(`Region ${region}: ${billed} billed, ${processed} processed`);
        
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
        console.warn(`Error querying usage in ${region}:`, msg);
      }
    }
  }
  
  return bestResult;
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
    console.error('Error querying batch daily summary from BigQuery:', error);
    throw error;
  }
};

// ============================================================================
// PRE-AGGREGATED DAILY SUMMARIES
// ============================================================================
// These functions support a pre-aggregated daily summaries table that reduces
// timeline view query costs by 80-90% by avoiding real-time aggregation.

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

let dailySummarySchemaReady = false;

/**
 * Ensures the daily summaries table exists with the correct schema
 */
async function ensureDailySummaryTableSchema(): Promise<void> {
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
    }
    dailySummarySchemaReady = true;
  } catch (e) {
    logger.warn("Daily summary table creation failed (continuing best-effort)", { 
      error: (e as Error)?.message ?? String(e) 
    });
  }
}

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
    // Use MERGE to upsert - this allows re-running for the same day without duplicates
    const query = `
      MERGE INTO \`${bigquery.projectId}.${DATASET_ID}.${DAILY_SUMMARY_TABLE_ID}\` AS target
      USING (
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
          FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
          WHERE timestamp >= @dayStart
            AND timestamp < @dayEnd
          GROUP BY website_id, user_id, day
        ),
        -- Calculate issue_count using segment analysis (same logic as getCheckHistoryDailySummary)
        range_rows AS (
          SELECT website_id, user_id, timestamp, status, confirmed, maintenance
          FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
          WHERE timestamp >= @dayStart
            AND timestamp < @dayEnd
        ),
        prior_rows AS (
          SELECT website_id, user_id, timestamp, status, confirmed, maintenance
          FROM \`${bigquery.projectId}.${DATASET_ID}.${TABLE_ID}\`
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
          AND daily_data.user_id = issue_counts.user_id
      ) AS source
      ON target.website_id = source.website_id 
        AND target.user_id = source.user_id 
        AND target.day = source.day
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
                source.min_response_time, source.max_response_time, source.aggregated_at)
    `;

    const params = {
      dayStart,
      dayEnd,
    };

    const [job] = await bigquery.createQueryJob({ query, params });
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
 */
export const getUptimeFromDailySummaries = async (
  websiteIds: string[],
  userId: string,
  startDate: number,
  endDate?: number
): Promise<BatchCheckStats[]> => {
  if (!websiteIds.length) return [];

  const limitedIds = truncateWebsiteIds(websiteIds, MAX_SUMMARY_WEBSITES, 'getUptimeFromDailySummaries');
  const minStartDate = Date.now() - MAX_STATS_LOOKBACK_MS;
  const effectiveStart = Math.max(startDate > 0 ? startDate : 0, minStartDate);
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
 * @param startDate - Start date for backfill
 * @param endDate - End date for backfill (defaults to yesterday)
 */
export const backfillDailySummaries = async (
  startDate: Date,
  endDate?: Date
): Promise<{ daysProcessed: number; totalRows: number }> => {
  const end = endDate || new Date(Date.now() - 24 * 60 * 60 * 1000);
  let currentDate = new Date(startDate);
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
  return { daysProcessed, totalRows };
};
