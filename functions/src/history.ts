import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { createClerkClient } from "@clerk/backend";
import { firestore, getUserTier, getUserTierDetailed, PLAN_KEY_TO_TIER } from "./init";
import { CONFIG } from "./config";
import { clampStatsRange } from "./stats-range";
import {
  BigQueryCheckHistoryRow,
  listAccountsWithOldHistory,
  listAccountsWithOldReports,
  listAccountsWithOldSummaries,
  purgeOldCheckHistory,
  purgeOldDailySummaries,
  purgeOldReports,
  resolveHistoryStart,
} from "./bigquery";
import { CLERK_LIST_CHUNK } from "./clerk-users";
import { activePlanKeys, isClerkNotFound, planHistoryFloorMs, REPORT_PURGE_EXTRA_DAYS, runHistoryPurge, type ClerkAccount, type StoredUser } from "./history-retention";
import { PLAN_HOLD_FIELD } from "./plan-hold-policy";
import { CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV } from "./env";
import { FixedWindowRateLimiter } from "./rate-limit";
import { createHash } from "crypto";
import { resolveAccountId } from "./team-access";
import { assertCheckOwnership } from "./check-ownership";
import { accountHasChecks, getCheckById, listOwnedCheckIds } from "./checks-repo";
import { getUserFieldsByIds } from "./users-repo";
import { getReport } from "./report-metrics";
import { legacyReportFields, resolveReportWindow } from "./report-policy";
import { isValidTimeZone } from "./sla-time";

// ── Stats cache ──────────────────────────────────────────────────────────────
// Caches BigQuery stats results in Firestore to avoid re-scanning on repeated
// dashboard loads. 5-min TTL matches the status-page uptime cache pattern.
const STATS_CACHE_COLLECTION = 'stats_cache';
const STATS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface StatsCacheDoc {
  data: unknown;
  expiresAt: number;
}

/** Build a deterministic cache key from date range (rounded to day start). */
function statsCacheKey(uid: string, websiteIds: string[], startDate: number, endDate: number): string {
  // Round to day boundaries so minor timestamp jitter doesn't bust the cache
  const startDay = new Date(startDate).toISOString().slice(0, 10);
  const endDay = new Date(endDate).toISOString().slice(0, 10);
  // For single-website queries, use the ID directly for readability.
  // For batch queries, hash the sorted IDs to stay under Firestore's 1500-byte doc ID limit.
  const idsPart = websiteIds.length === 1
    ? websiteIds[0]
    : createHash('sha256').update(websiteIds.slice().sort().join(',')).digest('hex').slice(0, 16);
  return `${uid}_${idsPart}_${startDay}_${endDay}`;
}

async function getStatsCache(key: string): Promise<StatsCacheDoc | null> {
  try {
    const doc = await firestore.collection(STATS_CACHE_COLLECTION).doc(key).get();
    if (!doc.exists) return null;
    const cached = doc.data() as StatsCacheDoc;
    if (cached.expiresAt <= Date.now()) {
      // Clean up expired doc (fire-and-forget)
      doc.ref.delete().catch(() => {});
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

function setStatsCache(key: string, data: unknown): void {
  // Fire-and-forget — cache write failure is non-critical
  firestore.collection(STATS_CACHE_COLLECTION).doc(key).set({
    data,
    expiresAt: Date.now() + STATS_CACHE_TTL_MS,
  } satisfies StatsCacheDoc).catch((e) => {
    logger.warn(`[stats-cache] Failed to write cache for ${key}:`, e);
  });
}

/** Oldest moment the account's plan lets it read from the daily summaries. One Firestore read. */
async function summaryFloorMs(uid: string): Promise<number> {
  return planHistoryFloorMs(await getUserTierDetailed(uid), Date.now());
}

const bigQueryHistoryLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 50_000 });
const BIGQUERY_HISTORY_LIMITS = {
  perUserPerMinute: 60,
  perWebsitePerMinute: 30,
};

// Separate rate limiter for expensive aggregate queries (stats)
// These queries scan large amounts of data and are more costly
const bigQueryStatsLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });
const BIGQUERY_STATS_LIMITS = {
  // Lower limits to prevent cost runaway from API abuse
  perUserPerMinute: 10, // 10 stats queries per user per minute
  perWebsitePerMinute: 5, // 5 stats queries per website per minute
};

// The Reports page has its own budget. One person clicking through six ranges in
// two tabs makes 12 calls per check, so a minute has room for two checks and
// some going back and forth. The hour and the day stop a script.
// Cost: a call reads at most about 750 MB (usually far less), so one account
// reads at most 90 GB an hour and 150 GB a day, about 0.85 USD a day at list
// price. Counted per instance, like the other limiters here.
const REPORT_METRICS_LIMITS = { perMinute: 30, perHour: 120, perDay: 200 };
const reportMinuteLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });
const reportHourLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60_000, maxKeys: 10_000 });
const reportDayLimiter = new FixedWindowRateLimiter({ windowMs: 24 * 60 * 60_000, maxKeys: 10_000 });

function enforceReportMetricsRateLimit(accountId: string): void {
  const now = Date.now();
  const minute = reportMinuteLimiter.consume(accountId, REPORT_METRICS_LIMITS.perMinute, now);
  if (!minute.allowed) {
    // The page waits this long and asks again by itself.
    const retryAfterSeconds = Math.max(1, minute.resetAfterSeconds);
    throw new HttpsError("resource-exhausted", `Rate limit exceeded. Try again in ${retryAfterSeconds}s.`, { retryAfterSeconds });
  }
  // A refused call does not count against the longer windows.
  const hour = reportHourLimiter.consume(accountId, REPORT_METRICS_LIMITS.perHour, now);
  const long = hour.allowed ? reportDayLimiter.consume(accountId, REPORT_METRICS_LIMITS.perDay, now) : hour;
  if (!long.allowed) {
    // No retryAfterSeconds: this wait is too long for the page to sit out.
    const minutes = Math.max(1, Math.ceil(long.resetAfterSeconds / 60));
    const wait = minutes < 120 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${Math.ceil(minutes / 60)} hours`;
    throw new HttpsError("resource-exhausted", `This account has loaded too many reports. Try again in ${wait}.`);
  }
}

function enforceBigQueryHistoryRateLimit(userId: string, websiteId: string): void {
  const now = Date.now();
  const userDecision = bigQueryHistoryLimiter.consume(`bq-history:user:${userId}`, BIGQUERY_HISTORY_LIMITS.perUserPerMinute, now);
  if (!userDecision.allowed) {
    throw new HttpsError(
      "resource-exhausted",
      `Rate limit exceeded. Try again in ${userDecision.retryAfterSeconds ?? userDecision.resetAfterSeconds}s.`,
      { retryAfterSeconds: userDecision.retryAfterSeconds ?? userDecision.resetAfterSeconds }
    );
  }

  const websiteDecision = bigQueryHistoryLimiter.consume(
    `bq-history:user:${userId}:website:${websiteId}`,
    BIGQUERY_HISTORY_LIMITS.perWebsitePerMinute,
    now
  );
  if (!websiteDecision.allowed) {
    throw new HttpsError(
      "resource-exhausted",
      `Rate limit exceeded. Try again in ${websiteDecision.retryAfterSeconds ?? websiteDecision.resetAfterSeconds}s.`,
      { retryAfterSeconds: websiteDecision.retryAfterSeconds ?? websiteDecision.resetAfterSeconds }
    );
  }
}

// Enforce stricter rate limits for expensive aggregate queries (stats)
function enforceBigQueryStatsRateLimit(userId: string, websiteId?: string): void {
  const now = Date.now();
  const userDecision = bigQueryStatsLimiter.consume(
    `bq-stats:user:${userId}`,
    BIGQUERY_STATS_LIMITS.perUserPerMinute,
    now
  );
  if (!userDecision.allowed) {
    throw new HttpsError(
      "resource-exhausted",
      `Stats rate limit exceeded. Try again in ${userDecision.retryAfterSeconds ?? userDecision.resetAfterSeconds}s.`,
      { retryAfterSeconds: userDecision.retryAfterSeconds ?? userDecision.resetAfterSeconds }
    );
  }

  // Per-website limit only if websiteId is provided
  if (websiteId) {
    const websiteDecision = bigQueryStatsLimiter.consume(
      `bq-stats:user:${userId}:website:${websiteId}`,
      BIGQUERY_STATS_LIMITS.perWebsitePerMinute,
      now
    );
    if (!websiteDecision.allowed) {
      throw new HttpsError(
        "resource-exhausted",
        `Stats rate limit exceeded. Try again in ${websiteDecision.retryAfterSeconds ?? websiteDecision.resetAfterSeconds}s.`,
        { retryAfterSeconds: websiteDecision.retryAfterSeconds ?? websiteDecision.resetAfterSeconds }
      );
    }
  }
}

// Helper function to safely parse BigQuery timestamp
function parseBigQueryTimestamp(
  timestamp: unknown,
  entryId: string,
  fallback: number = Date.now()
): number {
  try {
    if (!timestamp) {
      logger.warn(`Missing timestamp for entry ${entryId}, using fallback`);
      return fallback;
    }

    if (typeof timestamp === 'object' && timestamp !== null && 'value' in timestamp) {
      // Expected format: { value: string }
      const value = (timestamp as { value: unknown }).value;
      if (typeof value === 'string' && value) {
        const parsed = new Date(value).getTime();
        if (!isNaN(parsed)) {
          return parsed;
        }
        logger.warn(`Invalid timestamp value for entry ${entryId}: ${value}`);
      }
    } else if (timestamp instanceof Date) {
      // Direct Date object
      return timestamp.getTime();
    } else if (typeof timestamp === 'number') {
      // Already a timestamp number
      if (!isNaN(timestamp) && timestamp > 0) {
        return timestamp;
      }
      logger.warn(`Invalid timestamp number for entry ${entryId}: ${timestamp}`);
    } else if (typeof timestamp === 'string') {
      // String timestamp
      const parsed = new Date(timestamp).getTime();
      if (!isNaN(parsed)) {
        return parsed;
      }
      logger.warn(`Invalid timestamp string for entry ${entryId}: ${timestamp}`);
    } else {
      logger.warn(`Unexpected timestamp format for entry ${entryId}:`, typeof timestamp);
    }
  } catch (e) {
    logger.error(`Error parsing timestamp for entry ${entryId}:`, e);
  }
  return fallback;
}

// Callable function to get check history from BigQuery
export const getCheckHistoryBigQuery = onCall({
  cors: true,
  maxInstances: 10,
  timeoutSeconds: 540, // 9 minutes max timeout
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const {
    websiteId,
    page = 1,
    limit = 25,
    searchTerm = '',
    statusFilter = 'all',
    startDate,
    endDate,
    includeFullDetails = false, // New param: request full column set for detail views
    forExport = false, // The export on the Logs page: up to 10,000 rows with region columns
    // 'table': only what the Logs table shows. The page also sends includeFullDetails,
    // so a backend without this parameter answers with full rows.
    columns,
  } = request.data;
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }

  // Cap limit to prevent excessive queries
  const cappedLimit = Math.min(limit, 10000);

  logger.debug(`BigQuery request: websiteId=${websiteId}, page=${page}, limit=${cappedLimit}, statusFilter=${statusFilter}, searchTerm=${searchTerm}, startDate=${startDate}, endDate=${endDate}`);

  try {
    // Verify the user owns this website
    await assertCheckOwnership(uid, websiteId);

    enforceBigQueryHistoryRateLimit(uid, websiteId);
    // An export is one large read, so it also counts as an expensive query.
    if (forExport === true) enforceBigQueryStatsRateLimit(uid, websiteId);

    logger.debug(`Website ownership verified for ${websiteId}`);

    // Import BigQuery function
    const { getCheckHistory, getCheckHistoryTablePage } = await import('./bigquery.js');

    // Calculate offset for pagination
    const offset = (page - 1) * cappedLimit;

    logger.debug(`Calling BigQuery with offset=${offset}, limit=${cappedLimit}`);

    // An export never reaches back past the plan's own history.
    const historyStart = forExport === true
      ? Math.max(resolveHistoryStart(startDate, endDate), await summaryFloorMs(uid))
      : startDate;

    // COST OPTIMIZATION: Fetch limit + 1 to determine hasNext without a separate COUNT query
    // This eliminates one BigQuery query per page load
    const tablePage = columns === 'table' && forExport !== true
      ? await getCheckHistoryTablePage(
        websiteId,
        uid,
        cappedLimit,
        offset,
        startDate,
        endDate,
        statusFilter === 'all' ? undefined : statusFilter,
        searchTerm
      )
      : null;
    const history = tablePage ? tablePage.rows : await getCheckHistory(
      websiteId,
      uid,
      cappedLimit + 1, // Fetch one extra to detect if there's a next page
      offset,
      historyStart,
      endDate,
      statusFilter === 'all' ? undefined : statusFilter,
      searchTerm,
      forExport === true ? 'export' : Boolean(includeFullDetails) // Which column set
    );

    // Safely handle history data - ensure it's an array
    const historyArray = Array.isArray(history) ? history : [];
    if (!Array.isArray(history)) {
      logger.warn(`BigQuery returned non-array history for website ${websiteId}, type: ${typeof history}`);
    }

    // Determine pagination based on results
    const hasNext = tablePage ? tablePage.hasNext : historyArray.length > cappedLimit;
    const hasPrev = page > 1;
    
    // Trim to requested limit (remove the extra row used for hasNext detection)
    const trimmedHistory = hasNext && !tablePage ? historyArray.slice(0, cappedLimit) : historyArray;

    // Safely map history entries with defensive timestamp parsing
    const mappedHistory = trimmedHistory.map((entry: BigQueryCheckHistoryRow) => {
      const timestampValue = parseBigQueryTimestamp(entry.timestamp, entry.id || 'unknown');
      return {
        id: entry.id || '',
        websiteId: entry.website_id || websiteId,
        userId: entry.user_id || uid,
        timestamp: timestampValue,
        status: entry.status || 'unknown',
        responseTime: entry.response_time ?? undefined,
        statusCode: entry.status_code ?? undefined,
        error: entry.error ?? undefined,
        // Only include detailed fields if requested and available
        dnsMs: entry.dns_ms ?? undefined,
        connectMs: entry.connect_ms ?? undefined,
        tlsMs: entry.tls_ms ?? undefined,
        ttfbMs: entry.ttfb_ms ?? undefined,
        createdAt: timestampValue,
        targetHostname: entry.target_hostname ?? undefined,
        targetIp: entry.target_ip ?? undefined,
        targetIpsJson: entry.target_ips_json ?? undefined,
        targetIpFamily: entry.target_ip_family ?? undefined,
        targetCountry: entry.target_country ?? undefined,
        targetRegion: entry.target_region ?? undefined,
        targetCity: entry.target_city ?? undefined,
        targetLatitude: entry.target_latitude ?? undefined,
        targetLongitude: entry.target_longitude ?? undefined,
        targetAsn: entry.target_asn ?? undefined,
        targetOrg: entry.target_org ?? undefined,
        targetIsp: entry.target_isp ?? undefined,
        pingTtl: entry.ping_ttl ?? undefined,
        pingPacketLoss: entry.ping_packet_loss ?? undefined,
        cdnProvider: entry.cdn_provider ?? undefined,
        edgePop: entry.edge_pop ?? undefined,
        edgeRayId: entry.edge_ray_id ?? undefined,
        edgeHeadersJson: entry.edge_headers_json ?? undefined,
        redirectLocation: entry.redirect_location ?? undefined,
        responseBodySample: entry.response_body_sample ?? undefined,
        region: entry.region ?? undefined,
        peerRegion: entry.peer_region ?? undefined,
        peerStatus: entry.peer_status ?? undefined,
        peerResponseTime: entry.peer_response_time ?? undefined,
        peerStatusCode: entry.peer_status_code ?? undefined,
        peerCheckedAt: entry.peer_checked_at != null ? parseBigQueryTimestamp(entry.peer_checked_at, entry.id || 'unknown') : undefined,
        peerReachable: entry.peer_reachable ?? undefined,
        confirmed: entry.confirmed ?? undefined,
        alertSent: entry.alert_sent ?? undefined,
      };
    });

    return {
      success: true,
      data: {
        data: mappedHistory,
        pagination: {
          page,
          limit: cappedLimit,
          // NOTE: total and totalPages are no longer accurate without count query
          // Use -1 to indicate "unknown" - frontend should use hasNext for pagination
          total: -1,
          totalPages: -1,
          hasNext,
          hasPrev
        }
      }
    };
  } catch (error) {
    logger.error(`Failed to get BigQuery check history for website ${websiteId}:`, error);

    // Preserve HttpsError to maintain CORS headers
    if (error instanceof HttpsError) {
      throw error;
    }

    // Convert other errors to HttpsError for proper CORS handling
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new HttpsError('internal', `Failed to get check history: ${message}`);
  }
});

// New function to get aggregated statistics
export const getCheckStatsBigQuery = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteId, startDate, endDate } = request.data;
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }

  // Enforce stricter rate limits for expensive stats queries
  enforceBigQueryStatsRateLimit(uid, websiteId);

  try {
    // Verify the user owns this website
    const websiteData = await getCheckById(websiteId);
    if (!websiteData) {
      throw new HttpsError("not-found", "Website not found");
    }
    if (websiteData.userId !== uid) {
      throw new HttpsError("permission-denied", "Access denied");
    }

    // No tier gate. Stats over a user's own history are not a plan feature: the
    // batch variant that powers Reports has never been gated, and the plan
    // matrix sells no such line. Until 2026-09-07 this refused everything below
    // Nano, which would have blocked Indie, a paid tier. Ownership is checked
    // above; the tier only bounds how far back the data goes.

    const requestedEnd = Number.isFinite(endDate) ? Number(endDate) : Date.now();
    const requestedStart = Math.max(resolveHistoryStart(startDate, requestedEnd), await summaryFloorMs(uid));
    const createdAt = typeof websiteData.createdAt === "number" ? websiteData.createdAt : 0;
    const effectiveStart = createdAt > 0 ? Math.max(requestedStart, createdAt) : requestedStart;
    const effectiveEnd = requestedEnd > 0 ? requestedEnd : Date.now();

    // Check Firestore cache before hitting BigQuery
    const cacheKey = statsCacheKey(uid, [websiteId], effectiveStart, effectiveEnd);
    const cached = await getStatsCache(cacheKey);
    if (cached) {
      return { success: true, data: cached.data };
    }

    const { getUptimeFromDailySummaries } = await import('./bigquery.js');
    const stats = (await getUptimeFromDailySummaries([websiteId], uid, effectiveStart, effectiveEnd))[0];

    setStatsCache(cacheKey, stats);

    return {
      success: true,
      data: stats
    };
  } catch (error) {
    logger.error(`Failed to get BigQuery check stats for website ${websiteId}:`, error);

    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new HttpsError('internal', `Failed to get check stats: ${message}`);
  }
});

// Batch stats callable - get stats for multiple websites in one query (cost optimized)
// This replaces N individual getCheckStatsBigQuery calls with a single batch query
export const getCheckStatsBatchBigQuery = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteIds, startDate, endDate } = request.data;
  if (!Array.isArray(websiteIds) || websiteIds.length === 0) {
    throw new HttpsError("invalid-argument", "websiteIds array is required");
  }

  // Enforce stricter rate limits for expensive batch stats queries
  // Only user-level limit since this is a batch operation
  enforceBigQueryStatsRateLimit(uid);

  // Limit to prevent abuse. This has to cover a whole account, not a page of it —
  // truncating here silently computed account-wide uptime from a subset and presented
  // it as the total. The underlying daily-summary query chunks, so breadth is cheap.
  const MAX_BATCH_SIZE = 500;
  if (websiteIds.length > MAX_BATCH_SIZE) {
    logger.warn(`getCheckStatsBatchBigQuery: truncating ${websiteIds.length} ids to ${MAX_BATCH_SIZE}`);
  }
  const limitedIds = websiteIds.slice(0, MAX_BATCH_SIZE);

  try {
    // Verify user owns all requested websites using a single batch query
    // This reduces N individual Firestore reads to 1 query (or 2 if > 30 IDs due to Firestore 'in' limit)
    const validIds: string[] = [];
    
    // Firestore 'in' queries are limited to 30 values, so we chunk if needed
    const FIRESTORE_IN_LIMIT = 30;
    for (let i = 0; i < limitedIds.length; i += FIRESTORE_IN_LIMIT) {
      const chunk = limitedIds.slice(i, i + FIRESTORE_IN_LIMIT);
      validIds.push(...(await listOwnedCheckIds(uid, chunk)));
    }

    if (validIds.length === 0) {
      return { success: true, data: [] };
    }

    // The table keeps every account's rows for three years, so the plan's own
    // limit is applied here. The cache key holds the limited start.
    const requestedEnd = Number.isFinite(endDate) ? Number(endDate) : Date.now();
    const requestedStart = Math.max(resolveHistoryStart(startDate, requestedEnd), await summaryFloorMs(uid));

    // Check Firestore cache before hitting BigQuery
    const cacheKey = statsCacheKey(uid, validIds, requestedStart, requestedEnd);
    const cached = await getStatsCache(cacheKey);
    if (cached) {
      return { success: true, data: cached.data };
    }

    const { getUptimeFromDailySummaries } = await import('./bigquery.js');
    const stats = await getUptimeFromDailySummaries(validIds, uid, requestedStart, requestedEnd);

    setStatsCache(cacheKey, stats);

    return {
      success: true,
      data: stats
    };
  } catch (error) {
    logger.error(`Failed to get batch BigQuery check stats:`, error);

    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new HttpsError('internal', `Failed to get batch check stats: ${message}`);
  }
});

// Helper function to get day start timestamp
function getDayStart(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// Callable function to get daily summary for timeline view (aggregated by day)
export const getCheckHistoryDailySummary = onCall({
  cors: true,
  maxInstances: 10,
  timeoutSeconds: 540,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteId, startDate, endDate } = request.data;
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }
  if (!startDate || !endDate) {
    throw new HttpsError("invalid-argument", "Start date and end date are required");
  }

  // Enforce stricter rate limits for expensive daily summary queries
  enforceBigQueryStatsRateLimit(uid, websiteId);

  const startDateObj = new Date(startDate);
  const endDateObj = new Date(endDate);
  logger.debug(`[getCheckHistoryDailySummary] Request received: websiteId=${websiteId}, startDate=${startDateObj.toISOString()}, endDate=${endDateObj.toISOString()}, uid=${uid}`);

  try {
    // Verify the user owns this website
    const websiteData = await getCheckById(websiteId);
    if (!websiteData) {
      logger.warn(`[getCheckHistoryDailySummary] Website not found: ${websiteId}`);
      throw new HttpsError("not-found", "Website not found");
    }
    if (websiteData.userId !== uid) {
      logger.warn(`[getCheckHistoryDailySummary] Access denied: user ${uid} does not own website ${websiteId}`);
      throw new HttpsError("permission-denied", "Access denied");
    }

    // No tier gate; see getCheckStatsBigQuery. Daily summaries of the user's
    // own checks are not a plan feature, and the old Nano-only check would have
    // refused Indie. The plan only limits how far back they go; older days come
    // back as "unknown".
    const start = Math.max(startDateObj.getTime(), await summaryFloorMs(uid));

    logger.debug(`[getCheckHistoryDailySummary] Calling BigQuery for website ${websiteId}`);

    // Import BigQuery functions - prefer pre-aggregated data for cost savings
    const { getPreAggregatedDailySummary } = await import('./bigquery.js');

    // Get daily summaries (uses pre-aggregated table with fallback to real-time)
    // Pre-aggregated data reduces query costs by 80-90%
    const summaries = start < endDateObj.getTime()
      ? await getPreAggregatedDailySummary(websiteId, uid, start, endDateObj.getTime())
      : [];

    logger.debug(`[getCheckHistoryDailySummary] BigQuery returned ${summaries.length} daily summaries`);

    // Convert to format expected by frontend (one CheckHistory-like object per day)
    const history = summaries.map((summary) => {
      const dayStart = summary.day.getTime();
      const totalChecks = Number.isFinite(summary.totalChecks) ? summary.totalChecks : 0;
      const hasData = totalChecks > 0;
      return {
        id: `${websiteId}_${dayStart}`,
        websiteId,
        userId: uid,
        timestamp: dayStart,
        status: hasData ? (summary.hasIssues ? 'offline' : 'online') : 'unknown',
        detailedStatus: hasData ? (summary.hasIssues ? 'DOWN' : 'UP') : undefined,
        responseTime: hasData && summary.avgResponseTime != null ? Math.round(summary.avgResponseTime) : undefined,
        totalChecks,
        issueCount: summary.issueCount,
      };
    });

    // Fill in missing days (days with no data) as green (no issues)
    const allDays: typeof history = [];
    const dayMs = 24 * 60 * 60 * 1000;
    const startDay = getDayStart(startDate);
    const endDay = getDayStart(endDate);

    logger.debug(`Daily summary: Found ${summaries.length} days with data, filling range from ${new Date(startDay).toISOString()} to ${new Date(endDay).toISOString()}`);

    const summaryMap = new Map<number, typeof history[0]>();
    history.forEach(h => {
      const day = getDayStart(h.timestamp);
      summaryMap.set(day, h);
    });

    for (let day = startDay; day <= endDay; day += dayMs) {
      const existing = summaryMap.get(day);
      if (existing) {
        allDays.push(existing);
      } else {
        // Day with no data - assume no issues (green)
        allDays.push({
          id: `${websiteId}_${day}`,
          websiteId,
          userId: uid,
          timestamp: day,
          status: 'unknown',
          detailedStatus: undefined,
          responseTime: undefined,
          totalChecks: 0,
          issueCount: 0,
        });
      }
    }

    return {
      success: true,
      data: {
        data: allDays,
        pagination: {
          page: 1,
          limit: allDays.length,
          total: allDays.length,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        }
      }
    };
  } catch (error) {
    logger.error(`Failed to get daily summary for website ${websiteId}:`, error);

    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new HttpsError('internal', `Failed to get daily summary: ${message}`);
  }
});

// Uptime, outages and response times of one check over a range, for the Reports page.
export const getCheckReportMetrics = onCall({
  cors: true,
  maxInstances: 10,
  timeoutSeconds: 540,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  // timeZone decides where a day begins. Tabs from before it existed get UTC.
  const { websiteId, startDate, endDate, timeZone } = request.data;
  if (!websiteId) {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }
  if (!Number.isFinite(startDate) || !Number.isFinite(endDate)) {
    throw new HttpsError("invalid-argument", "Start date and end date are required");
  }
  if (endDate <= startDate) {
    throw new HttpsError("invalid-argument", "End date must be after start date");
  }

  enforceReportMetricsRateLimit(uid);

  try {
    const websiteData = await getCheckById(websiteId);
    if (!websiteData) {
      throw new HttpsError("not-found", "Website not found");
    }
    if (websiteData.userId !== uid) {
      throw new HttpsError("permission-denied", "Access denied");
    }

    const nowMs = Date.now();
    const { createdAt } = websiteData;
    const window = resolveReportWindow({
      startDate,
      endDate,
      nowMs,
      planFloorMs: await summaryFloorMs(uid),
      createdAtMs: typeof createdAt === "number" && createdAt > 0 ? createdAt : null,
    });
    const report = await getReport(websiteId, uid, window, {
      timeZone: isValidTimeZone(timeZone) ? timeZone : "UTC",
      checkFrequency: websiteData.checkFrequency,
      nowMs,
    });
    return { success: true, data: { ...legacyReportFields(report), report } };
  } catch (error) {
    logger.error(`Failed to get report metrics for website ${websiteId}:`, error);

    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new HttpsError('internal', `Failed to get report metrics: ${message}`);
  }
});

// Callable function to get check history for statistics
export const getCheckHistoryForStats = onCall({
  // Clerk keys let the tier lookup refresh a stale cache, so a paid account is
  // never clamped to the Free window by a failed-open lookup.
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  const { websiteId, startDate: rawStartDate, endDate: rawEndDate } = request.data || {};
  if (!websiteId || typeof websiteId !== "string") {
    throw new HttpsError("invalid-argument", "Website ID is required");
  }
  enforceBigQueryStatsRateLimit(uid, websiteId);

  try {
    // Verify the user owns this website
    const websiteData = await getCheckById(websiteId);
    if (!websiteData) {
      throw new Error("Website not found");
    }
    if (websiteData.userId !== uid) {
      throw new Error("Access denied");
    }

    // The range comes from the client. BigQuery bills by days scanned, so the
    // start is held inside the plan's history retention: a missing, zero or
    // ancient startDate would otherwise scan every partition.
    const now = Date.now();
    const tier = await getUserTier(uid);
    // Never tighter than the 90 days the stats views ask for.
    const retentionDays = Math.max(CONFIG.getHistoryRetentionDaysForTier(tier), 90);
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
    const { startDate, endDate } = clampStatsRange(rawStartDate, rawEndDate, now, retentionMs);

    // Import BigQuery function
    const { getCheckHistoryForStats } = await import('./bigquery.js');
    const history = await getCheckHistoryForStats(websiteId, uid, startDate, endDate);

    // Safely handle history data
    const historyArray = Array.isArray(history) ? history : [];
    if (!Array.isArray(history)) {
      logger.warn(`BigQuery returned non-array history for stats for website ${websiteId}, type: ${typeof history}`);
    }

    return {
      success: true,
      data: historyArray.map((entry: BigQueryCheckHistoryRow) => {
        const timestampValue = parseBigQueryTimestamp(entry.timestamp, entry.id || 'unknown');
        return {
          id: entry.id || '',
          websiteId: entry.website_id || websiteId,
          userId: entry.user_id || uid,
          timestamp: timestampValue,
          status: entry.status || 'unknown',
          responseTime: entry.response_time ?? undefined,
          statusCode: entry.status_code ?? undefined,
          error: entry.error ?? undefined,
          createdAt: timestampValue
        };
      })
    };
  } catch (error) {
    logger.error(`Failed to get BigQuery check history for stats for website ${websiteId}:`, error);
    throw new Error(`Failed to get check history for stats: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});

/** Raw tier and plan hold per user doc. Users without a doc are absent. */
async function readStoredUsers(userIds: string[]): Promise<Map<string, StoredUser>> {
  const out = new Map<string, StoredUser>();
  for (let i = 0; i < userIds.length; i += 300) {
    const chunk = userIds.slice(i, i + 300);
    const users = await getUserFieldsByIds(chunk, ['tier', PLAN_HOLD_FIELD]);
    users.forEach((user, j) => {
      if (user) out.set(chunk[j], user);
    });
  }
  return out;
}

/**
 * The purge asks production Clerk only, never the dev instance: there every real
 * account would look deleted or free.
 */
function createPurgeClerkClient() {
  const secretKey = CLERK_SECRET_KEY_PROD.value()?.trim();
  if (!secretKey) throw new Error('CLERK_SECRET_KEY_PROD is not set; cannot confirm plans');
  return createClerkClient({ secretKey });
}

/** Throws when a batch fails, so a partial answer never looks like missing accounts. */
async function readClerkAccounts(
  client: ReturnType<typeof createClerkClient>,
  userIds: string[],
): Promise<Map<string, ClerkAccount>> {
  const out = new Map<string, ClerkAccount>();
  for (let i = 0; i < userIds.length; i += CLERK_LIST_CHUNK) {
    const chunk = userIds.slice(i, i + CLERK_LIST_CHUNK);
    const res = await client.users.getUserList({ userId: chunk, limit: chunk.length });
    for (const u of res.data) {
      out.set(u.id, {
        hasProGrant: u.publicMetadata?.admin === true || u.publicMetadata?.lifetimeNano === true,
      });
    }
  }
  return out;
}

/** Nightly: delete check history, daily summaries and daily report facts past each account's plan retention. Rules in history-retention.ts. */
export async function runBigQueryHistoryPurge(): Promise<void> {
  try {
    const clerk = createPurgeClerkClient();
    const outcome = await runHistoryPurge({
      now: Date.now(),
      planTiers: PLAN_KEY_TO_TIER,
      tables: [
        { name: 'history', wholeDays: false, listCandidates: listAccountsWithOldHistory, deleteRows: purgeOldCheckHistory },
        { name: 'summaries', wholeDays: true, listCandidates: listAccountsWithOldSummaries, deleteRows: purgeOldDailySummaries },
        { name: 'reports', wholeDays: true, extraDays: REPORT_PURGE_EXTRA_DAYS, listCandidates: listAccountsWithOldReports, deleteRows: purgeOldReports },
      ],
      readStoredUsers,
      readClerkAccounts: (userIds) => readClerkAccounts(clerk, userIds),
      fetchActivePlanKeys: async (userId) =>
        activePlanKeys(await clerk.billing.getUserBillingSubscription(userId)),
      isMissingInClerk: async (userId) => {
        try {
          await clerk.users.getUser(userId);
          return false;
        } catch (error) {
          if (isClerkNotFound(error)) return true;
          throw error;
        }
      },
      ownsChecks: (userId) => accountHasChecks(userId),
    });

    if (outcome.status === 'skipped') {
      logger.error(`BigQuery retention purge skipped, nothing deleted: ${outcome.reason}`);
      return;
    }
    const onHold = outcome.kept.filter((k) => k.reason === 'on_hold');
    if (onHold.length > 0) {
      logger.info('BigQuery retention purge kept accounts on a plan hold', {
        accounts: onHold.length,
        sample: onHold.slice(0, 10).map((k) => k.userId),
      });
    }
    const unconfirmed = outcome.kept.filter((k) => k.reason !== 'on_hold');
    if (unconfirmed.length > 0) {
      const reasons: Record<string, number> = {};
      for (const k of unconfirmed) reasons[k.reason] = (reasons[k.reason] ?? 0) + 1;
      logger.error('BigQuery retention purge kept accounts whose plan could not be confirmed', {
        accounts: unconfirmed.length,
        reasons,
        sample: unconfirmed.slice(0, 10),
      });
    }
    for (const { table, deletedRows, request, error } of outcome.tables) {
      const accounts = Object.fromEntries((request?.groups ?? []).map((g) => [g.tier, g.userIds.length]));
      if (error !== undefined) logger.error(`BigQuery retention purge failed for ${table}`, { error, accounts });
      else logger.info(`BigQuery retention purge completed for ${table}`, { deletedRows, accounts });
    }
  } catch (error) {
    logger.error("BigQuery retention purge failed:", error);
  }
}

/**
 * Scheduled function to aggregate daily summaries.
 * Runs twice daily (02:00 and 14:00 UTC) to keep pre-aggregated data fresh.
 * The MERGE query is idempotent (upsert), so re-running for the same day is safe.
 * Each run aggregates both yesterday (catch-up) and today (partial day).
 */
export async function runDailySummaryAggregation(): Promise<void> {
  try {
    const { aggregateDailySummaries } = await import('./bigquery.js');

    // Aggregate yesterday (catch-up in case a previous run was missed)
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const yesterdayRows = await aggregateDailySummaries(yesterday);

    // Aggregate today (partial day — will be overwritten by later runs)
    const today = new Date();
    const todayRows = await aggregateDailySummaries(today);

    logger.info(`Daily summary aggregation completed: ${yesterdayRows} rows for ${yesterday.toISOString().split('T')[0]}, ${todayRows} rows for ${today.toISOString().split('T')[0]}`);
  } catch (error) {
    logger.error("Daily summary aggregation failed:", error);
  }
}

