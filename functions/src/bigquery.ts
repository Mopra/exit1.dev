import * as logger from 'firebase-functions/logger';
import * as shared from './bigquery-shared';
import {
  bigquery,
  DATASET_ID,
  TABLE_ID,
  ensureCheckHistoryTableSchema,
} from './bigquery-shared';
import * as history from './bigquery-history';
import * as reports from './bigquery-reports';
import * as retention from './bigquery-retention';
import * as stats from './bigquery-stats';
import * as summaries from './bigquery-daily-summaries';

// Facade. The names below live in other modules now and are re-exported here so
// every importer of bigquery.ts keeps working. Values are assigned, not written
// as `export { x } from`, so the properties stay writable:
// history-check-reads.test.ts replaces functions on this module's exports.
export const DEFAULT_HISTORY_LOOKBACK_MS = shared.DEFAULT_HISTORY_LOOKBACK_MS;
export const resolveHistoryStart = shared.resolveHistoryStart;
export type { BigQueryCheckHistoryRow, BigQueryLatestStatusRow, DailySummary, BatchDailySummary } from './bigquery-history';
export const getCheckHistory = history.getCheckHistory;
export const getCheckHistoryTablePage = history.getCheckHistoryTablePage;
export const getUserCheckHistoryForExport = history.getUserCheckHistoryForExport;
export const getCheckHistoryDailySummary = history.getCheckHistoryDailySummary;
export const getCheckHistoryCount = history.getCheckHistoryCount;
export const getCheckHistoryForStats = history.getCheckHistoryForStats;
export const getCheckHistoryDailySummaryBatch = history.getCheckHistoryDailySummaryBatch;
export type { BigQueryIncidentIntervalRow, BigQueryResponseTimeBucketRow, CombinedReportMetrics } from './bigquery-reports';
export const getIncidentIntervals = reports.getIncidentIntervals;
export const getResponseTimeBuckets = reports.getResponseTimeBuckets;
export const getReportMetricsCombined = reports.getReportMetricsCombined;
export const getIncidentsForHour = reports.getIncidentsForHour;
export const listAccountsWithOldHistory = retention.listAccountsWithOldHistory;
export const listAccountsWithOldSummaries = retention.listAccountsWithOldSummaries;
export const listAccountsWithOldReports = retention.listAccountsWithOldReports;
export const purgeOldCheckHistory = retention.purgeOldCheckHistory;
export const purgeOldDailySummaries = retention.purgeOldDailySummaries;
export const purgeOldReports = retention.purgeOldReports;
export const getDatabaseUsage = retention.getDatabaseUsage;
export const getQueryUsage = retention.getQueryUsage;
export type { CheckStatsResult, BatchCheckStats } from './bigquery-stats';
export const getCheckStats = stats.getCheckStats;
export const ALLOWED_RANGES = stats.ALLOWED_RANGES;
export const parseRangeToStartDate = stats.parseRangeToStartDate;
export const getCheckStatsMultiRange = stats.getCheckStatsMultiRange;
export const getCheckStatsBatch = stats.getCheckStatsBatch;
export const LIST_24H_MAX_IDS = stats.LIST_24H_MAX_IDS;
export const getListUptime24h = stats.getListUptime24h;
export const getLatestCheckStatuses = stats.getLatestCheckStatuses;
export type { PreAggregatedDailySummary } from './bigquery-daily-summaries';
export const aggregateDailySummaries = summaries.aggregateDailySummaries;
export const getPreAggregatedDailySummary = summaries.getPreAggregatedDailySummary;
export const getUptimeFromDailySummaries = summaries.getUptimeFromDailySummaries;
export const getPreAggregatedDailySummaryBatch = summaries.getPreAggregatedDailySummaryBatch;
export const backfillDailySummaries = summaries.backfillDailySummaries;
// End of the facade.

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
