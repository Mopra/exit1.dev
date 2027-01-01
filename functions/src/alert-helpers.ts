import { createHash } from "crypto";
import { getFirestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { Website, WebhookSettings, WebhookEvent, EmailSettings, SmsSettings } from './types';
import { Resend } from 'resend';
import { CONFIG } from './config';
import { getResendCredentials } from './env';
import { firestore } from './init';
import { resolveFolderEntry, collectRecipients } from './email-gate';
import type { WebhookQueueChannel } from './webhook-queue-policy';
import { isSmsDestinationAllowed } from './sms-countries';
export { getWhatsAppRecipients } from './whatsapp-countries';
import {
  SmsTier,
  decideSmsTier,
  isConclusiveCachedTier,
  isTierDriftUnderstated,
} from './sms-tier';

// ============================================================================
// DATE FORMATTING
// ============================================================================

/**
 * Format a date in the check's configured timezone (IANA identifier).
 * When a non-UTC timezone is set, shows both local and UTC times:
 *   "Feb 6, 2026, 03:45:12 PM EST (20:45:12 UTC)"
 * Falls back to UTC-only when no timezone is set or the identifier is invalid.
 */
export function formatDateForCheck(date: Date, timezone?: string | null): string {
  const utcStr = date.toLocaleString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  });

  if (!timezone) return utcStr;

  try {
    const localStr = date.toLocaleString('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    });
    // Compact UTC time-only for the parenthetical
    const utcTime = date.toLocaleTimeString('en-US', {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    return `${localStr} (${utcTime} UTC)`;
  } catch {
    return utcStr;
  }
}

/**
 * Format a date (date-only, no time) in the check's configured timezone.
 */
export function formatDateOnlyForCheck(timestamp: number | undefined, timezone?: string | null): string {
  if (!timestamp) return 'Unknown';
  try {
    return new Date(timestamp).toLocaleDateString('en-US', {
      timeZone: timezone || 'UTC',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  } catch {
    return new Date(timestamp).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }
}

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

// Interface for cached settings to reduce Firestore reads
export interface AlertSettingsCache {
  email?: EmailSettings | null;
  sms?: SmsSettings | null;
  webhooks?: WebhookSettings[];
}

// Context for the alert run to share cache, throttle, and budget state
export interface AlertContext {
  settings?: AlertSettingsCache;
  // Deferred settings source, used only when an alert actually needs them.
  // Lets a caller on a hot path (every HTTPS probe evaluates SSL alerts)
  // route through its own cache without paying a read on the noop path.
  loadSettings?: () => Promise<AlertSettingsCache>;
  throttleCache?: Set<string>;
  budgetCache?: Map<string, number>;
  emailMonthlyBudgetCache?: Map<string, number>;
  smsThrottleCache?: Set<string>;
  smsBudgetCache?: Map<string, number>;
  smsMonthlyBudgetCache?: Map<string, number>;
}

export type AlertResult = {
  delivered: boolean;
  // 'aborted': the caller gave up on the invocation before any channel started
  // (see abandoned-invocation.ts). Nothing was sent.
  reason?: 'flap' | 'settings' | 'missingRecipient' | 'throttle' | 'none' | 'error' | 'maintenance_mode' | 'system_health_gate' | 'check_disabled' | 'account_unclaimed' | 'aborted';
  emailNeedsRetry?: boolean;
  smsNeedsRetry?: boolean;
  /** Webhooks were never dispatched for this transition (e.g. suppressed by
   *  the system health gate before dispatch, or a pre-dispatch crash) and the
   *  caller should re-drive them via pendingDown/UpWebhooks. Once webhooks ARE
   *  dispatched, their failures are owned by the webhook retry queue — this
   *  flag stays unset so retries never double-send. */
  webhooksNeedRetry?: boolean;
  /** At least one webhook failed its send and sits in the webhook retry
   *  queue. The queue delivers it later without looking at the check again,
   *  so the customer WILL be told. An abandoned invocation treats this like a
   *  delivery and publishes its state (alertAnnounced in
   *  abandoned-invocation.ts). Not part of `delivered`, so the retry flags and
   *  the history row's alert_sent keep their meaning. */
  webhooksQueued?: boolean;
};

export type SSLCertificateData = {
  valid: boolean;
  issuer?: string;
  subject?: string;
  validFrom?: number;
  validTo?: number;
  daysUntilExpiry?: number;
  error?: string;
};

export interface DeliveryFailureMeta {
  failures: number;
  nextRetryAt: number;
  firstFailureAt: number;
  lastErrorCode?: number | string;
  lastErrorMessage?: string;
}

export type DeliveryState = 'ready' | 'skipped' | 'dropped';

export type WebhookRetryChannel = WebhookQueueChannel;

export interface WebhookAttemptContext {
  website: Website;
  eventType: WebhookEvent;
  channel: WebhookRetryChannel;
  previousStatus?: string;
  sslCertificate?: SSLCertificateData;
  /** domain and dns: what their sender needs to build the message again. */
  payload?: Record<string, unknown>;
  deliveryId: string;
}

// Carries everything the alert builders read so a *retried* send produces the
// same priority and body as the original. `severity` in particular must survive
// — without it a retried Pushover alert silently drops from its P1→Emergency
// mapping back to the legacy High floor. The rest (type/targetIp/lastError/
// timezone) keep the retried body identical (ping status-code skip, target IP,
// error reason, localized timestamp).
export type SerializedWebsite = Pick<Website, 'id' | 'userId' | 'name' | 'url' | 'status' | 'responseTime' | 'responseTimeLimit' | 'detailedStatus' | 'lastStatusCode' | 'severity' | 'type' | 'targetIp' | 'lastError' | 'timezone'>;

export type WebhookSendFn = (webhook: WebhookSettings) => Promise<void>;
export type WebhookDispatchContext = Omit<WebhookAttemptContext, 'deliveryId'>;
export type EmailSendFn = () => Promise<void>;
export type SmsSendFn = () => Promise<void>;

// ============================================================================
// CONSTANTS
// ============================================================================

export const MAX_PARALLEL_NOTIFICATIONS = 20;
export const WEBHOOK_BATCH_DELAY_MS = 100;
export const PER_URL_SEND_DELAY_MS = 300;
export const ALERT_BACKOFF_INITIAL_MS = 5_000;
export const ALERT_BACKOFF_MAX_MS = 5 * 60 * 1000;
export const ALERT_BACKOFF_MAX_RATE_LIMIT_MS = 30 * 60 * 1000; // 30 min for 429 errors
export const ALERT_BACKOFF_JITTER_RATIO = 0.2; // +/- 20% jitter
export const ALERT_FAILURE_TIMEOUT_MS = 30 * 60 * 1000;
export const ALERT_MAX_FAILURES_BEFORE_DROP = 10;
export const WEBHOOK_RETRY_BATCH_SIZE = CONFIG.WEBHOOK_RETRY_BATCH_SIZE || 25;
export const WEBHOOK_RETRY_MAX_ATTEMPTS = CONFIG.WEBHOOK_RETRY_MAX_ATTEMPTS || 8;
export const WEBHOOK_CIRCUIT_BREAKER_THRESHOLD = CONFIG.WEBHOOK_CIRCUIT_BREAKER_THRESHOLD ?? 3;
// OPTIMIZATION: Reduced from 48 hours to 24 hours - most webhook failures are permanent
// (endpoint removed, auth changed), so reducing TTL saves memory and CPU for stale retries
export const WEBHOOK_RETRY_TTL_MS = CONFIG.WEBHOOK_RETRY_TTL_MS || (24 * 60 * 60 * 1000);
export const WEBHOOK_RETRY_DRAIN_INTERVAL_MS = CONFIG.WEBHOOK_RETRY_DRAIN_INTERVAL_MS || (30 * 1000);
export const LOG_SAMPLE_RATE = 0.05;
export const CACHE_PRUNE_INTERVAL_MS = 60_000;
export const ADMIN_STATUS_CACHE_TTL_MS = 60 * 60 * 1000;
export const ALERT_SETTINGS_CACHE_TTL_MS = 10 * 1000; // 10s — long enough to coalesce probe bursts, short enough that disabling a webhook takes effect almost immediately
// OPTIMIZATION: Reduced from 5000 to 3000 entries for ~40% memory reduction
// This still covers typical active user counts with headroom
export const ALERT_SETTINGS_CACHE_MAX = 3000;

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const emitAlertMetric = (name: string, data: Record<string, unknown>) => {
  logger.debug('alert_metric', { name, ...data });
};

export const sampledInfo = (message: string, meta?: Record<string, unknown>) => {
  if (Math.random() < LOG_SAMPLE_RATE) {
    if (meta) {
      logger.info(message, meta);
    } else {
      logger.info(message);
    }
  } else {
    if (meta) {
      logger.debug(message, meta);
    } else {
      logger.debug(message);
    }
  }
};

export const getResendClient = () => {
  const { apiKey, fromAddress } = getResendCredentials();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not configured');
  }
  return {
    resend: new Resend(apiKey),
    fromAddress,
  };
};

/** Human-readable label for a status code (handles special sentinel values). */
export const formatStatusCode = (code: number | undefined): string | null => {
  if (code === undefined || code === null) return null;
  if (code === -1) return 'Timeout';
  if (code === 0) return 'Connection Error';
  if (code === 101) return 'WS Connected';
  return `HTTP ${code}`;
};

// ============================================================================
// RECIPIENT HELPERS
// ============================================================================

// Helper to get email recipients array from settings (supports both old and new format)
export function getEmailRecipients(settings: EmailSettings): string[] {
  if (settings.recipients && settings.recipients.length > 0) {
    return settings.recipients;
  }
  if (settings.recipient) {
    return [settings.recipient];
  }
  return [];
}

// Helper to get SMS recipients array from settings (supports both old and new format)
// Numbers outside the SMS countries (see sms-countries.ts) are dropped here, so
// an alert to only such numbers is never sent, budgeted or retried.
export function getSmsRecipients(settings: SmsSettings): string[] {
  const all = settings.recipients && settings.recipients.length > 0
    ? settings.recipients
    : settings.recipient ? [settings.recipient] : [];
  return all.filter(isSmsDestinationAllowed);
}

// Folder inheritance and recipient collection live in the pure, unit-tested
// email-gate.ts module. These wrappers keep the original signatures so the alert
// paths (which run inside the VPS runner) are untouched call-site for call-site;
// the bodies are identical, so no VPS rebuild is needed for this change.
export function resolvePerFolder(
  settings: { perFolder?: Record<string, { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] }> },
  checkFolder?: string | null
): { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] } | undefined {
  return resolveFolderEntry(settings, checkFolder);
}

export function getEmailRecipientsForCheck(settings: EmailSettings, checkId: string, checkFolder?: string | null): string[] {
  return collectRecipients(settings, { id: checkId, folder: checkFolder });
}

/**
 * Would an email actually be delivered for `event` on this check? See
 * email-gate.ts for the precedence rules and for why the hot alert paths below
 * still carry their own inline copies.
 */
export { eventAllowedForCheck as emailEventAllowedForCheck } from './email-gate';

// ============================================================================
// ADMIN & TIER RESOLUTION
// ============================================================================

const adminStatusCache = new Map<string, { value: boolean; expiresAt: number }>();
const userDocTierCache = new Map<string, { value: string | null; expiresAt: number }>();

export const getCachedAdminStatus = async (userId: string): Promise<boolean> => {
  const now = Date.now();
  const cached = adminStatusCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const snap = await firestore.collection('users').doc(userId).get();
    const data = snap.exists ? (snap.data() as { admin?: boolean }) : undefined;
    const isAdmin = data?.admin === true;
    adminStatusCache.set(userId, { value: isAdmin, expiresAt: now + ADMIN_STATUS_CACHE_TTL_MS });
    return isAdmin;
  } catch (error) {
    logger.warn(`Failed to read admin status for ${userId}`, error);
    return false;
  }
};

/**
 * Read `users/{uid}.tier` — the authoritative tier — with the same TTL as the
 * admin cache. Returns null when the doc or field is missing/unreadable, which
 * callers must treat as "unknown", never as "free".
 */
const getCachedUserDocTier = async (userId: string): Promise<string | null> => {
  const now = Date.now();
  const cached = userDocTierCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const snap = await firestore.collection('users').doc(userId).get();
    const raw = snap.exists ? (snap.data() as { tier?: unknown }).tier : undefined;
    const value = typeof raw === 'string' ? raw : null;
    userDocTierCache.set(userId, { value, expiresAt: now + ADMIN_STATUS_CACHE_TTL_MS });
    return value;
  } catch (error) {
    logger.warn(`Failed to read user-doc tier for ${userId}`, error);
    return null;
  }
};

/**
 * Resolve the SMS-eligibility tier for a check. SMS alerts are enabled for
 * tiers whose TIER_LIMITS.smsAlerts flag is true — currently Pro only.
 * Admins are treated as Pro.
 *
 * The decision itself lives in ./sms-tier as pure logic (see that module for why
 * a non-Pro `check.userTier` must not be trusted). This wrapper only supplies
 * the two cached reads it needs.
 */
export const resolveSmsTier = async (website: Website): Promise<SmsTier> => {
  // Fast path: 'pro' on the check doc settles it, no reads required. This keeps
  // the overwhelmingly common case free of extra Firestore traffic.
  if (isConclusiveCachedTier(website.userTier)) return 'pro';

  // Cached value is non-Pro or unrecognised — inconclusive. Verify against the
  // user doc before denying SMS, so a stale check doc cannot suppress a paying
  // user's alerts. Both reads are cached for ADMIN_STATUS_CACHE_TTL_MS.
  const userDocTier = await getCachedUserDocTier(website.userId);

  if (isTierDriftUnderstated(website.userTier, userDocTier)) {
    logger.warn(
      `resolveSmsTier: stale userTier on check ${website.id} ` +
      `(check=${String(website.userTier)}, user doc=${String(userDocTier)}) — ` +
      `using the user doc so SMS is not silently suppressed`
    );
  }

  const isAdmin = await getCachedAdminStatus(website.userId);
  return decideSmsTier(website.userTier, userDocTier, isAdmin);
};

// ============================================================================
// ALERT SETTINGS CACHE
// ============================================================================

const alertSettingsCache = new Map<string, { value: AlertSettingsCache; expiresAt: number }>();

export const fetchAlertSettingsFromFirestore = async (userId: string): Promise<AlertSettingsCache> => {
  const firestore = getFirestore();
  const [emailDoc, smsDoc, webhooksSnapshot] = await Promise.all([
    firestore.collection('emailSettings').doc(userId).get(),
    firestore.collection('smsSettings').doc(userId).get(),
    firestore.collection('webhooks').where('userId', '==', userId).where('enabled', '==', true).get(),
  ]);

  return {
    email: emailDoc.exists ? (emailDoc.data() as EmailSettings) : null,
    sms: smsDoc.exists ? (smsDoc.data() as SmsSettings) : null,
    // The doc id is the stable identity: tracker keys and logs use it, so a
    // doc saved without an `id` field never falls back to its secret URL.
    webhooks: webhooksSnapshot.docs.map(doc => {
      const data = doc.data() as WebhookSettings;
      return data.id ? data : { ...data, id: doc.id };
    }),
  };
};

export const getCachedAlertSettings = (userId: string): AlertSettingsCache | null => {
  const cached = alertSettingsCache.get(userId);
  if (!cached) {
    return null;
  }
  if (cached.expiresAt <= Date.now()) {
    alertSettingsCache.delete(userId);
    return null;
  }
  return cached.value;
};

export const setCachedAlertSettings = (userId: string, settings: AlertSettingsCache): void => {
  alertSettingsCache.set(userId, {
    value: settings,
    expiresAt: Date.now() + ALERT_SETTINGS_CACHE_TTL_MS,
  });

  if (alertSettingsCache.size > ALERT_SETTINGS_CACHE_MAX) {
    alertSettingsCache.clear();
  }
};

export const resolveAlertSettings = async (userId: string, context?: AlertContext): Promise<AlertSettingsCache> => {
  if (context?.settings) {
    return context.settings;
  }

  if (context?.loadSettings) {
    const loaded = await context.loadSettings();
    context.settings = loaded;
    return loaded;
  }

  const cached = getCachedAlertSettings(userId);
  if (cached) {
    if (context) {
      context.settings = cached;
    }
    return cached;
  }

  const settings = await fetchAlertSettingsFromFirestore(userId);
  if (context) {
    context.settings = settings;
  }
  setCachedAlertSettings(userId, settings);
  return settings;
};

// ============================================================================
// WEBHOOK FILTERING
// ============================================================================

// The webhook filter lives in the pure check-coverage.ts, next to the rest of
// the "who is told" rules the app shares.
export { filterWebhooksForEvent, webhookAppliesToCheck } from './check-coverage';

// ============================================================================
// SSL ALERT STATE HELPER
// ============================================================================

// The SSL alert state machine lives in the dependency-free ssl-alert-state
// module so it is the single source of truth and unit-testable in isolation.
// Re-exported here so existing consumers (`helpers.getSSLAlertState`) are
// unchanged.
export { getSSLAlertState, decideSSLAlertTransition, normalizeSSLAlertState, SSL_WARNING_THRESHOLD_DAYS, SSL_REMINDER_BANDS } from './ssl-alert-state';
export type { SSLAlertState, SSLAlertDecision, SSLCertLike } from './ssl-alert-state';

// ============================================================================
// DELIVERY BACKOFF & FAILURE TRACKING
// ============================================================================

export const applyJitter = (delay: number): number => {
  const jitter = delay * ALERT_BACKOFF_JITTER_RATIO * (Math.random() * 2 - 1);
  return Math.max(ALERT_BACKOFF_INITIAL_MS, Math.round(delay + jitter));
};

export const calculateDeliveryBackoff = (failures: number, isRateLimited = false): number => {
  if (failures <= 0) return applyJitter(ALERT_BACKOFF_INITIAL_MS);
  const maxBackoff = isRateLimited ? ALERT_BACKOFF_MAX_RATE_LIMIT_MS : ALERT_BACKOFF_MAX_MS;
  const delay = ALERT_BACKOFF_INITIAL_MS * Math.pow(2, failures - 1);
  return applyJitter(Math.min(delay, maxBackoff));
};

export const evaluateDeliveryState = (
  tracker: Map<string, DeliveryFailureMeta>,
  key: string
): DeliveryState => {
  const meta = tracker.get(key);
  if (!meta) {
    return 'ready';
  }

  const now = Date.now();
  const exceededFailures = meta.failures >= ALERT_MAX_FAILURES_BEFORE_DROP;
  const exceededTimeout = now - meta.firstFailureAt >= ALERT_FAILURE_TIMEOUT_MS;

  if (exceededFailures || exceededTimeout) {
    tracker.delete(key);
    logger.error(
      `Dropping alert delivery target ${key} after ${meta.failures} failures (${meta.lastErrorMessage || 'unknown error'})`
    );
    emitAlertMetric('delivery_dropped', { key, failures: meta.failures });
    return 'dropped';
  }

  if (now < meta.nextRetryAt) {
    return 'skipped';
  }

  return 'ready';
};

/**
 * How long a webhook that just failed is left alone, in ms, or 0. Unlike
 * evaluateDeliveryState this never gives a target up: webhooks have a queue, so
 * an alert that arrives in this time waits there, and an old failure is no
 * reason to lose the next alert.
 */
export const webhookBackoffRemaining = (tracker: Map<string, DeliveryFailureMeta>, key: string): number =>
  Math.max(0, (tracker.get(key)?.nextRetryAt ?? 0) - Date.now());

export const markDeliverySuccess = (
  tracker: Map<string, DeliveryFailureMeta>,
  key: string
) => {
  if (tracker.has(key)) {
    tracker.delete(key);
  }
};

export const recordDeliveryFailure = (
  tracker: Map<string, DeliveryFailureMeta>,
  key: string,
  error: unknown
) => {
  const now = Date.now();
  const previous = tracker.get(key);
  const failures = (previous?.failures ?? 0) + 1;
  const meta: DeliveryFailureMeta = {
    failures,
    nextRetryAt: now + calculateDeliveryBackoff(failures),
    firstFailureAt: previous?.firstFailureAt ?? now,
    lastErrorCode: (error as { code?: number | string })?.code,
    lastErrorMessage: (error as Error)?.message || String(error),
  };
  tracker.set(key, meta);

  if (failures === 1 || failures === 3 || failures === 5 || failures >= ALERT_MAX_FAILURES_BEFORE_DROP) {
    logger.warn(
      `Alert delivery target ${key} failed ${failures} time(s); next retry in ${meta.nextRetryAt - now}ms`,
      { code: meta.lastErrorCode }
    );
  }

  emitAlertMetric('delivery_failure', { key, failures, code: meta.lastErrorCode });
};

// ============================================================================
// TRACKER KEY HELPERS
// ============================================================================

/**
 * Escape a value for an HTML text node or a double-quoted attribute. Every
 * value interpolated into an HTML body goes through this: check names and URLs
 * are user input, and error text and certificate fields come from the
 * monitored server, which the recipient does not control.
 */
export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// A webhook URL is a credential (Slack and Discord URLs, Pushover tokens,
// PagerDuty routing keys). Tracker keys end up in logs and metrics, so the URL
// never goes in one: use the id, or a short hash when a doc has no id.
export const getWebhookTrackerKey = (webhook: WebhookSettings) =>
  `webhook:${webhook.userId}:${webhook.id || `url-${createHash('sha256').update(String(webhook.url ?? '')).digest('hex').slice(0, 16)}`}`;

/** `jane.doe@example.com` becomes `j***@example.com`. For log lines only. */
export const maskEmail = (email: unknown): string => {
  const value = String(email ?? '').trim();
  const at = value.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${value[0]}***${value.slice(at)}`;
};

/** `+4512345678` becomes `***5678`. For log lines only. */
export const maskPhone = (phone: unknown): string => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
};

/**
 * Provider error text can quote the number it refused ("The 'To' number
 * +4512345678 is not valid"). Mask every run of 7 or more digits before the
 * text is logged, stored or returned to a caller.
 */
export const redactPhoneNumbers = (text: unknown): string =>
  String(text ?? '').replace(/\+?\d(?:[\s().-]?\d){6,}/g, (match) => maskPhone(match));

export const getEmailTrackerKey = (userId: string, checkId: string, eventType: WebhookEvent) =>
  `email:${userId}:${checkId}:${eventType}`;

export const getSmsTrackerKey = (userId: string, checkId: string, eventType: WebhookEvent) =>
  `sms:${userId}:${checkId}:${eventType}`;

export const getGuardKey = (prefix: string, identifier: string) => `${prefix}:${identifier}`;

// ============================================================================
// ERROR CLASSIFICATION HELPERS
// ============================================================================

export const getRetryErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? 'unknown error');

// Extract HTTP status code from error message (e.g., "HTTP 429: Too Many Requests")
export const extractHttpStatus = (error: unknown): number | null => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const match = message.match(/HTTP (\d{3}):/);
  return match ? parseInt(match[1], 10) : null;
};

// HTTP 4xx errors that should NOT be retried (permanent client errors)
export const isNonRetryableError = (error: unknown): boolean => {
  const status = extractHttpStatus(error);
  if (!status) return false;
  // 400 Bad Request, 401 Unauthorized, 403 Forbidden, 404 Not Found, 405 Method Not Allowed, 410 Gone
  // Don't include 429 (rate limit) - that's retryable with longer backoff
  return [400, 401, 403, 404, 405, 410].includes(status);
};

/** The receiver says the address is wrong, gone or not ours to use. This stops the webhook. */
export const isPermanentWebhookError = (error: unknown): boolean =>
  [401, 403, 404, 410].includes(extractHttpStatus(error) ?? 0);

// HTTP 429 Too Many Requests - retryable but needs longer backoff
export const isRateLimitError = (error: unknown): boolean => {
  const status = extractHttpStatus(error);
  return status === 429;
};

export const isAlreadyExistsError = (error: unknown): boolean => {
  const err = error as { code?: number | string; status?: string; message?: string };
  const codeString = typeof err.code === 'number' ? String(err.code) : err.code;
  const message = (err.message || err.status || '').toUpperCase();
  return codeString === '6' || codeString === 'ALREADY_EXISTS' || message.includes('ALREADY EXISTS');
};

// ============================================================================
// WEBSITE SERIALIZATION (for retry records)
// ============================================================================

export const serializeWebsiteForRetry = (website: Website): SerializedWebsite => ({
  id: website.id,
  userId: website.userId,
  name: website.name,
  url: website.url,
  status: website.status,
  responseTime: website.responseTime,
  responseTimeLimit: website.responseTimeLimit,
  detailedStatus: website.detailedStatus,
  lastStatusCode: website.lastStatusCode,
  // Preserve fields the alert builders read so a retried send matches the
  // original (severity drives Pushover priority; the rest shape the body).
  // Undefined values are dropped by Firestore (ignoreUndefinedProperties).
  severity: website.severity,
  type: website.type,
  targetIp: website.targetIp,
  lastError: website.lastError,
  timezone: website.timezone,
});

export const hydrateWebsiteFromRetry = (website: SerializedWebsite): Website => ({
  id: website.id,
  userId: website.userId,
  name: website.name,
  url: website.url,
  status: website.status,
  responseTime: website.responseTime,
  responseTimeLimit: website.responseTimeLimit,
  detailedStatus: website.detailedStatus,
  lastStatusCode: website.lastStatusCode,
  severity: website.severity,
  type: website.type,
  targetIp: website.targetIp,
  lastError: website.lastError,
  timezone: website.timezone,
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
});

// ============================================================================
// DELIVERY ID GENERATION
// ============================================================================

// Starts with the time: the retry queue reads its documents in id order.
export const createWebhookDeliveryId = (webhook: WebhookSettings, website: Website, eventType: WebhookEvent): string => {
  return `${String(Date.now()).padStart(13, '0')}:${webhook.userId}:${website.id}:${eventType}:${Math.random()
    .toString(36)
    .slice(2, 8)}`;
};

// ============================================================================
// THROTTLE WINDOW HELPERS
// ============================================================================

export function getThrottleWindowStart(nowMs: number, windowMs: number): number {
  return Math.floor(nowMs / windowMs) * windowMs;
}
