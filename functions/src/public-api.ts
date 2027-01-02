import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { Website, ApiKeyDoc, EmailSettings, WebhookSettings } from "./types";
import { addsDnsEvents, DNS_EVENTS_NEED_PAID_PLAN, normalizeEventList } from "./webhook-events";
import type { CheckStatsResult } from './bigquery';
import { FixedWindowRateLimiter, applyRateLimitHeaders, getClientIp } from "./rate-limit";
import { CONFIG, TIER_LIMITS } from "./config";
import { getUserTier, getUserTierDetailed, getMaxChecksForUser } from "./init";
import {
  IP_GUARD_PER_MINUTE,
  MAX_CHECKS_PAGE_SIZE,
  TierCache,
  resolveReadRateLimits,
  type ReadRateLimits,
} from "./public-api-rate-limits";
import { getDefaultExpectedStatusCodes, getDefaultHttpMethod } from "./check-defaults";
import { refuseHeadWithBodyRules, refuseMaxRedirects } from "./check-field-rules";
import { CheckRegion } from "./check-region";
import { hasScope, API_SCOPES } from "./api-scopes";
import { resolveBearerToken, buildWwwAuthenticate, MCP_TOKENS_COLLECTION } from "./mcp-oauth";
import { AGENT_SIGNUP_HINT } from "./agent-signup-policy";
import { getMemberAccess } from "./team-access";
import {
  normalizeCheckType,
  getCanonicalUrlKeySafe,
  hashCanonicalUrl,
  withFirestoreRetry,
  getUserCheckStats,
  findDuplicateCheckId,
  initializeUserCheckStats,
  refreshRateLimitWindows,
  createChecksWithinLimits,
  deleteCheckAndCount,
  enableCheckWithinLimits,
  heartbeatUrlOf,
  notifySettingsEdit,
} from "./check-helpers";
import {
  UNCLAIMED_MIN_INTERVAL_MINUTES,
  accountMaxChecks,
  accountMinIntervalMinutes,
  refuseAdd,
  refuseCheckUpdate,
  singleAddLimits,
  type AddRefusal,
} from "./check-limits-policy";
import type { DomainExpiry } from "./types";
// Loaded on first use: these pull in the alerting/Resend/BigQuery chain, which
// would otherwise run on every publicapi cold start.
/* eslint-disable @typescript-eslint/no-require-imports */
const checksModule = (): typeof import("./checks") => require("./checks");
const rdapClient = (): typeof import("./rdap-client") => require("./rdap-client");
const domainIntelligence = (): typeof import("./domain-intelligence") => require("./domain-intelligence");
const emailSend = (): typeof import("./email-send") => require("./email-send");
const statusPageQuery = (): typeof import("./status-page-query") => require("./status-page-query");
import {
  CLERK_SECRET_KEY_PROD,
  CLERK_SECRET_KEY_DEV,
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
} from "./env";
import {
  STATUS_POLL_RATE_LIMITS,
  STATUS_SELECT_FIELDS,
  STATUS_CACHE_MAX_USERS,
  buildSnapshot,
  mergeDelta,
  restrictSnapshot,
  planRefresh,
  deltaSince,
  ifNoneMatchHits,
  type StatusSnapshot,
  type StatusSourceDoc,
} from "./public-api-status";
import { normalizeFolderParam, folderRange, folderMatches, folderPathError, compareByOrder, pageInMemory } from "./public-api-folder";
import { canAccessCheck, canCreateInFolder, isKeyExpired, readStoredAccess, type KeyAccess } from "./public-api-access";
import { handleGetSlaReport, handleListSlaReports } from "./public-api-sla";
import { parseIncludeParam, UptimeCache, type Window24h } from "./public-api-uptime";
import { measuredUptimeMap } from "./time-weighted-uptime-sql";
import { guardedFetch } from "./guarded-fetch";
import {
  HISTORY_MAX_WINDOW_DAYS,
  HISTORY_SCAN_DAYS_PER_USER_DAILY,
  HISTORY_SEARCH_MAX_LENGTH,
  historyEntryView,
  historyQuotaExceededMessage,
  resolveHistoryWindow,
} from "./public-api-history";
import {
  countChecksForAccount,
  findCheckByMonitoredDomain,
  getCheckById,
  listCheckFieldsForAccount,
  listCheckRowsForAccount,
  listCheckRowsPageForAccount,
  moveCheckUrlHash,
  newCheckRef,
  updateCheckFields,
  type CheckRow,
} from "./checks-repo";
import { addWebhook, countWebhooksForAccount, deleteWebhookDoc, getWebhookById, listWebhooksForAccount } from "./webhooks-repo";
import { getEmailSettings, mergeEmailSettings } from "./email-settings-repo";
import { findApiKeyByHash, updateApiKeyFields } from "./api-keys-repo";
import {
  InvalidParamError,
  parseDateParam,
  validateRequestHeaders,
  validateResponseValidation,
  validateRequestBody,
  validateHttpMethod,
  validateTimezone,
  validateExpectedStatusCodes,
  isValidDocId,
} from "./public-api-validation";
import { getRouteName, getRequiredScope, parseBigQueryTimestamp } from "./public-api-routes";
import { CHECK_STATUS_FILTERS, sanitizeCheck } from "./public-api-check-view";
import { checkIdempotency, hashRequestBody, saveIdempotency } from "./public-api-idempotency";
import { VALID_WEBHOOK_TYPES, inferWebhookType, resolveWebhookTarget } from "./public-api-webhook-policy";
import { emailEventList, emailEventsUpdate, emailScopeNotice, emailScopeView } from "./public-api-email-view";

const firestore = getFirestore();
const API_KEY_USAGE_DEBOUNCE_MS = 10 * 60 * 1000; // 10 minutes
const API_KEY_USAGE_CACHE_MAX = 5000;
const apiKeyUsageCache = new Map<string, { lastWriteAt: number }>();
const CHECKS_TOTAL_CACHE_TTL_MS = 10 * 60 * 1000;
const CHECKS_TOTAL_CACHE_MAX = 5000;
const checksTotalCache = new Map<string, { count: number; expiresAt: number }>();
// Multi-range stats cache - keyed by checkId::free|full::sortedRanges, TTL 1 hour
// Aggregated averages (uptime %, avg response time) shift negligibly over an hour
const STATS_MULTI_CACHE_TTL_MS = 60 * 60 * 1000;
const STATS_MULTI_CACHE_MAX = 2000;
const statsMultiCache = new Map<string, { data: Record<string, CheckStatsResult>; expiresAt: number }>();
const listUptimeCache = new UptimeCache();

/** ?include=uptime: adds uptime24h, uptime30d and avgResponseTime24h to each listed check. */
async function attachUptime(rows: Array<{ id: string; [key: string]: unknown }>, userId: string) {
  if (!rows.length) return rows;
  const [{ getListUptime24h }, { getLast30DaysUptime }] = await Promise.all([
    import('./bigquery.js'),
    import('./time-weighted-uptime.js'),
  ]);
  let fields: Awaited<ReturnType<UptimeCache['lookup']>>;
  try {
    fields = await listUptimeCache.lookup(userId, rows.map(r => r.id), {
      fetch24h: (ids) => getListUptime24h(ids, userId) as Promise<Map<string, Window24h>>,
      fetch30d: async (ids) => {
        const { uptime, incomplete } = await getLast30DaysUptime(ids, userId);
        return { uptime: measuredUptimeMap(uptime.values()), incomplete };
      },
    });
  } catch (err) {
    // The list itself must not fail because stats did; report the figures as unknown.
    logger.warn('include=uptime lookup failed', { userId, error: (err as Error)?.message ?? String(err) });
    return rows.map(r => ({ ...r, uptime24h: null, uptime30d: null, avgResponseTime24h: null }));
  }
  return rows.map(r => ({ ...r, ...fields.get(r.id) }));
}

// API key validation cache - reduces Firestore reads for repeated API calls.
// The TTL is how long a revoked key keeps working for reads on a warm
// instance. Writes never use the cache (see the handler), so a leaked key
// stops changing things the moment it is revoked.
const API_KEY_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const API_KEY_CACHE_MAX = 5000;
// Every key we ever issued has this shape (api-keys.ts). Anything else is
// refused before it costs a Firestore query.
const API_KEY_SHAPE = /^ek_live_[0-9a-f]{64}$/;
// Hashes that matched no key, so a guessing loop costs one query per value
// per minute per instance, not one per request.
const API_KEY_MISS_TTL_MS = 60 * 1000;
const API_KEY_MISS_CACHE_MAX = 20_000;
const apiKeyMissCache = new Map<string, number>();

const isCachedApiKeyMiss = (hash: string, now: number): boolean => {
  const expiresAt = apiKeyMissCache.get(hash);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    apiKeyMissCache.delete(hash);
    return false;
  }
  return true;
};

const cacheApiKeyMiss = (hash: string, now: number): void => {
  if (apiKeyMissCache.size >= API_KEY_MISS_CACHE_MAX) apiKeyMissCache.clear();
  apiKeyMissCache.set(hash, now + API_KEY_MISS_TTL_MS);
};
interface CachedApiKey {
  keyDocId: string;
  userId: string;
  enabled: boolean;
  scopes: string[];
  keyExpiresAt: number | null;
  access: KeyAccess | null;
  /** Team member who minted the key inside the owner's account, if any. */
  createdByUid: string | null;
  /** When this cache entry goes stale. */
  expiresAt: number;
}
const apiKeyValidationCache = new Map<string, CachedApiKey>();

const getCachedApiKey = (hash: string): CachedApiKey | null => {
  const cached = apiKeyValidationCache.get(hash);
  if (!cached) {
    return null;
  }
  if (cached.expiresAt <= Date.now()) {
    apiKeyValidationCache.delete(hash);
    return null;
  }
  return cached;
};

const setCachedApiKey = (
  hash: string,
  key: Omit<CachedApiKey, 'expiresAt'>,
): void => {
  apiKeyValidationCache.set(hash, {
    ...key,
    expiresAt: Date.now() + API_KEY_CACHE_TTL_MS,
  });
  if (apiKeyValidationCache.size > API_KEY_CACHE_MAX) {
    apiKeyValidationCache.clear();
  }
};

const shouldWriteApiKeyUsage = (keyId: string, now: number): boolean => {
  const cached = apiKeyUsageCache.get(keyId);
  if (cached && now - cached.lastWriteAt < API_KEY_USAGE_DEBOUNCE_MS) {
    return false;
  }

  apiKeyUsageCache.set(keyId, { lastWriteAt: now });
  if (apiKeyUsageCache.size > API_KEY_USAGE_CACHE_MAX) {
    apiKeyUsageCache.clear();
  }

  return true;
};

const getCachedChecksTotal = (cacheKey: string): number | null => {
  const cached = checksTotalCache.get(cacheKey);
  if (!cached) {
    return null;
  }
  if (cached.expiresAt <= Date.now()) {
    checksTotalCache.delete(cacheKey);
    return null;
  }
  return cached.count;
};

const setCachedChecksTotal = (cacheKey: string, count: number): void => {
  checksTotalCache.set(cacheKey, { count, expiresAt: Date.now() + CHECKS_TOTAL_CACHE_TTL_MS });
  if (checksTotalCache.size > CHECKS_TOTAL_CACHE_MAX) {
    checksTotalCache.clear();
  }
};

const parseCursor = (cursor: string | undefined): { orderIndex: number; id: string } | null => {
  if (!cursor || typeof cursor !== 'string') {
    return null;
  }
  try {
    const decoded = Buffer.from(cursor, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as { orderIndex?: number; id?: string };
    if (typeof parsed.id !== 'string' || !parsed.id) {
      return null;
    }
    const orderIndex = typeof parsed.orderIndex === 'number' ? parsed.orderIndex : 0;
    return { orderIndex, id: parsed.id };
  } catch {
    return null;
  }
};

const buildCursor = (row: CheckRow): string => {
  const data = row.data as { orderIndex?: number };
  const orderIndex = typeof data.orderIndex === 'number' ? data.orderIndex : 0;
  return Buffer.from(JSON.stringify({ orderIndex, id: row.id }), 'utf8').toString('base64');
};

// --- Status poll snapshots (GET /v1/public/checks/status) ---
// Per-user, per-instance. See public-api-status.ts for the cost model.
const statusSnapshots = new Map<string, StatusSnapshot>();
const statusRefreshes = new Map<string, Promise<StatusSnapshot>>();

const toSourceRows = (rows: CheckRow[]) =>
  rows.map((row) => ({ id: row.id, data: row.data as StatusSourceDoc }));

async function refreshStatusSnapshot(userId: string): Promise<StatusSnapshot> {
  const now = Date.now();
  const prev = statusSnapshots.get(userId);
  const plan = planRefresh(prev, now);
  if (plan === 'cached' && prev) return prev;

  let next: StatusSnapshot | null = null;
  if (plan === 'delta' && prev) {
    const [count, deltaRows] = await Promise.all([
      countChecksForAccount(userId),
      listCheckFieldsForAccount(userId, STATUS_SELECT_FIELDS, { updatedAfter: deltaSince(prev) }),
    ]);
    next = mergeDelta(prev, toSourceRows(deltaRows), count, now);
  }
  if (!next) {
    const fullRows = await listCheckFieldsForAccount(userId, STATUS_SELECT_FIELDS);
    next = buildSnapshot(toSourceRows(fullRows), now);
  }

  statusSnapshots.delete(userId);
  statusSnapshots.set(userId, next);
  if (statusSnapshots.size > STATUS_CACHE_MAX_USERS) {
    // Map keeps insertion order and we re-insert on every refresh, so the first key is the stalest.
    const oldest = statusSnapshots.keys().next().value;
    if (oldest !== undefined) statusSnapshots.delete(oldest);
  }
  return next;
}

/** Coalesces concurrent polls for one user onto a single refresh. */
function getStatusSnapshot(userId: string): Promise<StatusSnapshot> {
  const inflight = statusRefreshes.get(userId);
  if (inflight) return inflight;
  const p = refreshStatusSnapshot(userId).finally(() => statusRefreshes.delete(userId));
  statusRefreshes.set(userId, p);
  return p;
}

// --- Rate limiters ---
// Read limits are per plan (public-api-rate-limits.ts). Picking the profile
// needs the tier; the cache keeps that to one users-doc read per user per
// instance per 15 minutes. A failed lookup is not cached as Free.
// Users whose last tier lookup failed with nothing cached. TierCache answers
// 'free' for those, which is right for rate limits (the tighter profile) but
// wrong for anything that hides data a paid plan is sold: see the history
// route, which skips the retention clamp for them.
const tierLookupFailed = new Set<string>();
const rateLimitTierCache = new TierCache(async (uid) => {
  const { tier, failedOpen } = await getUserTierDetailed(uid);
  if (failedOpen) {
    if (tierLookupFailed.size >= 5000) tierLookupFailed.clear();
    tierLookupFailed.add(uid);
    throw new Error('tier lookup failed');
  }
  tierLookupFailed.delete(uid);
  return tier;
});
const ipGuardLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });
const apiKeyLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 50_000 });
const dailyQuotaLimiter = new FixedWindowRateLimiter({ windowMs: 24 * 60 * 60 * 1000, maxKeys: 50_000 });

// Write-specific limits (layered on top of general limits)
const WRITE_RATE_LIMITS = {
  perKeyWritePerMinute: 2,
  perKeyWriteDaily: 100,
  perUserWriteDaily: 300,
} as const;
const writeRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });
const dailyWriteQuotaLimiter = new FixedWindowRateLimiter({ windowMs: 24 * 60 * 60 * 1000, maxKeys: 20_000 });

// OAuth (agent) sessions get their own write profile. The API-key numbers
// above are tuned for scripted use: an agent creating five checks during
// onboarding would sit through a long cooldown mid-flow. Agent sessions are
// interactive, backed by a consented browser grant, and revocable
// per-connection, so the burst is worth allowing. Tier caps and per-user
// check-creation limits still apply underneath.
const AGENT_WRITE_RATE_LIMITS = {
  perKeyWritePerMinute: 15,
  perKeyWriteDaily: 200,
  perUserWriteDaily: 400,
} as const;

type RateLimitProfile = ReadRateLimits;
type WriteRateLimitProfile = typeof WRITE_RATE_LIMITS | typeof AGENT_WRITE_RATE_LIMITS;

async function hashApiKey(key: string): Promise<string> {
  const { createHash } = await import('crypto');
  const pepper = process.env.API_KEY_PEPPER || '';
  return createHash('sha256').update(pepper + key).digest('hex');
}

// --- Write rate limit helper ---

function enforceWriteRateLimit(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  keyDocId: string,
  userId: string,
  limits: WriteRateLimitProfile
): boolean {
  const perMinute = writeRateLimiter.consume(`write:key:${keyDocId}`, limits.perKeyWritePerMinute);
  if (!perMinute.allowed) {
    applyRateLimitHeaders(res, perMinute);
    res.status(429).json({ error: `Write rate limit exceeded. Maximum ${limits.perKeyWritePerMinute} write operations per minute.`, retryAfter: perMinute.retryAfterSeconds });
    return false;
  }

  const dailyKey = dailyWriteQuotaLimiter.consume(`write:daily:key:${keyDocId}`, limits.perKeyWriteDaily);
  if (!dailyKey.allowed) {
    applyRateLimitHeaders(res, dailyKey);
    res.status(429).json({ error: `Daily write quota exceeded for this credential. Limit: ${limits.perKeyWriteDaily} writes/day.`, retryAfter: dailyKey.retryAfterSeconds });
    return false;
  }

  const dailyUser = dailyWriteQuotaLimiter.consume(`write:daily:user:${userId}`, limits.perUserWriteDaily);
  if (!dailyUser.allowed) {
    applyRateLimitHeaders(res, dailyUser);
    res.status(429).json({ error: `Daily write quota exceeded. Limit: ${limits.perUserWriteDaily} writes/day across all credentials.`, retryAfter: dailyUser.retryAfterSeconds });
    return false;
  }

  return true;
}

// --- Verify check ownership helper ---

async function getOwnedCheck(
  checkId: string,
  userId: string,
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  access: KeyAccess | null = null
): Promise<Website | null> {
  if (!isValidDocId(checkId)) {
    res.status(400).json({ error: 'Invalid check ID format' });
    return null;
  }
  const check = await getCheckById(checkId);
  if (!check) {
    res.status(404).json({ error: 'Check not found' });
    return null;
  }
  if (check.userId !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }
  // A restricted key gets the same answer as for a check that doesn't exist,
  // so it can't probe for check ids outside its grant.
  if (!canAccessCheck(access, check.id, check.folder)) {
    res.status(404).json({ error: 'Check not found' });
    return null;
  }
  return check;
}

// ============================================================
// Write endpoint handlers
// ============================================================

// A shorter interval asked for by an unclaimed account is raised to the floor,
// not refused: an agent mid-onboarding should not lose a round trip to it. The
// response carries the interval actually used.
const UNCLAIMED_INTERVAL_NOTE =
  `Until this account is claimed, checks run at most every ${UNCLAIMED_MIN_INTERVAL_MINUTES} minutes, ` +
  `so checkFrequency was set to ${UNCLAIMED_MIN_INTERVAL_MINUTES}. The owner can lower it after opening the claim link.`;

async function handleCreateCheck(
  req: Parameters<Parameters<typeof onRequest>[0]>[0],
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  keyDocId: string,
  path: string,
  isAgentSession = false,
  access: KeyAccess | null = null,
  accountUnclaimed = false
): Promise<void> {
  // Idempotency key required for POST
  const idempotencyKey = req.header('Idempotency-Key') || '';
  if (!idempotencyKey) {
    res.status(400).json({ error: 'Idempotency-Key header is required for POST requests' });
    return;
  }
  const bodyHash = hashRequestBody(req.body);
  const idempResult = await checkIdempotency(userId, idempotencyKey, 'POST', path, bodyHash);
  if ('error' in idempResult) {
    res.status(422).json({ error: idempResult.error });
    return;
  }
  if (idempResult.hit) {
    res.status(idempResult.statusCode).json(idempResult.body);
    return;
  }

  const body = req.body || {};
  const {
    url, name, checkFrequency, type = 'website',
    httpMethod, expectedStatusCodes,
    requestHeaders = {}, requestBody = '',
    responseValidation = {},
    redirectValidation,
    maxRedirects,
    responseTimeLimit, downConfirmationAttempts,
    cacheControlNoCache, ignoreSslErrors, checkRegionOverride,
    pingPackets, timezone, folder: rawFolder,
  } = body;

  const maxRedirectsRefusal = refuseMaxRedirects(maxRedirects);
  if (maxRedirectsRefusal) {
    res.status(400).json({ error: maxRedirectsRefusal.reason });
    return;
  }

  if (rawFolder !== undefined && rawFolder !== null && typeof rawFolder !== 'string') {
    res.status(400).json({ error: 'folder must be a string like "Clients/Acme"' });
    return;
  }
  const folder = normalizeFolderParam(rawFolder);
  const folderError = folder ? folderPathError(folder) : null;
  if (folderError) {
    res.status(400).json({ error: folderError });
    return;
  }
  if (!canCreateInFolder(access, folder)) {
    res.status(403).json({
      error: access && access.folders.length > 0
        ? `This API key can only create checks in: ${access.folders.join(', ')} (or their subfolders). Pass one as folder.`
        : 'This API key is restricted to specific checks and cannot create new ones.',
    });
    return;
  }

  // Heartbeat checks don't need a user-provided URL
  const resolvedTypeForUrlCheck = normalizeCheckType(type);
  if (resolvedTypeForUrlCheck !== 'heartbeat' && (!url || typeof url !== 'string')) {
    res.status(400).json({ error: 'url is required' });
    return;
  }
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 200)) {
    res.status(400).json({ error: 'name must be a string (max 200 characters)' });
    return;
  }
  if (checkFrequency !== undefined && checkFrequency !== null && (typeof checkFrequency !== 'number' || !Number.isFinite(checkFrequency) || checkFrequency <= 0)) {
    res.status(400).json({ error: 'checkFrequency must be a positive number (minutes)' });
    return;
  }
  if (ignoreSslErrors !== undefined && ignoreSslErrors !== null && typeof ignoreSslErrors !== 'boolean') {
    res.status(400).json({ error: 'ignoreSslErrors must be a boolean' });
    return;
  }
  if (cacheControlNoCache !== undefined && cacheControlNoCache !== null && typeof cacheControlNoCache !== 'boolean') {
    res.status(400).json({ error: 'cacheControlNoCache must be a boolean' });
    return;
  }
  if (type !== undefined && type !== null && typeof type !== 'string') {
    res.status(400).json({ error: 'type must be a string' });
    return;
  }
  const createFieldError = validateHttpMethod(httpMethod ?? undefined) || validateTimezone(timezone);
  if (createFieldError) {
    res.status(400).json({ error: createFieldError });
    return;
  }

  const now = Date.now();
  const { tier: userTier, confirmed: tierConfirmed } = await getUserTierDetailed(userId);
  let stats = await getUserCheckStats(userId);
  if (!stats) {
    stats = await initializeUserCheckStats(userId);
  } else {
    stats = refreshRateLimitWindows(stats, now);
  }

  const resolvedType = normalizeCheckType(type);

  // LLM checks are in admin-only preview and not yet exposed via the public API.
  if (resolvedType === 'llm') {
    res.status(403).json({ error: 'LLM checks are in preview and not available via the public API yet.' });
    return;
  }

  // DNS checks: any paid tier
  if (resolvedType === 'dns') {
    if (userTier === 'free') {
      res.status(403).json({ error: 'DNS monitoring requires a paid plan.' });
      return;
    }
  }

  // Domain-only checks: Nano+ (gated by `domainIntel` tier flag)
  if (resolvedType === 'domain' && !TIER_LIMITS[userTier].domainIntel) {
    res.status(403).json({ error: 'Domain Intelligence requires a Nano or Pro subscription.' });
    return;
  }

  // Tier-based max checks (honours the legacy Free cap)
  const planMaxChecks = await getMaxChecksForUser(userId, userTier);
  const maxChecks = accountMaxChecks(planMaxChecks, accountUnclaimed);
  const maxChecksError = accountUnclaimed
    ? `An unclaimed account can hold ${maxChecks} checks. Have the owner open the claim link to lift this.`
    : `Maximum of ${maxChecks} checks reached for your plan.`;
  if (stats.checkCount >= maxChecks) {
    stats = await initializeUserCheckStats(userId);
    if (stats.checkCount >= maxChecks) {
      res.status(409).json({ error: maxChecksError });
      return;
    }
  }

  // The transaction below decides; this only spares a refused call the work.
  const addLimits = singleAddLimits(maxChecks);
  const sendAddRefusal = (reason: AddRefusal): void => {
    if (reason === 'cap') {
      res.status(409).json({ error: maxChecksError });
      return;
    }
    const max = { minute: addLimits.perMinute, hour: addLimits.perHour, day: addLimits.perDay }[reason];
    res.status(429).json({ error: `Rate limit: max ${max} checks/${reason}.` });
  };
  const earlyRefusal = refuseAdd(stats, 1, addLimits);
  if (earlyRefusal) {
    sendAddRefusal(earlyRefusal);
    return;
  }

  // Heartbeat-specific: generate token and synthetic URL.
  // Domain-only: validate the user's input as a domain and build a synthetic URL.
  let heartbeatToken: string | undefined;
  let domainExpirySeed: DomainExpiry | undefined;
  let effectiveUrl = url || '';
  if (resolvedType === 'heartbeat') {
    const crypto = await import('crypto');
    heartbeatToken = crypto.randomBytes(32).toString('hex');
    effectiveUrl = `heartbeat://${heartbeatToken}`;
  } else if (resolvedType === 'domain') {
    const inputDomain = rdapClient().extractDomain(typeof url === 'string' ? url : '');
    if (!inputDomain) {
      res.status(400).json({ error: 'Could not extract a domain. Send a bare domain like "example.com".' });
      return;
    }
    const validation = rdapClient().validateDomainForRdap(inputDomain);
    if (!validation.valid) {
      res.status(400).json({ error: validation.error || 'Domain not supported' });
      return;
    }
    // Per-user, per-domain DI monitoring uniqueness — see addCheck for rationale.
    const existing = await findCheckByMonitoredDomain(userId, inputDomain);
    if (existing) {
      // A restricted key must not learn the name of a check outside its grant.
      res.status(409).json({
        error: access
          ? `Domain "${inputDomain}" is already monitored on another check`
          : `Domain "${inputDomain}" is already monitored on check "${existing.name}"`,
      });
      return;
    }
    effectiveUrl = `domain://${inputDomain}`;
    domainExpirySeed = {
      enabled: true,
      domain: inputDomain,
      status: 'unknown',
      lastCheckedAt: 0,
      nextCheckAt: now,
      consecutiveErrors: 0,
      alertThresholds: domainIntelligence().DEFAULT_ALERT_THRESHOLDS,
      alertsSent: [],
    };
  }

  // URL validation
  const urlValidation = CONFIG.validateUrl(effectiveUrl, resolvedType);
  if (!urlValidation.valid) {
    res.status(400).json({ error: `URL validation failed: ${urlValidation.reason}` });
    return;
  }

  const websiteType: Website["type"] = resolvedType === "rest_endpoint" ? "rest" : resolvedType;
  const isHttpCheck = resolvedType === "website" || resolvedType === "rest_endpoint" || resolvedType === "redirect";
  const resolvedHttpMethod = isHttpCheck ? (httpMethod || getDefaultHttpMethod()) : undefined;
  const resolvedExpectedStatusCodes =
    isHttpCheck
      ? Array.isArray(expectedStatusCodes) && expectedStatusCodes.length > 0
        ? expectedStatusCodes
        : getDefaultExpectedStatusCodes(websiteType)
      : undefined;

  // Validate redirect validation fields
  let validatedRedirectValidation: { expectedTarget: string; matchMode: 'contains' | 'exact' } | undefined;
  if (resolvedType === 'redirect' && redirectValidation && typeof redirectValidation === 'object') {
    const rv = redirectValidation as Record<string, unknown>;
    if (rv.expectedTarget && typeof rv.expectedTarget === 'string') {
      const matchMode = rv.matchMode === 'exact' ? 'exact' as const : 'contains' as const;
      validatedRedirectValidation = {
        expectedTarget: String(rv.expectedTarget).slice(0, 2000),
        matchMode,
      };
    }
  }

  // DNS-specific fields
  let dnsMonitoring: Record<string, unknown> | undefined;
  if (resolvedType === 'dns') {
    const { recordTypes: dnsRecordTypes = ['A'] } = body;
    const validDnsTypes = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA'];
    const sanitizedTypes = Array.isArray(dnsRecordTypes)
      ? dnsRecordTypes.filter((t: unknown) => typeof t === 'string' && validDnsTypes.includes(t as string))
      : ['A'];
    if (sanitizedTypes.length === 0) {
      res.status(400).json({ error: 'At least one valid DNS record type is required (A, AAAA, CNAME, MX, TXT, NS, SOA)' });
      return;
    }
    if (sanitizedTypes.length > 7) {
      res.status(400).json({ error: 'Maximum 7 DNS record types per check' });
      return;
    }

    const minDnsInterval = CONFIG.getMinDnsCheckIntervalMinutesForTier(userTier);
    const freq = checkFrequency ?? CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
    if (freq < minDnsInterval) {
      res.status(400).json({ error: `DNS check interval too short. Minimum for your plan: ${minDnsInterval} minutes.` });
      return;
    }

    dnsMonitoring = {
      recordTypes: sanitizedTypes,
      baseline: {},
      lastResult: {},
      changes: [],
      autoAccept: false,
      autoAcceptConsecutiveCount: 0,
    };
  }

  // Validate complex fields before any writes
  const headersResult = validateRequestHeaders(requestHeaders);
  if (!headersResult.valid) {
    res.status(400).json({ error: headersResult.error });
    return;
  }
  const validatedHeaders = headersResult.sanitized!;

  const rvResult = validateResponseValidation(responseValidation);
  if (!rvResult.valid) {
    res.status(400).json({ error: rvResult.error });
    return;
  }
  const validatedResponseValidation = rvResult.sanitized!;
  const headRefusal = refuseHeadWithBodyRules({
    type: resolvedType, httpMethod: resolvedHttpMethod, responseValidation: validatedResponseValidation,
  });
  if (headRefusal) {
    res.status(400).json({ error: headRefusal.reason });
    return;
  }

  const bodyResult = validateRequestBody(requestBody);
  if (!bodyResult.valid) {
    res.status(400).json({ error: bodyResult.error });
    return;
  }

  const codesResult = validateExpectedStatusCodes(expectedStatusCodes);
  if (!codesResult.valid) {
    res.status(400).json({ error: codesResult.error });
    return;
  }

  // REST endpoint validation
  if (resolvedType === 'rest_endpoint') {
    if (!resolvedHttpMethod || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(resolvedHttpMethod)) {
      res.status(400).json({ error: 'Invalid HTTP method. Must be one of: GET, POST, PUT, PATCH, DELETE, HEAD' });
      return;
    }
    if (['POST', 'PUT', 'PATCH'].includes(resolvedHttpMethod) && requestBody) {
      try { JSON.parse(requestBody); } catch {
        res.status(400).json({ error: 'Request body must be valid JSON' });
        return;
      }
    }
    if (!Array.isArray(resolvedExpectedStatusCodes) || resolvedExpectedStatusCodes.length === 0) {
      res.status(400).json({ error: 'Expected status codes must be a non-empty array' });
      return;
    }
  }

  // Field validations
  if (responseTimeLimit !== undefined && responseTimeLimit !== null) {
    if (typeof responseTimeLimit !== 'number' || !Number.isFinite(responseTimeLimit) || responseTimeLimit <= 0) {
      res.status(400).json({ error: 'responseTimeLimit must be a positive number in milliseconds' });
      return;
    }
    if (responseTimeLimit > CONFIG.RESPONSE_TIME_LIMIT_MAX_MS) {
      res.status(400).json({ error: `responseTimeLimit cannot exceed ${CONFIG.RESPONSE_TIME_LIMIT_MAX_MS}ms` });
      return;
    }
  }

  if (downConfirmationAttempts !== undefined && downConfirmationAttempts !== null) {
    if (typeof downConfirmationAttempts !== 'number' || !Number.isFinite(downConfirmationAttempts) || downConfirmationAttempts < 1 || downConfirmationAttempts > 99) {
      res.status(400).json({ error: 'downConfirmationAttempts must be a number between 1 and 99' });
      return;
    }
  }

  // Duplicate detection - use safe version to avoid uncaught URL parse errors
  const canonicalUrl = getCanonicalUrlKeySafe(effectiveUrl);
  if (!canonicalUrl) {
    res.status(400).json({ error: 'Invalid URL format' });
    return;
  }
  const urlHash = hashCanonicalUrl(canonicalUrl);
  if (await findDuplicateCheckId(userId, stats, urlHash)) {
    res.status(409).json({ error: 'A check already exists for this URL' });
    return;
  }

  // Check frequency
  const requestedCheckFrequency = checkFrequency || CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
  const frequencyRaised = accountUnclaimed && requestedCheckFrequency < UNCLAIMED_MIN_INTERVAL_MINUTES;
  const finalCheckFrequency = frequencyRaised ? UNCLAIMED_MIN_INTERVAL_MINUTES : requestedCheckFrequency;
  const freqValidation = CONFIG.validateCheckFrequencyForTier(finalCheckFrequency, userTier);
  if (!freqValidation.valid) {
    res.status(400).json({ error: freqValidation.reason || 'Check frequency not allowed for your plan' });
    return;
  }

  // Region choice is gated to tiers with regionChoice = true (Pro/Agency).
  // Free + Nano are locked to vps-eu-1 regardless of what they pass.
  // While we can't be sure of the plan, the check gets the region asked for.
  const effectiveRegionOverride: CheckRegion | undefined | null =
    TIER_LIMITS[userTier].regionChoice || !tierConfirmed ? checkRegionOverride : "vps-eu-1";
  const VALID_REGIONS_ADD: CheckRegion[] = ["vps-eu-1", "vps-us-1"];
  if (effectiveRegionOverride !== undefined && effectiveRegionOverride !== null) {
    if (!VALID_REGIONS_ADD.includes(effectiveRegionOverride)) {
      res.status(400).json({ error: `Invalid region. Must be one of: ${VALID_REGIONS_ADD.join(", ")}` });
      return;
    }
  }
  const checkRegion: CheckRegion = effectiveRegionOverride ?? "vps-eu-1";

  const docRef = newCheckRef();
  const newCheck = {
      url: effectiveUrl,
      // Never default a heartbeat's name to its url: the url is the ping token.
      name: name || (resolvedType === 'heartbeat' ? 'Heartbeat' : effectiveUrl),
      userId,
      userTier,
      checkRegion,
      ...(accountUnclaimed ? { agentUnclaimed: true } : {}),
      ...(effectiveRegionOverride ? { checkRegionOverride: effectiveRegionOverride } : {}),
      checkFrequency: finalCheckFrequency,
      consecutiveFailures: 0,
      lastFailureTime: null,
      disabled: false,
      immediateRecheckEnabled: true,
      createdAt: now,
      updatedAt: now,
      downtimeCount: 0,
      lastDowntime: null,
      status: "unknown",
      lastChecked: 0,
      // Domain-only checks live outside the uptime probe loop — keep
      // `nextCheckAt` null so `paginateDueChecks` skips them.
      nextCheckAt: resolvedType === 'domain' ? null : now,
      type: resolvedType,
      ...(folder ? { folder } : {}),
      // Attribution — lets us compare agent-onboarded accounts against the
      // normal funnel. Checks added in the dashboard carry no value here.
      createdVia: isAgentSession ? 'mcp' : 'api',
      ...(isHttpCheck
        ? {
          httpMethod: resolvedHttpMethod,
          expectedStatusCodes: resolvedExpectedStatusCodes,
          requestHeaders: validatedHeaders,
          requestBody: requestBody || '',
          responseValidation: validatedResponseValidation,
          cacheControlNoCache: cacheControlNoCache === true,
          ignoreSslErrors: ignoreSslErrors === true,
          ...(validatedRedirectValidation ? { redirectValidation: validatedRedirectValidation } : {}),
          ...(typeof maxRedirects === 'number' ? { maxRedirects } : {}),
        }
        : {}),
      ...(dnsMonitoring ? { dnsMonitoring } : {}),
      ...(typeof responseTimeLimit === 'number' ? { responseTimeLimit } : {}),
      ...(typeof downConfirmationAttempts === 'number' ? { downConfirmationAttempts } : {}),
      ...(typeof pingPackets === 'number' && pingPackets >= 1 && pingPackets <= 5 ? { pingPackets } : {}),
      ...(typeof timezone === 'string' && timezone ? { timezone } : {}),
      ...(resolvedType === 'heartbeat' ? {
        heartbeatToken,
        lastPingAt: null,
        lastPingMetadata: null,
      } : {}),
      ...(domainExpirySeed ? { domainExpiry: domainExpirySeed } : {}),
  };

  // The cap, the creation limits and the counter move in one transaction.
  const created = await createChecksWithinLimits(
    userId, [{ ref: docRef, urlHash, data: newCheck }], addLimits, now,
  );
  if (created.status === 'refused') {
    sendAddRefusal(created.reason);
    return;
  }
  if (created.status === 'invalid') {
    res.status(400).json({ error: `The check could not be saved: ${created.error}` });
    return;
  }
  if (created.duplicateIds.has(docRef.id)) {
    res.status(409).json({ error: 'A check already exists for this URL' });
    return;
  }

  await checksModule().notifyCheckEdit(docRef.id, 'added');
  // A heartbeat check is useless without its ping URL, and reading it back
  // needs checks:write (see sanitizeCheck), so hand it over here.
  const responsePayload = {
    data: {
      id: docRef.id,
      // Minutes between checks as stored, which can differ from what was asked.
      checkFrequency: finalCheckFrequency,
      ...(frequencyRaised ? { notice: UNCLAIMED_INTERVAL_NOTE } : {}),
      ...(heartbeatToken ? { heartbeatToken, heartbeatUrl: `https://vps.exit1.dev/heartbeat/${heartbeatToken}` } : {}),
    },
  };
  await saveIdempotency(userId, idempotencyKey, 'POST', path, 201, responsePayload, bodyHash);
  res.status(201).json(responsePayload);
}

async function handleUpdateCheck(
  req: Parameters<Parameters<typeof onRequest>[0]>[0],
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  checkId: string,
  accountUnclaimed = false
): Promise<void> {
  const existing = await getOwnedCheck(checkId, userId, res);
  if (!existing) return;

  const body = req.body || {};
  const {
    url, name, checkFrequency: requestedCheckFrequency, type, httpMethod,
    expectedStatusCodes, requestHeaders, requestBody,
    responseValidation, redirectValidation, maxRedirects,
    immediateRecheckEnabled,
    downConfirmationAttempts, responseTimeLimit,
    cacheControlNoCache, ignoreSslErrors, checkRegionOverride,
    pingPackets, timezone,
  } = body;

  // An unclaimed account's interval is raised to its floor further down.
  let checkFrequency = requestedCheckFrequency;
  let frequencyRaised = false;

  // Type-check primitive fields. null is refused for the fields the runner
  // reads without a guard (a null url used to be stored as is).
  if (url !== undefined && (typeof url !== 'string' || !url.trim())) {
    res.status(400).json({ error: 'url must be a non-empty string' });
    return;
  }
  if (checkFrequency === null) {
    res.status(400).json({ error: 'checkFrequency must be a positive number (minutes)' });
    return;
  }
  const updateFieldError = validateHttpMethod(httpMethod) || validateTimezone(timezone);
  if (updateFieldError) {
    res.status(400).json({ error: updateFieldError });
    return;
  }
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 200)) {
    res.status(400).json({ error: 'name must be a string (max 200 characters)' });
    return;
  }
  if (checkFrequency !== undefined && checkFrequency !== null && (typeof checkFrequency !== 'number' || !Number.isFinite(checkFrequency) || checkFrequency <= 0)) {
    res.status(400).json({ error: 'checkFrequency must be a positive number (minutes)' });
    return;
  }
  if (ignoreSslErrors !== undefined && ignoreSslErrors !== null && typeof ignoreSslErrors !== 'boolean') {
    res.status(400).json({ error: 'ignoreSslErrors must be a boolean' });
    return;
  }
  if (cacheControlNoCache !== undefined && cacheControlNoCache !== null && typeof cacheControlNoCache !== 'boolean') {
    res.status(400).json({ error: 'cacheControlNoCache must be a boolean' });
    return;
  }
  if (immediateRecheckEnabled !== undefined && immediateRecheckEnabled !== null && typeof immediateRecheckEnabled !== 'boolean') {
    res.status(400).json({ error: 'immediateRecheckEnabled must be a boolean' });
    return;
  }
  if (type !== undefined && type !== null && typeof type !== 'string') {
    res.status(400).json({ error: 'type must be a string' });
    return;
  }
  const maxRedirectsRefusal = refuseMaxRedirects(maxRedirects);
  if (maxRedirectsRefusal) {
    res.status(400).json({ error: maxRedirectsRefusal.reason });
    return;
  }

  const { tier: userTier, confirmed: tierConfirmed } = await getUserTierDetailed(userId);

  // Region choice is gated to tiers with regionChoice = true (Pro/Agency).
  // Free + Nano are locked to vps-eu-1 regardless of what they pass.
  // While we can't be sure of the plan, the region stays as it is.
  const effectiveRegionOverride =
    TIER_LIMITS[userTier].regionChoice ? checkRegionOverride : tierConfirmed ? "vps-eu-1" : undefined;
  const VALID_REGIONS: CheckRegion[] = ["vps-eu-1", "vps-us-1"];
  if (effectiveRegionOverride !== undefined && effectiveRegionOverride !== null) {
    if (!VALID_REGIONS.includes(effectiveRegionOverride)) {
      res.status(400).json({ error: `Invalid region. Must be one of: ${VALID_REGIONS.join(", ")}` });
      return;
    }
  }

  // Field validations
  if (responseTimeLimit !== undefined && responseTimeLimit !== null) {
    if (typeof responseTimeLimit !== 'number' || !Number.isFinite(responseTimeLimit) || responseTimeLimit <= 0) {
      res.status(400).json({ error: 'responseTimeLimit must be a positive number in milliseconds' });
      return;
    }
    if (responseTimeLimit > CONFIG.RESPONSE_TIME_LIMIT_MAX_MS) {
      res.status(400).json({ error: `responseTimeLimit cannot exceed ${CONFIG.RESPONSE_TIME_LIMIT_MAX_MS}ms` });
      return;
    }
  }

  if (downConfirmationAttempts !== undefined && downConfirmationAttempts !== null) {
    if (typeof downConfirmationAttempts !== 'number' || !Number.isFinite(downConfirmationAttempts) || downConfirmationAttempts < 1 || downConfirmationAttempts > 99) {
      res.status(400).json({ error: 'downConfirmationAttempts must be between 1 and 99' });
      return;
    }
  }

  const existingType = normalizeCheckType(existing.type);
  const targetType = normalizeCheckType(type ?? existing.type);

  // LLM checks are in admin-only preview and not yet exposed via the public API.
  if (targetType === 'llm') {
    res.status(403).json({ error: 'LLM checks are in preview and not available via the public API yet.' });
    return;
  }

  // Domain-only checks have a synthetic URL and no uptime probe — type changes
  // into or out of `domain` would leave the row in an inconsistent state.
  if (existingType === 'domain' && targetType !== 'domain') {
    res.status(400).json({ error: "Domain-only checks can't be converted to another type. Delete and re-create instead." });
    return;
  }
  if (existingType !== 'domain' && targetType === 'domain') {
    res.status(400).json({ error: "A check can't be converted into a domain-only check. Create a new domain entry instead." });
    return;
  }

  // DNS and heartbeat checks need setup that only create does (the paid-plan
  // gate, the DNS interval floor and record baseline, the heartbeat token), so
  // switching into or out of them via PATCH would skip it.
  for (const special of ['dns', 'heartbeat'] as const) {
    if ((existingType === special) !== (targetType === special)) {
      res.status(400).json({ error: `A check can't be converted to or from the ${special} type. Delete and re-create it instead.` });
      return;
    }
  }

  // Domain-only: force-preserve the existing synthetic URL — the registered
  // domain can't change via update (delete + re-create instead).
  // Heartbeat: the url is the ping token, which only regenerate-token changes.
  const urlIsFixed = existingType === 'domain' || existingType === 'heartbeat';
  const effectiveUrl = existingType === 'heartbeat' ? heartbeatUrlOf(existing) ?? existing.url
    : urlIsFixed ? existing.url : (url ?? existing.url);

  const urlValidation = CONFIG.validateUrl(effectiveUrl, targetType);
  if (!urlValidation.valid) {
    res.status(400).json({ error: `URL validation failed: ${urlValidation.reason}` });
    return;
  }

  // Validate complex fields
  const headersResult = validateRequestHeaders(requestHeaders);
  if (!headersResult.valid) {
    res.status(400).json({ error: headersResult.error });
    return;
  }

  const rvResult = validateResponseValidation(responseValidation);
  if (!rvResult.valid) {
    res.status(400).json({ error: rvResult.error });
    return;
  }

  const headRefusal = refuseHeadWithBodyRules(
    {
      type: targetType,
      httpMethod: httpMethod ?? existing.httpMethod,
      responseValidation: responseValidation === undefined ? existing.responseValidation : rvResult.sanitized,
    },
    { type: existingType, httpMethod: existing.httpMethod, responseValidation: existing.responseValidation },
  );
  if (headRefusal) {
    res.status(400).json({ error: headRefusal.reason });
    return;
  }

  const bodyResult = validateRequestBody(requestBody);
  if (!bodyResult.valid) {
    res.status(400).json({ error: bodyResult.error });
    return;
  }

  const codesResult = validateExpectedStatusCodes(expectedStatusCodes);
  if (!codesResult.valid) {
    res.status(400).json({ error: codesResult.error });
    return;
  }

  if (targetType === 'rest_endpoint') {
    const effectiveMethod = httpMethod ?? existing.httpMethod ?? getDefaultHttpMethod();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(effectiveMethod)) {
      res.status(400).json({ error: 'Invalid HTTP method' });
      return;
    }
    if (requestBody && ['POST', 'PUT', 'PATCH'].includes(effectiveMethod)) {
      try { JSON.parse(requestBody); } catch {
        res.status(400).json({ error: 'Request body must be valid JSON' });
        return;
      }
    }
    if (expectedStatusCodes && (!Array.isArray(expectedStatusCodes) || expectedStatusCodes.length === 0)) {
      res.status(400).json({ error: 'Expected status codes must be a non-empty array' });
      return;
    }
  }

  // Duplicate detection (URL hash) - use safe version to avoid uncaught URL parse errors
  const canonicalUrl = getCanonicalUrlKeySafe(effectiveUrl);
  if (!canonicalUrl) {
    res.status(400).json({ error: 'Invalid URL format' });
    return;
  }
  const newUrlHash = hashCanonicalUrl(canonicalUrl);
  const oldCanonicalUrl = getCanonicalUrlKeySafe(existing.url);
  const oldUrlHash = oldCanonicalUrl ? hashCanonicalUrl(oldCanonicalUrl) : null;
  const urlChanged = oldUrlHash !== newUrlHash;

  let stats = await getUserCheckStats(userId);
  if (!stats) {
    stats = await initializeUserCheckStats(userId);
  }
  const existingCheckId = await findDuplicateCheckId(userId, stats, newUrlHash);
  if (existingCheckId && existingCheckId !== checkId) {
    res.status(409).json({ error: 'A check already exists for this URL' });
    return;
  }

  // Check frequency validation
  if (checkFrequency !== undefined) {
    if (accountUnclaimed && checkFrequency < UNCLAIMED_MIN_INTERVAL_MINUTES) {
      checkFrequency = UNCLAIMED_MIN_INTERVAL_MINUTES;
      frequencyRaised = true;
    }
  }
  // Same rule as the app: only what the call changes is held to the plan.
  const planRefusal = refuseCheckUpdate(
    { type: existingType, checkFrequency: existing.checkFrequency },
    { type: targetType, checkFrequency },
    userTier,
  );
  if (planRefusal) {
    res.status(planRefusal.code === 'permission-denied' ? 403 : 400).json({ error: planRefusal.reason });
    return;
  }

  // Build update payload
  const now = Date.now();
  const updateData: Record<string, unknown> = {
    updatedAt: now,
  };

  // Only reset check schedule when fields that affect check behavior change.
  // Domain-only checks aren't on the uptime schedule — keep `nextCheckAt` null.
  const requiresRecheck = existingType !== 'domain' && (
    url !== undefined || type !== undefined || checkFrequency !== undefined
    || httpMethod !== undefined || expectedStatusCodes !== undefined || requestHeaders !== undefined
    || requestBody !== undefined || responseValidation !== undefined || redirectValidation !== undefined
    || maxRedirects !== undefined || checkRegionOverride !== undefined || cacheControlNoCache !== undefined || ignoreSslErrors !== undefined || pingPackets !== undefined
  );
  if (requiresRecheck) {
    updateData.lastChecked = 0;
    updateData.nextCheckAt = now;
  }

  // Skip url overwrite for domain-only checks (synthetic URL is read-only).
  if (url !== undefined && !urlIsFixed) updateData.url = url;
  // A heartbeat that lost its url gets it back from its token.
  if (existingType === 'heartbeat' && effectiveUrl !== existing.url) updateData.url = effectiveUrl;
  if (name !== undefined) updateData.name = name || (existingType === 'heartbeat' ? 'Heartbeat' : effectiveUrl);
  if (checkFrequency !== undefined) updateData.checkFrequency = checkFrequency;
  if (immediateRecheckEnabled !== undefined) updateData.immediateRecheckEnabled = immediateRecheckEnabled;
  if (downConfirmationAttempts !== undefined) updateData.downConfirmationAttempts = downConfirmationAttempts;
  if (responseTimeLimit !== undefined) updateData.responseTimeLimit = responseTimeLimit;
  if (type !== undefined) updateData.type = targetType;
  if (httpMethod !== undefined) updateData.httpMethod = httpMethod;
  if (expectedStatusCodes !== undefined) updateData.expectedStatusCodes = expectedStatusCodes;
  if (requestHeaders !== undefined) updateData.requestHeaders = headersResult.sanitized!;
  if (requestBody !== undefined) updateData.requestBody = requestBody;
  if (responseValidation !== undefined) updateData.responseValidation = rvResult.sanitized!;
  if (redirectValidation !== undefined) {
    if (redirectValidation && typeof redirectValidation === 'object') {
      const rv = redirectValidation as Record<string, unknown>;
      if (rv.expectedTarget && typeof rv.expectedTarget === 'string') {
        updateData.redirectValidation = {
          expectedTarget: String(rv.expectedTarget).slice(0, 2000),
          matchMode: rv.matchMode === 'exact' ? 'exact' : 'contains',
        };
      } else {
        updateData.redirectValidation = null;
      }
    } else {
      updateData.redirectValidation = null;
    }
  }
  if (maxRedirects !== undefined) updateData.maxRedirects = typeof maxRedirects === 'number' ? maxRedirects : null;
  if (cacheControlNoCache !== undefined) updateData.cacheControlNoCache = cacheControlNoCache === true;
  if (ignoreSslErrors !== undefined) updateData.ignoreSslErrors = ignoreSslErrors === true;
  if (typeof pingPackets === 'number' && pingPackets >= 1 && pingPackets <= 5) updateData.pingPackets = pingPackets;
  if (timezone !== undefined) updateData.timezone = typeof timezone === 'string' && timezone ? timezone : null;

  if (effectiveRegionOverride !== undefined) {
    updateData.checkRegionOverride = effectiveRegionOverride;
    if (effectiveRegionOverride !== null) {
      updateData.checkRegion = effectiveRegionOverride;
    }
  }

  await withFirestoreRetry(() => updateCheckFields(checkId, updateData));
  await checksModule().notifyCheckEdit(checkId, 'modified');

  // Update URL hash index if URL changed
  if (urlChanged) {
    await moveCheckUrlHash(userId, checkId, newUrlHash, oldUrlHash);
  }

  res.json({
    data: {
      success: true,
      ...(frequencyRaised ? { checkFrequency, notice: UNCLAIMED_INTERVAL_NOTE } : {}),
    },
  });
}

async function handleDeleteCheck(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  checkId: string
): Promise<void> {
  const existing = await getOwnedCheck(checkId, userId, res);
  if (!existing) return;

  // Remove from status pages
  const statusPagesSnapshot = await firestore
    .collection("status_pages")
    .where("userId", "==", userId)
    .where("checkIds", "array-contains", checkId)
    .get();

  if (!statusPagesSnapshot.empty) {
    const batch = firestore.batch();
    statusPagesSnapshot.docs.forEach((doc) => {
      batch.update(doc.ref, {
        checkIds: FieldValue.arrayRemove(checkId),
        updatedAt: Date.now(),
      });
    });
    await batch.commit();
  }

  await deleteCheckAndCount(userId, checkId);
  await checksModule().notifyCheckEdit(checkId, 'removed');

  res.json({ data: { success: true } });
}

async function handleToggleCheck(
  req: Parameters<Parameters<typeof onRequest>[0]>[0],
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  checkId: string,
  accountUnclaimed = false
): Promise<void> {
  const existing = await getOwnedCheck(checkId, userId, res);
  if (!existing) return;

  const body = req.body || {};
  const { disabled, reason } = body;

  if (typeof disabled !== 'boolean') {
    res.status(400).json({ error: 'disabled must be a boolean' });
    return;
  }
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > 500)) {
    res.status(400).json({ error: 'reason must be a string (max 500 characters)' });
    return;
  }

  const now = Date.now();
  if (!disabled) {
    const userTier = await getUserTier(userId);
    const maxChecks = accountMaxChecks(await getMaxChecksForUser(userId, userTier), accountUnclaimed);
    const minIntervalMinutes = accountMinIntervalMinutes(
      CONFIG.getMinCheckIntervalMinutesForTier(userTier), accountUnclaimed,
    );
    const result = await enableCheckWithinLimits(userId, checkId, { maxChecks, minIntervalMinutes }, now);
    if (result.status === 'not_found') {
      res.status(404).json({ error: 'Check not found' });
      return;
    }
    if (result.status === 'refused') {
      const proMax = CONFIG.getMaxChecksForTier('pro');
      res.status(409).json({
        error: accountUnclaimed
          ? `An unclaimed account can have ${maxChecks} checks enabled. Have the owner open the claim link to lift this.`
          : `Plan limit reached: ${result.enabledCount} checks are enabled and your plan allows ${maxChecks}. ` +
            'Disable or delete another check first' +
            (maxChecks < proMax ? `, or upgrade for up to ${proMax} checks.` : '.'),
      });
      return;
    }
    const raisedInterval = result.status === 'enabled' ? result.raisedInterval : null;
    // Also when it was enabled already but never probed since: an earlier
    // call's notice may be lost. A check the runner has probed gets none, as a
    // notice makes the runner reload it from a doc that can be an hour behind.
    if (result.status === 'enabled' || result.unprobed) await checksModule().notifyCheckEdit(checkId, 'modified');
    res.json({
      data: {
        success: true,
        disabled,
        message: 'Check enabled',
        ...(raisedInterval !== null
          ? {
            checkFrequency: raisedInterval,
            notice: accountUnclaimed
              ? UNCLAIMED_INTERVAL_NOTE
              : `checkFrequency was raised to ${raisedInterval}, the shortest interval on your plan (in minutes).`,
          }
          : {}),
      },
    });
    return;
  }

  const disabledReason = (typeof reason === 'string' && reason) ? reason : "Disabled via API";
  await withFirestoreRetry(() => updateCheckFields(checkId, {
    disabled,
    updatedAt: now,
    disabledAt: now,
    disabledReason,
  }));
  await checksModule().notifyCheckEdit(checkId, 'modified');

  // Record history + send notification
  try {
    const { handleCheckDisabled } = await import('./check-events.js');
    const { flushBigQueryInserts } = await import('./bigquery.js');
    const website: Website = { ...existing, id: checkId };
    await handleCheckDisabled(website, disabledReason, now);
    await flushBigQueryInserts();
  } catch (e) {
    logger.warn('Failed to handle check disabled side-effects via API', e);
  }

  res.json({ data: { success: true, disabled, message: 'Check disabled' } });
}

async function handleRegenerateHeartbeatToken(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  checkId: string,
): Promise<void> {
  const check = await getCheckById(checkId);
  if (!check) {
    res.status(404).json({ error: 'Check not found' });
    return;
  }

  if (check.userId !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  if (check.type !== 'heartbeat') {
    res.status(400).json({ error: 'Only heartbeat checks have tokens' });
    return;
  }

  const crypto = await import('crypto');
  const newToken = crypto.randomBytes(32).toString('hex');
  const newUrl = `heartbeat://${newToken}`;

  await updateCheckFields(checkId, {
    heartbeatToken: newToken,
    url: newUrl,
    updatedAt: Date.now(),
  });

  await checksModule().notifyCheckEdit(checkId, 'modified');

  res.status(200).json({
    heartbeatToken: newToken,
  });
}

async function handleAcceptBaseline(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  checkId: string,
): Promise<void> {
  const data = await getCheckById(checkId);
  if (!data) {
    res.status(404).json({ error: 'Check not found' });
    return;
  }
  if (data.userId !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  if (data.type !== 'dns' || !data.dnsMonitoring) {
    res.status(400).json({ error: 'This endpoint is only for DNS checks' });
    return;
  }

  const lastResult = data.dnsMonitoring.lastResult;
  if (!lastResult || Object.keys(lastResult).length === 0) {
    res.status(400).json({ error: 'No DNS results to accept — wait for the first check to run' });
    return;
  }

  const now = Date.now();
  const newBaseline: Record<string, { values: string[]; capturedAt: number }> = {};
  for (const [rt, result] of Object.entries(lastResult)) {
    newBaseline[rt] = { values: result.values, capturedAt: now };
  }

  await updateCheckFields(checkId, {
    'dnsMonitoring.baseline': newBaseline,
    'dnsMonitoring.changes': [],
    'dnsMonitoring.autoAcceptConsecutiveCount': 0,
    status: 'online',
    detailedStatus: 'UP',
    consecutiveFailures: 0,
  });

  // The runner holds its own copy of the check. Without this it keeps the old
  // baseline and status until its next full reload.
  await checksModule().notifyCheckEdit(checkId, 'modified');

  res.status(200).json({ message: 'Baseline accepted', baseline: newBaseline });
}

// ============================================================
// Alert channel handlers
//
// These exist so an agent can finish onboarding without the dashboard: configure
// where alerts go, then fire a real test so the user sees the thing work. They
// deliberately mirror the callable equivalents in email.ts / webhooks.ts —
// same tier limits, same duplicate rejection, same notifySettingsEdit fan-out —
// rather than reimplementing the rules.
// ============================================================

async function handleGetEmailAlerts(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string
): Promise<void> {
  const data = await getEmailSettings(userId);
  if (!data) {
    res.json({ data: null });
    return;
  }
  res.json({
    data: {
      enabled: !!data.enabled,
      recipients: getConfiguredEmailRecipients(data),
      ...emailScopeView(data),
      emailFormat: data.emailFormat || 'html',
      updatedAt: data.updatedAt ?? null,
    },
  });
}

function getConfiguredEmailRecipients(settings: EmailSettings): string[] {
  if (Array.isArray(settings.recipients) && settings.recipients.length > 0) {
    return settings.recipients.filter((r) => typeof r === 'string' && r.trim().length > 0);
  }
  if (typeof settings.recipient === 'string' && settings.recipient.trim()) {
    return [settings.recipient.trim()];
  }
  return [];
}

// Test alerts go to addresses nobody has confirmed, so they get a small budget
// of their own. In memory, per instance (at most 5 instances).
const TEST_EMAIL_PER_USER_HOURLY = 3;
const TEST_EMAIL_PER_USER_DAILY = 6;
const testEmailHourlyLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60 * 1000, maxKeys: 20_000 });
const testEmailDailyLimiter = new FixedWindowRateLimiter({ windowMs: 24 * 60 * 60 * 1000, maxKeys: 20_000 });

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_RECIPIENTS = 10;

async function handleUpdateEmailAlerts(
  req: Parameters<Parameters<typeof onRequest>[0]>[0],
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string
): Promise<void> {
  const body = req.body || {};
  const { recipients, enabled, events, emailFormat } = body;

  const update: Record<string, unknown> = { userId, updatedAt: Date.now() };
  let normalizedEvents: ReturnType<typeof emailEventList> | null = null;

  if (recipients !== undefined) {
    if (!Array.isArray(recipients)) {
      res.status(400).json({ error: 'recipients must be an array of email addresses' });
      return;
    }
    if (recipients.length > MAX_EMAIL_RECIPIENTS) {
      res.status(400).json({ error: `At most ${MAX_EMAIL_RECIPIENTS} recipients are allowed` });
      return;
    }
    const cleaned = recipients
      .filter((r: unknown): r is string => typeof r === 'string')
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    const invalid = cleaned.find((r) => !EMAIL_PATTERN.test(r));
    if (invalid) {
      res.status(400).json({ error: `"${invalid}" is not a valid email address` });
      return;
    }
    if (cleaned.length === 0) {
      res.status(400).json({ error: 'At least one recipient email is required' });
      return;
    }
    update.recipients = Array.from(new Set(cleaned));
  }

  if (events !== undefined) {
    if (!Array.isArray(events)) {
      res.status(400).json({ error: 'events must be an array' });
      return;
    }
    const normalized = emailEventList(events);
    if (normalized.length === 0) {
      res.status(400).json({ error: 'At least one valid event is required. Known events: website_down, website_up, website_error, ssl_error, ssl_warning, domain_expiring, domain_expired, domain_renewed. DNS record changes are mailed with website_down.' });
      return;
    }
    normalizedEvents = normalized;
  }

  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean' });
      return;
    }
    update.enabled = enabled;
  }

  if (emailFormat !== undefined) {
    if (emailFormat !== 'html' && emailFormat !== 'text') {
      res.status(400).json({ error: "emailFormat must be 'html' or 'text'" });
      return;
    }
    update.emailFormat = emailFormat;
  }

  const existingData = await getEmailSettings(userId);
  if (normalizedEvents) Object.assign(update, emailEventsUpdate(normalizedEvents, existingData));

  // Creating settings from scratch needs both halves — enabling alerts with no
  // recipients, or recipients with no events, silently delivers nothing.
  if (!existingData) {
    if (!update.recipients) {
      res.status(400).json({ error: 'recipients is required when creating email alert settings' });
      return;
    }
    if (!update.events) {
      update.events = ['website_down', 'website_up'];
    }
    if (update.enabled === undefined) {
      update.enabled = true;
    }
    update.createdAt = Date.now();
  }

  // Without a checkFilter the delivery gate (email-gate.ts, rule 5) sends
  // nothing, so settings made here looked configured and never alerted. Cover
  // every check, as the app's own "enable for all checks" does, unless the
  // user has already scoped alerts to particular checks or folders. Only when
  // the request is about who gets alerts or whether they're on: a format
  // change must not quietly start mail the user never asked for.
  const hasScoping =
    !!existingData?.checkFilter ||
    Object.keys(existingData?.perCheck ?? {}).length > 0 ||
    Object.keys(existingData?.perFolder ?? {}).length > 0;
  const asksForDelivery = !existingData || recipients !== undefined || enabled === true;
  if (!hasScoping && asksForDelivery) {
    update.checkFilter = { mode: 'all' };
  }

  await mergeEmailSettings(userId, update);
  await notifySettingsEdit(userId);

  // Just written, so it is there.
  const data = (await getEmailSettings(userId))!;
  const scopeNotice = emailScopeNotice(data);
  res.json({
    data: {
      enabled: !!data.enabled,
      recipients: getConfiguredEmailRecipients(data),
      ...emailScopeView(data),
      emailFormat: data.emailFormat || 'html',
      ...(scopeNotice ? { notice: scopeNotice } : {}),
    },
  });
}

async function handleTestEmailAlert(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string
): Promise<void> {
  const settings = await getEmailSettings(userId);
  if (!settings) {
    res.status(412).json({ error: 'No email alert settings configured. PATCH /v1/public/alerts/email first.' });
    return;
  }
  const recipients = getConfiguredEmailRecipients(settings);
  if (recipients.length === 0) {
    res.status(412).json({ error: 'No recipient emails configured' });
    return;
  }

  if (!emailSend().isTransactionalEmailConfigured()) {
    res.status(503).json({ error: 'Email delivery is not configured' });
    return;
  }

  for (const decision of [
    testEmailHourlyLimiter.consume(`test-email:${userId}`, TEST_EMAIL_PER_USER_HOURLY),
    testEmailDailyLimiter.consume(`test-email:${userId}`, TEST_EMAIL_PER_USER_DAILY),
  ]) {
    if (!decision.allowed) {
      applyRateLimitHeaders(res, decision);
      res.status(429).json({
        error: `Test alerts are limited to ${TEST_EMAIL_PER_USER_HOURLY} an hour and ${TEST_EMAIL_PER_USER_DAILY} a day.`,
        retryAfter: decision.retryAfterSeconds,
      });
      return;
    }
  }

  const format = settings.emailFormat || 'html';
  const subject = 'Test: Exit1 email alerts';
  const html = format === 'text' ? undefined : `
    <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
      <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
        <h2 style="margin:0 0 8px 0">Your Exit1 alerts are live</h2>
        <p style="margin:0 0 12px 0;color:#94a3b8">This is the test alert your AI assistant asked us to send. Real alerts will look like this and arrive the moment something goes down.</p>
        <a href="https://app.exit1.dev/checks" style="color:#38bdf8">Open your dashboard</a>
      </div>
    </div>`;
  const text = format === 'text'
    ? 'Your Exit1 alerts are live\n==========================\n\nThis is the test alert your AI assistant asked us to send. Real alerts will arrive the moment something goes down.\n\nDashboard: https://app.exit1.dev/checks'
    : undefined;

  const delivered: string[] = [];
  try {
    for (let i = 0; i < recipients.length; i++) {
      // Resend allows 2 req/sec — space the sends out. Kept regardless of the
      // active provider, since any message can fall back onto Resend.
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 600));
      await emailSend().sendTransactionalEmail({
        to: recipients[i],
        subject,
        ...(format === 'text' ? { text: text! } : { html: html! }),
        category: 'test',
        meta: { userId },
      });
      delivered.push(recipients[i]);
    }
  } catch (error) {
    // The provider's own message stays in the log; callers get a fixed one.
    logger.error('Public API test email threw', { userId, error });
    res.status(502).json({ error: 'The email provider did not accept the test alert. Try again later.', delivered });
    return;
  }

  res.json({ data: { delivered, message: `Test alert sent to ${delivered.join(', ')}` } });
}

async function handleListWebhookAlerts(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string
): Promise<void> {
  const rows = await listWebhooksForAccount(userId);
  const data = rows.map((row) => {
    const w = row.data;
    return {
      id: row.id,
      name: w.name,
      url: redactWebhookUrl(w.url),
      webhookType: w.webhookType || 'generic',
      events: w.events || [],
      enabled: !!w.enabled,
      createdAt: (w as unknown as { createdAt?: number }).createdAt ?? null,
    };
  });
  res.json({ data });
}

/**
 * Never echo a full webhook URL back over the API — Slack/Discord URLs are
 * bearer credentials, and a checks:read-level leak shouldn't hand them out.
 */
function redactWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/…`;
  } catch {
    return '…';
  }
}

async function handleCreateWebhookAlert(
  req: Parameters<Parameters<typeof onRequest>[0]>[0],
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string
): Promise<void> {
  const body = req.body || {};
  const { url, name, events, webhookType, secret, apiKey } = body;

  if (typeof url !== 'string' || !url.trim()) {
    res.status(400).json({ error: 'url is required' });
    return;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    res.status(400).json({ error: 'Invalid webhook URL' });
    return;
  }
  if (parsedUrl.protocol !== 'https:') {
    res.status(400).json({ error: 'Webhook URL must use https' });
    return;
  }
  if (typeof name !== 'string' || !name.trim() || name.length > 100) {
    res.status(400).json({ error: 'name is required (max 100 characters)' });
    return;
  }
  if (webhookType !== undefined && (typeof webhookType !== 'string' || !VALID_WEBHOOK_TYPES.includes(webhookType))) {
    res.status(400).json({ error: `webhookType must be one of: ${VALID_WEBHOOK_TYPES.join(', ')}` });
    return;
  }

  const target = resolveWebhookTarget({ url, webhookType, apiKey });
  if ('error' in target) {
    res.status(400).json({ error: target.error });
    return;
  }

  const normalizedEvents = normalizeEventList(Array.isArray(events) && events.length > 0 ? events : ['website_down', 'website_up']);
  if (normalizedEvents.length === 0) {
    res.status(400).json({ error: 'At least one valid event is required' });
    return;
  }

  const userTier = await getUserTier(userId);
  const maxWebhooks = CONFIG.getMaxWebhooksForTier(userTier);
  if (userTier === 'free' && addsDnsEvents(normalizedEvents)) {
    res.status(403).json({ error: DNS_EVENTS_NEED_PAID_PLAN });
    return;
  }

  const existing = await listWebhooksForAccount(userId);
  if (existing.length >= maxWebhooks) {
    res.status(409).json({ error: `You have reached the maximum of ${maxWebhooks} webhook${maxWebhooks === 1 ? '' : 's'} for your plan.` });
    return;
  }
  if (existing.some((row) => row.data.url === url)) {
    res.status(409).json({ error: 'A webhook already exists for this URL' });
    return;
  }

  const now = Date.now();
  const newWebhookId = await addWebhook({
    url,
    name: name.trim(),
    userId,
    enabled: true,
    events: normalizedEvents,
    checkFilter: { mode: 'all' },
    secret: typeof secret === 'string' && secret ? secret : null,
    headers: target.headers,
    webhookType: target.webhookType,
    createdAt: now,
    updatedAt: now,
  });

  await notifySettingsEdit(userId);

  res.status(201).json({
    data: {
      id: newWebhookId,
      name: name.trim(),
      url: redactWebhookUrl(url),
      webhookType: target.webhookType,
      events: normalizedEvents,
      enabled: true,
    },
  });
}

async function handleDeleteWebhookAlert(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  webhookId: string
): Promise<void> {
  if (!isValidDocId(webhookId)) {
    res.status(400).json({ error: 'Invalid webhook ID format' });
    return;
  }
  const row = await getWebhookById(webhookId);
  if (!row) {
    res.status(404).json({ error: 'Webhook not found' });
    return;
  }
  if (row.data.userId !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  await deleteWebhookDoc(webhookId);
  await notifySettingsEdit(userId);
  res.json({ data: { id: webhookId, deleted: true } });
}

async function handleTestWebhookAlert(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  webhookId: string
): Promise<void> {
  if (!isValidDocId(webhookId)) {
    res.status(400).json({ error: 'Invalid webhook ID format' });
    return;
  }
  const row = await getWebhookById(webhookId);
  if (!row) {
    res.status(404).json({ error: 'Webhook not found' });
    return;
  }
  const webhook = row.data;
  if (webhook.userId !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const result = await deliverWebhookTest(webhook, webhookId, userId);
  if (!result.success) {
    res.status(502).json({ error: result.message });
    return;
  }
  res.json({ data: { message: result.message, status: result.status ?? null } });
}

async function deliverWebhookTest(
  webhook: WebhookSettings,
  webhookId: string,
  userId: string
): Promise<{ success: boolean; message: string; status?: number }> {
  const type = webhook.webhookType || inferWebhookType(webhook.url);

  // Pushover, PagerDuty and Opsgenie need bespoke envelopes; the public API keeps
  // to the formats it can build without the incident-specific helpers, and tells
  // the caller to use the dashboard for the rest.
  if (type === 'pushover' || type === 'pagerduty' || type === 'opsgenie' || type === 'telegram') {
    return {
      success: false,
      message: `Test delivery for ${type} integrations is only available from the dashboard (https://app.exit1.dev/integrations).`,
    };
  }

  let payload: object;
  if (type === 'slack' || type === 'pumble') {
    payload = { text: '🔔 Exit1 test alert — your integration is working. Real alerts will arrive here.' };
  } else if (type === 'discord') {
    payload = { content: '🔔 **Exit1 test alert** — your integration is working. Real alerts will arrive here.' };
  } else if (type === 'teams') {
    payload = {
      type: 'message',
      summary: 'Exit1 test alert',
      attachments: [{
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body: [
            { type: 'TextBlock', text: '✅ Exit1 test alert', weight: 'Bolder', size: 'Medium', wrap: true },
            { type: 'TextBlock', text: 'Your integration is working. Real alerts will arrive here.', wrap: true },
          ],
        },
      }],
    };
  } else {
    // Keep in lockstep with the real uptime payload in alert-webhook.ts and with
    // the testWebhook callable in webhooks.ts. The error field is `error`, NOT
    // `lastError` — integrators code against whatever the test sends.
    payload = {
      event: 'website_down',
      summary: '🚨 Test Website is DOWN',
      timestamp: Date.now(),
      website: {
        id: 'test-website-id',
        name: 'Test Website',
        url: 'https://example.com',
        type: 'website',
        status: 'offline',
        responseTime: 1500,
        responseTimeLimit: 5000,
        responseTimeExceeded: false,
        lastStatusCode: 503,
        statusCodeInfo: 'HTTP 503',
        error: 'Connection timeout',
        targetIp: '93.184.216.34',
      },
      previousStatus: 'online',
      userId,
      test: true,
    };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Exit1-Website-Monitor/1.0 (Test)',
    ...(webhook.headers || {}),
  };

  if (webhook.secret) {
    const { createHmac } = await import('crypto');
    headers['X-Exit1-Signature'] = `sha256=${createHmac('sha256', webhook.secret).update(JSON.stringify(payload)).digest('hex')}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await guardedFetch(webhook.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return {
      success: response.ok,
      status: response.status,
      message: response.ok
        ? 'Test alert delivered'
        : `Webhook responded HTTP ${response.status}: ${response.statusText}`,
    };
  } catch (error) {
    clearTimeout(timeoutId);
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.warn('Public API webhook test failed', { userId, webhookId, error: message });
    return { success: false, message: `Failed to reach the webhook: ${message}` };
  }
}

/**
 * Account snapshot. Exists so an agent can plan inside the user's plan instead of
 * discovering limits by hitting 409s halfway through onboarding.
 */
async function handleGetAccount(
  res: Parameters<Parameters<typeof onRequest>[0]>[1],
  userId: string,
  scopes: string[],
  key: { expiresAt: number | null; access: KeyAccess | null } | null,
  accountUnclaimed = false
): Promise<void> {
  const [tier, stats, webhookCount, emailSettings] = await Promise.all([
    getUserTier(userId),
    getUserCheckStats(userId),
    countWebhooksForAccount(userId),
    getEmailSettings(userId),
  ]);

  const tierLimits = TIER_LIMITS[tier];
  // Report the effective cap for THIS user, not a hardcoded tier number — this
  // endpoint is what the MCP server and agents plan against, so an inaccurate
  // figure makes them either stop short or plan past a limit they'll hit.
  // An unclaimed account is held to less than its plan, as in handleCreateCheck.
  const maxChecks = accountMaxChecks(await getMaxChecksForUser(userId, tier), accountUnclaimed);

  res.json({
    data: {
      tier,
      scopes,
      // The calling API key's own limits. null for OAuth (MCP) sessions.
      key,
      limits: {
        maxChecks,
        minCheckIntervalMinutes: accountMinIntervalMinutes(tierLimits.minCheckIntervalMinutes, accountUnclaimed),
        maxWebhooks: CONFIG.getMaxWebhooksForTier(tier),
        maxApiKeys: CONFIG.getMaxApiKeysForTier(tier),
        regionChoice: !!tierLimits.regionChoice,
        domainIntel: !!tierLimits.domainIntel,
      },
      usage: {
        checks: stats?.checkCount ?? 0,
        webhooks: webhookCount,
      },
      alerts: {
        emailConfigured: !!emailSettings && getConfiguredEmailRecipients(emailSettings).length > 0,
        emailEnabled: !!emailSettings?.enabled,
        webhookCount: webhookCount,
      },
      dashboardUrl: 'https://app.exit1.dev/checks',
      // Agent-signup accounts: alerts are held until the owner claims it.
      claimed: !accountUnclaimed,
      ...(accountUnclaimed
        ? { claimHint: 'Alerts are held until the user opens the claim email from exit1 and claims the account. Claiming also lifts the check limit and the interval floor shown under limits.' }
        : {}),
      // Agent-onboarded users never see the pricing page, so a free account
      // hits its cap and 5-minute interval floor with no signal that a faster
      // plan exists. Give the agent something concrete to hand off with.
      // Not before the claim: an upgrade is not what lifts those limits.
      upgradeUrl: tier === 'free' && !accountUnclaimed ? 'https://app.exit1.dev/billing' : null,
    },
  });
}

// ============================================================
// Main request handler
// ============================================================

export const publicApi = onRequest({
  // The per-key, per-user and per-IP limits live in each instance's memory, so
  // every extra instance multiplies them. Five instances at the default
  // concurrency of 80 is far more than this API serves, and it bounds what a
  // flood of bad credentials can cost.
  maxInstances: 5,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM],
}, async (req, res) => {
  // CORS
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key, Authorization, Idempotency-Key, If-None-Match');
  res.set('Access-Control-Expose-Headers', 'RateLimit, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, WWW-Authenticate, ETag');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return;
  }

  try {
    // Pre-auth IP guard
    const clientIp = getClientIp(req);
    const ipDecision = ipGuardLimiter.consume(`ip:${clientIp}`, IP_GUARD_PER_MINUTE);
    applyRateLimitHeaders(res, ipDecision);
    if (!ipDecision.allowed) {
      res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', retryAfter: ipDecision.retryAfterSeconds });
      return;
    }

    // Two credential types resolve to the same principal shape: long-lived API
    // keys (X-Api-Key) and OAuth access tokens minted for MCP clients (Bearer).
    // Everything downstream sees only { userId, scopes, principalId }.
    const apiKey = (req.header('x-api-key') || req.header('X-Api-Key') || '').trim();
    const authHeader = (req.header('authorization') || req.header('Authorization') || '').trim();
    const bearerToken = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

    if (!apiKey && !bearerToken) {
      res.set('WWW-Authenticate', buildWwwAuthenticate());
      res.status(401).json({
        error: 'Missing credentials. Send X-Api-Key or an OAuth Bearer token.',
        no_account: AGENT_SIGNUP_HINT,
      });
      return;
    }

    let principalId: string;
    let userId: string;
    let keyScopes: string[];
    let isAgentSession = false;
    // An agent-signup account nobody has claimed: checks are created with
    // alerts held and test alerts are refused (agent-signup.ts).
    let accountUnclaimed = false;
    // Checks/folders an API key is restricted to. null = every check (and always for OAuth).
    let access: KeyAccess | null = null;
    let keyExpiresAt: number | null = null;
    // Team member who minted this key or token inside the owner's account.
    let memberUid: string | null = null;

    if (bearerToken) {
      const resolved = await resolveBearerToken(bearerToken);
      if (!resolved) {
        res.set('WWW-Authenticate', buildWwwAuthenticate('The access token is invalid or expired'));
        res.status(401).json({ error: 'Invalid or expired access token' });
        return;
      }
      principalId = resolved.tokenDocId;
      userId = resolved.userId;
      keyScopes = resolved.scopes;
      memberUid = resolved.memberUid;
      isAgentSession = true;
      accountUnclaimed = resolved.accountUnclaimed;
    } else {
      if (!API_KEY_SHAPE.test(apiKey)) {
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }
      const hash = await hashApiKey(apiKey);
      if (isCachedApiKeyMiss(hash, Date.now())) {
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }
      let keyEnabled: boolean;

      // A write always re-reads the key, so revoking or deleting one takes
      // effect at once for anything that changes data. Reads may be served
      // from the cache for up to API_KEY_CACHE_TTL_MS.
      const isWriteRequest = req.method !== 'GET' && req.method !== 'HEAD';
      const cachedKey = isWriteRequest ? null : getCachedApiKey(hash);
      if (cachedKey) {
        principalId = cachedKey.keyDocId;
        userId = cachedKey.userId;
        keyEnabled = cachedKey.enabled;
        keyScopes = cachedKey.scopes;
        keyExpiresAt = cachedKey.keyExpiresAt;
        access = cachedKey.access;
        memberUid = cachedKey.createdByUid;
      } else {
        const keyRow = await findApiKeyByHash(hash);

        if (!keyRow) {
          apiKeyValidationCache.delete(hash);
          cacheApiKeyMiss(hash, Date.now());
          res.status(401).json({ error: 'Invalid API key' });
          return;
        }

        const key: ApiKeyDoc = keyRow.data;
        principalId = keyRow.id;
        userId = key.userId;
        keyEnabled = key.enabled;
        keyScopes = key.scopes || [];
        keyExpiresAt = typeof key.expiresAt === 'number' ? key.expiresAt : null;
        access = key.access ? readStoredAccess(key.access) : null;
        memberUid = key.createdByUid || null;

        setCachedApiKey(hash, { keyDocId: principalId, userId, enabled: keyEnabled, scopes: keyScopes, keyExpiresAt, access, createdByUid: memberUid });
      }

      if (!keyEnabled) {
        res.status(401).json({ error: 'API key disabled' });
        return;
      }
      // Checked against the clock on every request, cached or not.
      if (isKeyExpired(keyExpiresAt, Date.now())) {
        res.status(401).json({ error: 'API key expired' });
        return;
      }
    }

    // A key or token a teammate minted inside someone's account is only as good
    // as their membership: removed, or the owner left Pro, and it stops. Keys
    // outlive any session, so this runs on every request (cached a minute).
    // Viewers keep read access only, whatever scopes the key was minted with.
    if (memberUid && memberUid !== userId) {
      const member = await getMemberAccess(userId, memberUid);
      if (!member.active) {
        res.status(401).json({ error: 'This credential belonged to a team member who no longer has access to the account' });
        return;
      }
      if (member.role === 'viewer') {
        keyScopes = keyScopes.filter((scope) => scope.endsWith(':read'));
      }
    }

    const keyDocId = principalId;
    const limits: RateLimitProfile = resolveReadRateLimits(await rateLimitTierCache.get(userId), isAgentSession);
    const writeLimits: WriteRateLimitProfile = isAgentSession ? AGENT_WRITE_RATE_LIMITS : WRITE_RATE_LIMITS;

    const reqPath = (req.path || req.url || '').replace(/\/+$/, '');
    const segments = reqPath.split('?')[0].split('/').filter(Boolean);
    const routeName = getRouteName(segments, req.method);

    if (routeName === 'checks_status') {
      // The status route is built for 10 to 30 second polling. It has its own
      // per-minute caps and stays out of the daily quotas and the per-key
      // total, so a poller can't starve the key's other calls (or itself).
      const userPollDecision = apiKeyLimiter.consume(`user:${userId}:route:checks_status`, STATUS_POLL_RATE_LIMITS.perUserPerMinute);
      if (!userPollDecision.allowed) {
        applyRateLimitHeaders(res, userPollDecision);
        res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', retryAfter: userPollDecision.retryAfterSeconds });
        return;
      }
      const keyPollDecision = apiKeyLimiter.consume(`key:${keyDocId}:route:checks_status`, STATUS_POLL_RATE_LIMITS.perKeyPerMinute);
      applyRateLimitHeaders(res, keyPollDecision);
      if (!keyPollDecision.allowed) {
        res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', retryAfter: keyPollDecision.retryAfterSeconds });
        return;
      }
    } else {
      // Daily quota checks
      const dailyKeyQuota = dailyQuotaLimiter.consume(`daily:key:${keyDocId}`, limits.perKeyDaily);
      if (!dailyKeyQuota.allowed) {
        applyRateLimitHeaders(res, dailyKeyQuota);
        res.status(429).json({
          error: `Daily quota exceeded for this credential. Limit: ${limits.perKeyDaily} requests/day. The window resets 24 hours after it started (see quotaReset).`,
          quotaLimit: limits.perKeyDaily,
          quotaReset: dailyKeyQuota.resetAtMs,
          retryAfter: dailyKeyQuota.retryAfterSeconds
        });
        logger.warn(`Credential ${keyDocId} exceeded daily quota (${limits.perKeyDaily} req/day)`);
        return;
      }

      const dailyUserQuota = dailyQuotaLimiter.consume(`daily:user:${userId}`, limits.perUserDaily);
      if (!dailyUserQuota.allowed) {
        applyRateLimitHeaders(res, dailyUserQuota);
        res.status(429).json({
          error: `Daily user quota exceeded. Limit: ${limits.perUserDaily} requests/day across all credentials. The window resets 24 hours after it started (see quotaReset).`,
          quotaLimit: limits.perUserDaily,
          quotaReset: dailyUserQuota.resetAtMs,
          retryAfter: dailyUserQuota.retryAfterSeconds
        });
        logger.warn(`User ${userId} exceeded daily quota (${limits.perUserDaily} req/day)`);
        return;
      }


      // Post-auth rate limits
      const globalKeyDecision = apiKeyLimiter.consume(`key:${keyDocId}:total`, limits.perKeyTotalPerMinute);
      if (!globalKeyDecision.allowed) {
        applyRateLimitHeaders(res, globalKeyDecision);
        res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', retryAfter: globalKeyDecision.retryAfterSeconds });
        return;
      }

      const endpointDecision = apiKeyLimiter.consume(`key:${keyDocId}:route:${routeName}`, limits.perEndpointPerMinute);
      applyRateLimitHeaders(res, endpointDecision);
      if (!endpointDecision.allowed) {
        res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', retryAfter: endpointDecision.retryAfterSeconds });
        return;
      }
    }

    // Track usage (best-effort). Only API keys live in the apiKeys collection —
    // an OAuth principal id is a token doc, so writing there would 404-loop.
    const usageNow = Date.now();
    if (shouldWriteApiKeyUsage(keyDocId, usageNow)) {
      if (isAgentSession) {
        firestore.collection(MCP_TOKENS_COLLECTION).doc(keyDocId).update({ lastUsedAt: usageNow }).catch(() => {});
      } else {
        updateApiKeyFields(keyDocId, { lastUsedAt: usageNow, lastUsedPath: reqPath }).catch(() => {});
      }
    }

    // --- Scope enforcement ---
    const requiredScope = getRequiredScope(req.method, routeName);
    if (!hasScope(keyScopes, requiredScope)) {
      if (isAgentSession) {
        res.set('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${requiredScope}"`);
      }
      res.status(403).json({ error: `Credential does not have the required scope: ${requiredScope}` });
      return;
    }

    // --- Method validation ---
    const isWrite = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE';
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    // Write rate limits (layered on top of general limits)
    if (isWrite && !enforceWriteRateLimit(res, keyDocId, userId, writeLimits)) {
      return;
    }

    // ============== ALERT CHANNEL ROUTES ==============

    const isAlertRoute = segments.length >= 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'alerts';
    if (isAlertRoute && access) {
      // Alert channels are account-wide: a webhook or recipient added here
      // would receive alerts for checks outside the key's grant.
      res.status(403).json({ error: 'This API key is restricted to specific checks or folders. Account-wide alert settings need an unrestricted key.' });
      return;
    }
    if (isAlertRoute) {
      // A test alert sends right now, to whatever address the agent set. Until
      // the owner claims the account that address is unproven, so a test
      // would make exit1 mail a stranger on an agent's say-so.
      if (accountUnclaimed && req.method === 'POST' && segments[segments.length - 1] === 'test') {
        // `error` carries the sentence: both MCP servers surface only that field.
        res.status(403).json({
          error: 'Test alerts are sent once the account is claimed. Ask the user to open the claim email from exit1.',
          code: 'account_unclaimed',
        });
        return;
      }
      // PATCH /v1/public/alerts/email
      if (req.method === 'PATCH' && segments.length === 4 && segments[3] === 'email') {
        await handleUpdateEmailAlerts(req, res, userId);
        return;
      }
      // POST /v1/public/alerts/email/test
      if (req.method === 'POST' && segments.length === 5 && segments[3] === 'email' && segments[4] === 'test') {
        await handleTestEmailAlert(res, userId);
        return;
      }
      // GET /v1/public/alerts/email
      if (req.method === 'GET' && segments.length === 4 && segments[3] === 'email') {
        await handleGetEmailAlerts(res, userId);
        return;
      }
      // POST /v1/public/alerts/webhooks
      if (req.method === 'POST' && segments.length === 4 && segments[3] === 'webhooks') {
        await handleCreateWebhookAlert(req, res, userId);
        return;
      }
      // GET /v1/public/alerts/webhooks
      if (req.method === 'GET' && segments.length === 4 && segments[3] === 'webhooks') {
        await handleListWebhookAlerts(res, userId);
        return;
      }
      // POST /v1/public/alerts/webhooks/:id/test
      if (req.method === 'POST' && segments.length === 6 && segments[3] === 'webhooks' && segments[5] === 'test') {
        await handleTestWebhookAlert(res, userId, segments[4]);
        return;
      }
      // DELETE /v1/public/alerts/webhooks/:id
      if (req.method === 'DELETE' && segments.length === 5 && segments[3] === 'webhooks') {
        await handleDeleteWebhookAlert(res, userId, segments[4]);
        return;
      }

      res.status(404).json({ error: `No alerts endpoint matches ${req.method} ${reqPath}` });
      return;
    }

    // GET /v1/public/account
    if (req.method === 'GET' && segments.length === 3 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'account') {
      await handleGetAccount(res, userId, keyScopes.length > 0 ? keyScopes : [API_SCOPES.CHECKS_READ], isAgentSession ? null : { expiresAt: keyExpiresAt, access }, accountUnclaimed);
      return;
    }

    // Every /v1/public/checks/:id[/...] route: a restricted key gets 404 for
    // checks outside its grant, before any handler runs.
    const isSingleCheckRoute = segments.length >= 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[3] !== 'status';
    if (isSingleCheckRoute && access) {
      const allowed = await getOwnedCheck(segments[3], userId, res, access);
      if (!allowed) return;
    }

    // ============== WRITE ROUTES ==============

    // POST /v1/public/checks - Create check
    if (req.method === 'POST' && segments.length === 3 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks') {
      await handleCreateCheck(req, res, userId, keyDocId, reqPath, isAgentSession, access, accountUnclaimed);
      return;
    }

    // PATCH /v1/public/checks/:id - Update check
    if (req.method === 'PATCH' && segments.length === 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks') {
      await handleUpdateCheck(req, res, userId, segments[3], accountUnclaimed);
      return;
    }

    // DELETE /v1/public/checks/:id - Delete check
    if (req.method === 'DELETE' && segments.length === 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks') {
      await handleDeleteCheck(res, userId, segments[3]);
      return;
    }

    // POST /v1/public/checks/:id/toggle - Enable/disable check
    if (req.method === 'POST' && segments.length === 5 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[4] === 'toggle') {
      await handleToggleCheck(req, res, userId, segments[3], accountUnclaimed);
      return;
    }

    // POST /v1/public/checks/:id/accept-baseline - Accept DNS baseline
    if (req.method === 'POST' && segments.length === 5 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[4] === 'accept-baseline') {
      await handleAcceptBaseline(res, userId, segments[3]);
      return;
    }

    // POST /v1/public/checks/:id/regenerate-token - Regenerate heartbeat token
    if (req.method === 'POST' && segments.length === 5 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[4] === 'regenerate-token') {
      await handleRegenerateHeartbeatToken(res, userId, segments[3]);
      return;
    }

    // ============== READ ROUTES ==============

    // Heartbeat tokens are shown only to credentials that could rotate them.
    const canSeeSecrets = hasScope(keyScopes, API_SCOPES.CHECKS_WRITE);

    if (req.method !== 'GET') {
      res.status(405).json({ error: 'Method not allowed for this endpoint' });
      return;
    }

    // GET /v1/public/sla-reports[/:id] (Pro, Firestore only)
    if (segments.length === 3 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'sla-reports') {
      await handleListSlaReports(res, userId, access);
      return;
    }
    if (segments.length === 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'sla-reports') {
      await handleGetSlaReport(res, userId, segments[3], req.query.period, access);
      return;
    }

    // GET /v1/public/status-pages/:id/snapshot (own pages only)
    if (routeName === 'status_pages_snapshot') {
      if (!isValidDocId(segments[3])) {
        res.status(400).json({ error: 'Invalid status page ID format' });
        return;
      }
      const page = await statusPageQuery().getOwnStatusPage(segments[3], userId);
      if (!page) {
        res.status(404).json({ error: 'Status page not found in this account' });
        return;
      }
      res.json({
        data: { ...page, checks: page.checks.filter((check) => canAccessCheck(access, check.checkId, check.folder)) },
      });
      return;
    }

    // GET /v1/public/checks
    if (segments.length === 3 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks') {
      const limit = Math.min(parseInt(String(req.query.limit || '25'), 10) || 25, MAX_CHECKS_PAGE_SIZE);
      const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
      const statusFilter = String(req.query.status || 'all');
      if (!CHECK_STATUS_FILTERS.has(statusFilter)) {
        res.status(400).json({ error: `Invalid status. Allowed: ${[...CHECK_STATUS_FILTERS].join(', ')}` });
        return;
      }
      const cursorParam = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const cursor = parseCursor(cursorParam);
      const includeTotal = String(req.query.includeTotal || 'true') !== 'false';
      let includeUptime: boolean;
      try {
        includeUptime = parseIncludeParam(req.query.include).has('uptime');
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      const folder = normalizeFolderParam(typeof req.query.folder === 'string' ? req.query.folder : null);
      const recursiveParam = String(req.query.recursive ?? 'false');
      if (recursiveParam !== 'true' && recursiveParam !== 'false') {
        res.status(400).json({ error: 'recursive must be true or false' });
        return;
      }

      // ?folder= : range over folder (index userId+folder, or userId+status+folder),
      // then exact/subfolder match, sort and page in memory. A restricted key
      // takes the same in-memory path (over all the user's checks when there
      // is no folder param) so its grant filters before paging.
      if (folder || access) {
        const recursive = recursiveParam === 'true';
        const folderRows = await listCheckRowsForAccount(userId, {
          status: statusFilter !== 'all' ? statusFilter : undefined,
          folderRange: folder ? folderRange(folder) : undefined,
        });
        const matched = folderRows
          .map(d => ({ id: d.id, data: d.data, orderIndex: typeof d.data.orderIndex === 'number' ? d.data.orderIndex as number : 0 }))
          .filter(row => !folder || folderMatches(row.data.folder, folder, recursive))
          .filter(row => canAccessCheck(access, row.id, row.data.folder))
          .sort(compareByOrder);

        const rows = pageInMemory(matched, { limit, page, cursor });
        const total = matched.length;
        const totalPages = Math.ceil(total / limit);
        const last = rows[rows.length - 1];
        const nextCursor = last
          ? Buffer.from(JSON.stringify({ orderIndex: last.orderIndex, id: last.id }), 'utf8').toString('base64')
          : null;
        const hasNext = last ? compareByOrder(matched[matched.length - 1], last) > 0 : false;

        const pageData = rows.map(row => sanitizeCheck({ id: row.id, ...row.data }, canSeeSecrets));
        res.json({
          data: includeUptime ? await attachUptime(pageData, userId) : pageData,
          meta: {
            page,
            limit,
            total,
            totalPages,
            hasNext,
            hasPrev: cursor ? true : page > 1,
            nextCursor,
          }
        });
        return;
      }

      const statusOnly = statusFilter !== 'all' ? statusFilter : undefined;

      let total: number | null = null;
      if (includeTotal) {
        const totalCacheKey = `${userId}::${statusFilter}`;
        const cachedTotal = getCachedChecksTotal(totalCacheKey);
        if (cachedTotal !== null) {
          total = cachedTotal;
        } else {
          total = await countChecksForAccount(userId, statusOnly);
          setCachedChecksTotal(totalCacheKey, total);
        }
      }

      // A cursor wins over the page number. Without one, page 2 and up skip by
      // offset, and Firestore bills the skipped checks as reads.
      const pageRows = await listCheckRowsPageForAccount(userId, {
        limit,
        status: statusOnly,
        after: cursor,
        offset: !cursor && page > 1 ? (page - 1) * limit : undefined,
      });
      const pageData = pageRows.map(d => sanitizeCheck({ id: d.id, ...d.data }, canSeeSecrets));
      const data = includeUptime ? await attachUptime(pageData, userId) : pageData;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = lastRow ? buildCursor(lastRow) : null;

      const totalPages = total !== null ? Math.ceil(total / limit) : null;
      const hasNext = cursor
        ? pageRows.length === limit
        : total !== null
          ? page < (totalPages || 0)
          : pageRows.length === limit;

      res.json({
        data,
        meta: {
          page,
          limit,
          total,
          totalPages,
          hasNext,
          hasPrev: cursor ? true : page > 1,
          nextCursor,
        }
      });
      return;
    }

    // GET /v1/public/checks/status
    if (routeName === 'checks_status') {
      const fullSnapshot = await getStatusSnapshot(userId);
      const snapshot = access
        ? restrictSnapshot(fullSnapshot, (id, checkFolder) => canAccessCheck(access, id, checkFolder))
        : fullSnapshot;
      res.set('ETag', snapshot.etag);
      res.set('Cache-Control', 'private, no-cache');
      if (ifNoneMatchHits(req.header('if-none-match'), snapshot.etag)) {
        res.status(304).end();
        return;
      }
      res.type('application/json').send(snapshot.body);
      return;
    }

    // GET /v1/public/checks/:id
    if (segments.length === 4 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks') {
      const checkId = segments[3];
      if (!isValidDocId(checkId)) {
        res.status(400).json({ error: 'Invalid check ID format' });
        return;
      }
      const data = await getCheckById(checkId);
      if (!data) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (data.userId !== userId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      res.json({ data: sanitizeCheck({ ...data }, canSeeSecrets) });
      return;
    }

    // GET /v1/public/checks/:id/history
    if (segments.length === 5 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[4] === 'history') {
      const checkId = segments[3];
      if (!isValidDocId(checkId)) {
        res.status(400).json({ error: 'Invalid check ID format' });
        return;
      }
      const data = await getCheckById(checkId);
      if (!data) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (data.userId !== userId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const limit = Math.min(parseInt(String(req.query.limit || '25'), 10) || 25, 200);
      const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
      const statusFilter = String(req.query.status || 'all');
      const searchTerm = String(req.query.q || '').slice(0, HISTORY_SEARCH_MAX_LENGTH);

      // BigQuery bills by the day partitions a query touches, not by rows
      // returned, so the window is always bounded: by default, by the plan's
      // retention, and per request.
      const historyTier = await rateLimitTierCache.get(userId);
      // 'free' here can be a guess after a failed lookup with nothing cached.
      // A paid user must not lose their older history to that, so the plan
      // clamp is skipped then; the per-request span cap still bounds the scan.
      const historyTierKnown = !(historyTier === 'free' && tierLookupFailed.has(userId));
      const historyWindow = resolveHistoryWindow({
        from: req.query.from ? parseDateParam(String(req.query.from)) : undefined,
        to: req.query.to ? parseDateParam(String(req.query.to)) : undefined,
        retentionDays: historyTierKnown ? CONFIG.getHistoryRetentionDaysForTier(historyTier) : null,
        now: Date.now(),
      });
      if ('error' in historyWindow) {
        res.status(400).json({ error: historyWindow.error });
        return;
      }
      const startDate = historyWindow.from;
      const endDate = historyWindow.to;

      // Daily budget in partition-days scanned, per user. In memory, so it is
      // per instance like the other quotas here.
      const scanBudget = HISTORY_SCAN_DAYS_PER_USER_DAILY[historyTier] ?? HISTORY_SCAN_DAYS_PER_USER_DAILY.free;
      const scanDecision = dailyQuotaLimiter.consume(`history-scan:user:${userId}`, scanBudget, Date.now(), historyWindow.days);
      if (!scanDecision.allowed) {
        applyRateLimitHeaders(res, scanDecision);
        res.status(429).json({
          error: historyQuotaExceededMessage(scanBudget),
          retryAfter: scanDecision.retryAfterSeconds,
          quota: { unit: 'days_scanned', limitPerDay: scanBudget, requestCost: historyWindow.days },
          statusEndpoint: '/v1/public/checks/status',
        });
        return;
      }

      const offset = (page - 1) * limit;
      // Same rows either way. Asking for offline rows only skips the days that have none.
      const history = statusFilter === 'offline'
        ? await (await import('./bigquery-quiet-days.js'))
          .getOfflineHistory(checkId, userId, limit + 1, offset, startDate, endDate, searchTerm)
        : await (await import('./bigquery.js'))
          .getCheckHistory(checkId, userId, limit + 1, offset, startDate, endDate, statusFilter, searchTerm);

      const historyArray = Array.isArray(history) ? history : [];
      if (!Array.isArray(history)) {
        logger.warn(`BigQuery returned non-array history for check ${checkId}, type: ${typeof history}`);
      }

      const hasNext = historyArray.length > limit;
      const trimmedHistory = hasNext ? historyArray.slice(0, limit) : historyArray;

      res.json({
        data: trimmedHistory.map((entry) => {
          const timestampValue = parseBigQueryTimestamp(entry.timestamp, entry.id || 'unknown');
          return historyEntryView(entry, checkId, timestampValue);
        }),
        meta: {
          page,
          limit,
          total: null,
          totalPages: null,
          hasNext,
          hasPrev: page > 1,
          // The window actually searched (ms), after defaults and plan retention.
          from: startDate,
          to: endDate,
          // True when `from` was moved later: it was older than the plan keeps,
          // or the span was over the per-request maximum. Page back with an
          // earlier `to` to read further into the past.
          windowClamped: historyWindow.clamped,
          maxWindowDays: HISTORY_MAX_WINDOW_DAYS,
        }
      });
      return;
    }

    // GET /v1/public/checks/:id/stats
    if (segments.length === 5 && segments[0] === 'v1' && segments[1] === 'public' && segments[2] === 'checks' && segments[4] === 'stats') {
      const checkId = segments[3];
      if (!isValidDocId(checkId)) {
        res.status(400).json({ error: 'Invalid check ID format' });
        return;
      }
      const data = await getCheckById(checkId);
      if (!data) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (data.userId !== userId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const rangesParam = typeof req.query.ranges === 'string' ? req.query.ranges.trim() : '';

      if (rangesParam) {
        const { getCheckStatsMultiRange, ALLOWED_RANGES } = await import('./bigquery.js');
        const requested = rangesParam.split(',').map(r => r.trim()).filter(Boolean);

        if (requested.length === 0) {
          res.status(400).json({ error: `ranges is empty. Allowed: ${ALLOWED_RANGES.join(', ')}` });
          return;
        }
        const invalid = requested.filter(r => !ALLOWED_RANGES.includes(r));
        if (invalid.length) {
          res.status(400).json({ error: `Invalid ranges: ${invalid.join(', ')}. Allowed: ${ALLOWED_RANGES.join(', ')}` });
          return;
        }
        if (requested.length > 5) {
          res.status(400).json({ error: 'Maximum 5 ranges per request' });
          return;
        }

        const endDate = req.query.to ? Math.min(parseDateParam(String(req.query.to)), Date.now()) : undefined;

        // Uptime comes from a table that keeps three years for everyone, so Free
        // is held to its own retention. Paid plans get no limit, and neither
        // does an account whose lookup failed: that 'free' is only a guess, as
        // in the history route.
        const statsTier = await rateLimitTierCache.get(userId);
        const knownFree = statsTier === 'free' && !tierLookupFailed.has(userId);
        const historyFloorMs = knownFree ? Date.now() - CONFIG.getHistoryRetentionDaysForTier('free') * 24 * 60 * 60 * 1000 : 0;

        // Limited answers are cached apart, so an upgrade is not served one.
        const cacheKey = `${checkId}::${knownFree ? 'free' : 'full'}::${[...requested].sort().join(',')}`;
        // Only "up to now" results are cached, so a request with `to` must skip the lookup too.
        const cached = req.query.to ? undefined : statsMultiCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          res.json({ data: cached.data });
          return;
        }

        const stats = await getCheckStatsMultiRange(checkId, userId, requested, endDate, historyFloorMs);

        if (!req.query.to) {
          statsMultiCache.set(cacheKey, { data: stats, expiresAt: Date.now() + STATS_MULTI_CACHE_TTL_MS });
          if (statsMultiCache.size > STATS_MULTI_CACHE_MAX) {
            statsMultiCache.clear();
          }
        }

        res.json({ data: stats });
        return;
      }

      const startDate = req.query.from ? parseDateParam(String(req.query.from)) : undefined;
      // Capped at now: the last result is stretched to the end of the window, so
      // a later `to` would count time that has not happened yet.
      const endDate = req.query.to ? Math.min(parseDateParam(String(req.query.to)), Date.now()) : undefined;

      const { getCheckStatsSkippingQuietDays } = await import('./bigquery-quiet-days.js');
      const stats = await getCheckStatsSkippingQuietDays(checkId, userId, startDate, endDate);

      res.json({ data: stats });
      return;
    }

    res.status(404).json({ error: 'Not found' });
  } catch (e: unknown) {
    if (e instanceof InvalidParamError) {
      res.status(400).json({ error: e.message });
      return;
    }
    logger.error('publicApi error', e);
    res.status(500).json({ error: 'Internal error' });
  }
});
