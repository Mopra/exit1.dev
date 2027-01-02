import { getFirestore, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { Website, WebhookSettings, WebhookPayload, WebhookEvent } from './types';

/**
 * Request bodies for non-Exit1 destinations (Slack/Pumble text, Discord content,
 * Teams Adaptive Card, PagerDuty Events API v2, Opsgenie). Each provider owns its
 * own schema, so this stays permissive on purpose, but it is a *named* escape
 * hatch rather than a bare `object` in the payload union, so the WebhookPayload
 * branch is still type-checked against types.ts.
 */
type ProviderWebhookBody =
  | { text: string }
  | { content: string }
  | Record<string, unknown>;
import { CLERK_SECRET_KEY_PROD } from './env';
import { createClerkClient } from '@clerk/backend';
import {
  DeliveryFailureMeta,
  SSLCertificateData,
  WebhookAttemptContext,
  WebhookSendFn,
  WebhookDispatchContext,
  MAX_PARALLEL_NOTIFICATIONS,
  WEBHOOK_BATCH_DELAY_MS,
  PER_URL_SEND_DELAY_MS,
  WEBHOOK_RETRY_BATCH_SIZE,
  WEBHOOK_RETRY_FOR_MS,
  WEBHOOK_CIRCUIT_BREAKER_THRESHOLD,
  WEBHOOK_RETRY_TTL_MS,
  WEBHOOK_RETRY_DRAIN_INTERVAL_MS,
  formatDateForCheck,
  formatStatusCode,
  sleep,
  emitAlertMetric,
  escapeHtml,
  maskEmail,
  webhookBackoffRemaining,
  markDeliverySuccess,
  recordDeliveryFailure,
  getWebhookTrackerKey,
  getRetryErrorMessage,
  extractHttpStatus,
  isNonRetryableError,
  isPermanentWebhookError,
  isRateLimitError,
  serializeWebsiteForRetry,
  hydrateWebsiteFromRetry,
  createWebhookDeliveryId,
} from './alert-helpers';
import { sendTransactionalEmail } from './email-send';
import {
  PAGERDUTY_EVENTS_URL,
  buildPagerDutyEnvelope,
  extractPagerDutyRoutingKey,
  buildOpsgenieDelivery,
  getIncidentDedupKey,
  mapEventToPagerDuty,
  mapEventToOpsgenie,
} from './alert-incident';
import {
  PUSHOVER_API_URL,
  PushoverCredentials,
  PushoverPriority,
  buildPushoverFormBody,
  extractPushoverCredentials,
  mapEventToPushoverPriority,
} from './alert-pushover';
import { sendTelegramAlert, extractTelegramChatId } from './alert-telegram';
import { guardedFetch } from './guarded-fetch';
import { isTeamsUrl } from './webhook-events';
import { getWebhookById } from './webhooks-repo';
import {
  addWaitingAlert,
  claimAlert,
  clearWaitingForWebhook,
  listDueAlerts,
  listWaitingForCheck,
  listWaitingForWebhook,
  parkAlert,
  removeAlerts,
  rescheduleAlert,
  type QueuedWebhookAlert,
  type WebhookRetryRecord,
} from './webhook-queue-repo';
import {
  countGivenUpAlert,
  isFreshAlert,
  KNOCK_AGAIN_MS,
  lateBy,
  mayBeTheMessage,
  planQueueEntry,
  webhookOrderKey,
  webhookRetryDelay,
  type WaitingAlert,
} from './webhook-queue-policy';

// ============================================================================
// CHAT TEXT ENCODING
// ============================================================================

/**
 * Slack reads `<...>` as links and mentions (`<!channel>`, `<@U123>`), so text
 * we did not write is escaped the way Slack documents: & < > only. Check names
 * are user input and error text comes from the monitored server.
 */
export const escapeSlack = (value: unknown): string =>
  String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Discord: no mention in an alert ever pings anyone (@everyone, roles, users). */
export const DISCORD_NO_MENTIONS = { parse: [] as string[] };

// ============================================================================
// TELEGRAM CHAT OWNERSHIP (send-time backstop)
// ============================================================================

// telegram-link.ts refuses to save a Telegram webhook for a chat the account
// did not link through the bot. This repeats that check when sending, so a
// webhook doc written any other way cannot make our bot message a stranger.
// Same lookup as assertTelegramChatLinked (telegramChats/{userId}_{chatId}).
//
// Cost: one Firestore read per (account, chat) per hour per process, so at
// most 24 reads a day for each Telegram integration that fires.
const TELEGRAM_LINK_CACHE_TTL_MS = 60 * 60 * 1000;
/** Stored as the webhook's lastError when the send-time check refuses a chat. */
export const TELEGRAM_UNLINKED_ERROR = 'Telegram chat is not linked to this account. Reconnect the bot.';
const telegramLinkCache = new Map<string, { linked: boolean; expiresAt: number }>();

export async function isTelegramChatLinked(userId: string, url: string): Promise<boolean> {
  const chatId = extractTelegramChatId(url);
  if (!chatId) return false;
  const key = `${userId}_${chatId}`;
  const cached = telegramLinkCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.linked;
  try {
    const snap = await getFirestore().collection('telegramChats').doc(key).get();
    if (telegramLinkCache.size > 5000) telegramLinkCache.clear();
    telegramLinkCache.set(key, { linked: snap.exists, expiresAt: Date.now() + TELEGRAM_LINK_CACHE_TTL_MS });
    return snap.exists;
  } catch (error) {
    // A lookup failure must not cost a real alert: the save path already checked.
    logger.warn(`Telegram chat link lookup failed for ${key}; sending anyway`, error);
    return true;
  }
}

// ============================================================================
// FAILURE TRACKER
// ============================================================================

export const webhookFailureTracker = new Map<string, DeliveryFailureMeta>();

// ============================================================================
// PER-URL SEND CHAIN (serializes sends per URL to avoid rate limits)
// ============================================================================

// Per-URL send chain to serialize sends and avoid rate limiting (e.g. Discord 429s).
// When multiple checks alert to the same webhook URL concurrently, this ensures
// sends are sequential with a small delay rather than a parallel burst. Retries
// take the same lock. Whoever really sent waits PER_URL_SEND_DELAY_MS inside it.
const urlSendChain = new Map<string, Promise<void>>();

const withUrlLock = async <T>(url: string, fn: () => Promise<T>): Promise<T> => {
  const prev = urlSendChain.get(url) ?? Promise.resolve();
  let resolve: () => void;
  const current = new Promise<void>(r => { resolve = r; });
  urlSendChain.set(url, current);

  // Wait for the previous send to this URL to finish
  await prev.catch(() => {});

  try {
    return await fn();
  } finally {
    resolve!();
    if (urlSendChain.get(url) === current) urlSendChain.delete(url);
  }
};

// ============================================================================
// WEBHOOK HEALTH UPDATES
// ============================================================================

// Update webhook health in Firestore on successful delivery
const updateWebhookHealthSuccess = async (webhook: WebhookSettings): Promise<void> => {
  if (!webhook.id) return; // Can't update without ID

  try {
    const firestore = getFirestore();
    await firestore.collection('webhooks').doc(webhook.id).update({
      lastDeliveryStatus: 'success',
      lastDeliveryAt: Date.now(),
      lastError: null,
      lastErrorAt: null,
      exhaustedRetryCount: 0,
    });
  } catch (error) {
    logger.warn(`Failed to update webhook health for ${webhook.id}:`, error);
  }
};

// Update webhook health in Firestore on failed delivery
const updateWebhookHealthFailure = async (
  webhook: WebhookSettings,
  error: unknown,
  isPermanent: boolean
): Promise<void> => {
  if (!webhook.id) return; // Can't update without ID

  try {
    const firestore = getFirestore();
    const errorMessage = error instanceof Error ? error.message : String(error);
    await firestore.collection('webhooks').doc(webhook.id).update({
      lastDeliveryStatus: isPermanent ? 'permanent_failure' : 'failed',
      lastDeliveryAt: Date.now(),
      lastError: errorMessage,
      lastErrorAt: Date.now(),
    });
  } catch (error) {
    logger.warn(`Failed to update webhook health for ${webhook.id}:`, error);
  }
};

// ============================================================================
// WEBHOOK FAILURE EMAIL NOTIFICATION
// ============================================================================

// Send email notification to user about permanent webhook failure
// reason: 'invalid' for hard 4xx errors, 'circuit_breaker' for exhausted retries
export const sendWebhookFailureEmail = async (
  webhook: WebhookSettings,
  error: unknown,
  reason: 'invalid' | 'circuit_breaker' = 'invalid'
): Promise<void> => {
  try {
    // Re-read live webhook doc to check dedup guard (the in-memory webhook may be stale)
    const now = Date.now();
    const notificationThreshold = 24 * 60 * 60 * 1000; // 24 hours
    if (webhook.id) {
      const firestore = getFirestore();
      const liveSnap = await firestore.collection('webhooks').doc(webhook.id).get();
      const liveNotifiedAt = liveSnap.data()?.permanentFailureNotifiedAt;
      if (liveNotifiedAt && (now - liveNotifiedAt) < notificationThreshold) {
        logger.info(`Skipping webhook failure email for ${webhook.id}: already notified within 24 hours`);
        return;
      }
    }

    // Get user email from Clerk
    const clerkSecretKey = CLERK_SECRET_KEY_PROD.value();
    if (!clerkSecretKey) {
      logger.warn('Cannot send webhook failure email: Clerk secret key not found');
      return;
    }

    const clerkClient = createClerkClient({ secretKey: clerkSecretKey });
    let user;
    try {
      user = await clerkClient.users.getUser(webhook.userId);
    } catch (clerkError: unknown) {
      const err = clerkError as { status?: number; errors?: Array<{ code?: string }> };
      if (err?.status === 404 || err?.errors?.[0]?.code === 'resource_not_found') {
        logger.warn(`Cannot send webhook failure email: user ${webhook.userId} not found in Clerk (likely deleted)`);
        return;
      }
      throw clerkError;
    }
    const userEmail = user.primaryEmailAddress?.emailAddress || user.emailAddresses[0]?.emailAddress;

    if (!userEmail) {
      logger.warn(`Cannot send webhook failure email for user ${webhook.userId}: no email address found`);
      return;
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
    const webhooksUrl = `${baseUrl}/webhooks`;

    const isCircuitBreaker = reason === 'circuit_breaker';

    const subject = isCircuitBreaker
      ? `ACTION REQUIRED: Webhook "${webhook.name}" has been switched off, endpoint unreachable`
      : `ACTION REQUIRED: Webhook "${webhook.name}" has permanently failed`;

    const explanationText = isCircuitBreaker
      ? 'Your webhook endpoint has not accepted a single alert for more than a day. Several alerts used up all their retries, so Exit1 has stopped sending to this webhook:'
      : 'Your webhook has permanently failed and will not receive any more notifications:';

    const whatThisMeans = isCircuitBreaker
      ? `<li>The webhook endpoint has been consistently unreachable or returning errors</li>
              <li>Exit1 has stopped sending to this webhook</li>
              <li>You will NOT receive notifications for events configured for this webhook</li>`
      : `<li>The webhook URL is invalid, deleted, or unauthorized</li>
              <li>Exit1 will NOT retry sending to this webhook</li>
              <li>You will NOT receive notifications for events configured for this webhook</li>`;

    const whatToDo = isCircuitBreaker
      ? `<li>Check that your webhook endpoint is online and accepting requests</li>
              <li>Verify the endpoint URL is correct in your Exit1 webhook settings</li>
              <li>Then save the webhook again in Exit1, or switch it off and on. It does not start by itself, and a test does not start it</li>`
      : `<li>Check your webhook service (Slack, Discord, etc.) to verify the webhook still exists</li>
              <li>If the webhook was deleted, create a new one and update it in Exit1</li>
              <li>If the webhook still exists, check the permissions and URL. Then save it again in Exit1, or switch it off and on. A test does not start it</li>
              <li>Delete this webhook if you no longer need it</li>`;

    const html = `
      <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
        <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
          <h2 style="margin:0 0 8px 0;color:#ef4444">⚠️ Webhook Failure Alert</h2>
          <p style="margin:0 0 12px 0;color:#94a3b8">${formatDateForCheck(new Date())}</p>

          <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2)">
            <p style="margin:0 0 12px 0;color:#e2e8f0">${explanationText}</p>
            <div><strong>Webhook Name:</strong> ${escapeHtml(webhook.name)}</div>
            <div><strong>Webhook URL:</strong> <code style="background:rgba(148,163,184,0.1);padding:2px 6px;border-radius:4px;color:#38bdf8">${escapeHtml(webhook.url)}</code></div>
            <div><strong>Error:</strong> <code style="background:rgba(148,163,184,0.1);padding:2px 6px;border-radius:4px;color:#fca5a5">${escapeHtml(errorMessage)}</code></div>
          </div>

          <div style="margin:16px 0;padding:12px;border-radius:8px;background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.1)">
            <p style="margin:0 0 8px 0;color:#e2e8f0;font-weight:500">What this means:</p>
            <ul style="margin:0;padding-left:20px;color:#94a3b8">
              ${whatThisMeans}
            </ul>
          </div>

          <div style="margin:16px 0;padding:12px;border-radius:8px;background:rgba(14,165,233,0.08);border:1px solid rgba(14,165,233,0.2)">
            <p style="margin:0 0 8px 0;color:#e2e8f0;font-weight:500">What to do:</p>
            <ol style="margin:0;padding-left:20px;color:#94a3b8">
              ${whatToDo}
            </ol>
          </div>

          <div style="margin:16px 0 0 0;text-align:center">
            <a href="${webhooksUrl}" style="display:inline-block;padding:12px 24px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">Manage Webhooks</a>
          </div>

          <p style="margin:16px 0 0 0;color:#94a3b8;font-size:14px">This is an automated notification from Exit1. You will receive this email once per day maximum for each permanently failed webhook.</p>
        </div>
      </div>
    `;

    await sendTransactionalEmail({
      to: userEmail,
      subject,
      html,
      category: 'account',
      meta: { userId: webhook.userId, webhookId: webhook.id, reason },
    });

    logger.info(`Sent webhook failure email to ${maskEmail(userEmail)} for webhook ${webhook.id}`);

    // Update the webhook to track that we sent this notification
    if (webhook.id) {
      const firestore = getFirestore();
      await firestore.collection('webhooks').doc(webhook.id).update({
        permanentFailureNotifiedAt: now,
      });
    }
  } catch (error) {
    logger.error('Failed to send webhook failure email:', error);
  }
};

// ============================================================================
// WEBHOOK RETRY QUEUE
// ============================================================================

/** Most alerts one webhook gets from the queue per run (about once a minute), so a long outage does not end in a storm. */
const MAX_QUEUED_SENDS_PER_RUN = 20;
/** Most pages of due alerts one run looks at. */
const MAX_DUE_PAGES = 8;
/** How long a claimed alert stays ours. Well over the 10 second send timeout. */
const CLAIM_MS = 2 * 60 * 1000;
/**
 * How long an alert waits behind the head before it looks for itself. Normally
 * the head wakes it. This is for a head that Firestore's TTL or a person removed.
 */
const PARK_MS = 6 * 60 * 60 * 1000;
/** A slow queue lookup must not hold an alert back. */
const WAITING_LOOKUP_TIMEOUT_MS = 3_000;

const toWaitingAlert = (doc: QueuedWebhookAlert): WaitingAlert => {
  const data = doc.data();
  return { id: doc.id, eventType: data.eventType, createdAt: data.createdAt.toMillis() };
};

const createWebhookRetryRecord = (
  webhook: WebhookSettings,
  context: WebhookAttemptContext,
  error?: unknown,
  timing?: { occurredAt: number; notBefore: number }
): WebhookRetryRecord => {
  const now = Date.now();
  const occurredAt = timing?.occurredAt ?? now;
  const rateLimited = isRateLimitError(error);
  const webhookKey = getWebhookTrackerKey(webhook);
  const fromPayload = context.channel === 'domain' || context.channel === 'dns';

  return {
    deliveryId: context.deliveryId,
    userId: webhook.userId,
    eventType: context.eventType,
    channel: context.channel,
    // With an error the first send is behind us. Without one it never happened.
    attempt: error === undefined ? 0 : 1,
    webhookKey,
    orderKey: webhookOrderKey(webhookKey, context.channel, context.website.id),
    ...(fromPayload
      ? { payload: context.payload ?? {} }
      : {
        website: serializeWebsiteForRetry(context.website),
        previousStatus: context.previousStatus ?? context.website.status ?? null,
        sslCertificate: context.channel === 'ssl' ? context.sslCertificate ?? null : null,
      }),
    webhook,
    ...(error === undefined ? {} : { lastError: getRetryErrorMessage(error) }),
    isRateLimited: rateLimited,
    createdAt: Timestamp.fromMillis(occurredAt),
    updatedAt: Timestamp.fromMillis(now),
    nextAttemptAt: Timestamp.fromMillis(timing?.notBefore ?? now + webhookRetryDelay(0, WEBHOOK_RETRY_FOR_MS)),
    expireAt: Timestamp.fromMillis(occurredAt + WEBHOOK_RETRY_TTL_MS),
  };
};

/** What already waits for this webhook about this check. On trouble: nothing, so the alert still goes out. */
const waitingForSameCheck = async (webhook: WebhookSettings, context: WebhookAttemptContext): Promise<WaitingAlert[]> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const lookup = listWaitingForCheck(webhookOrderKey(getWebhookTrackerKey(webhook), context.channel, context.website.id));
    const docs = await Promise.race([
      lookup,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), WAITING_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return docs.map(toWaitingAlert);
  } catch (error) {
    logger.warn(`Could not look up waiting webhook alerts for ${context.website.id}: ${getRetryErrorMessage(error)}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
};

/** Put an alert in the queue. True when it, or the same news, waits there. */
const queueWebhookAlert = async (
  webhook: WebhookSettings,
  context: WebhookAttemptContext,
  waiting: WaitingAlert[],
  timing: { occurredAt: number; notBefore: number },
  error?: unknown
): Promise<boolean> => {
  const plan = planQueueEntry(waiting, context.channel, context.eventType);
  if (!plan.queue) return true;
  try {
    await addWaitingAlert(createWebhookRetryRecord(webhook, context, error, timing), plan.replaces);
    emitAlertMetric('webhook_queued', {
      deliveryId: context.deliveryId,
      eventType: context.eventType,
      channel: context.channel,
      isRateLimited: isRateLimitError(error),
    });
    return true;
  } catch (queueError) {
    logger.error(`Failed to queue webhook alert ${context.deliveryId}`, queueError);
    return false;
  }
};

// Domain and DNS alerts build their message in their own module. Each one hands
// its sender in here, so this module can send a queued one without importing it.
export type PayloadWebhookSender = (webhook: WebhookSettings, payload: Record<string, unknown>) => Promise<void>;
const payloadSenders = new Map<'domain' | 'dns', PayloadWebhookSender>();

/** The sender must throw when the delivery failed. */
export const registerPayloadWebhookSender = (channel: 'domain' | 'dns', send: PayloadWebhookSender): void => {
  payloadSenders.set(channel, send);
};

const sendPayloadWebhook = (channel: 'domain' | 'dns', webhook: WebhookSettings, payload: Record<string, unknown>): Promise<void> => {
  const send = payloadSenders.get(channel);
  if (!send) throw new Error(`No webhook sender for ${channel} alerts`);
  return send(webhook, payload);
};

/** Domain and DNS alerts: same guards, queue and retries as the status alerts. */
export const dispatchPayloadWebhooks = (
  channel: 'domain' | 'dns',
  webhooks: WebhookSettings[],
  website: Website,
  eventType: WebhookEvent,
  payload: Record<string, unknown>
): Promise<{ sent: number; queued: number; skipped: number }> =>
  dispatchWebhooks(webhooks, webhook => sendPayloadWebhook(channel, webhook, payload), { website, eventType, channel, payload });

const sendQueuedAlert = async (record: WebhookRetryRecord, webhook: WebhookSettings): Promise<void> => {
  if (record.channel === 'domain' || record.channel === 'dns') {
    return sendPayloadWebhook(record.channel, webhook, record.payload ?? {});
  }
  if (!record.website) throw new Error(`Missing check data for retry ${record.deliveryId}`);
  const website = hydrateWebsiteFromRetry(record.website);
  const occurredAt = record.createdAt.toMillis();
  if (record.channel === 'ssl') {
    if (!record.sslCertificate) {
      throw new Error(`Missing SSL certificate data for retry ${record.deliveryId}`);
    }
    return sendSSLWebhook(webhook, website, record.eventType, record.sslCertificate, occurredAt);
  }
  return sendWebhook(webhook, website, record.eventType, record.previousStatus || 'unknown', occurredAt);
};

/** Stop the webhook: it gets nothing more until the owner saves it again. One write, and one mail a day at most. */
const stopWebhook = async (webhook: WebhookSettings, error: unknown, reason: 'invalid' | 'circuit_breaker'): Promise<void> => {
  await updateWebhookHealthFailure(webhook, error, true);
  sendWebhookFailureEmail(webhook, error, reason).catch(err => {
    logger.error('Failed to send webhook failure email:', err);
  });
};

/** An alert used all its tries. True when that switched the webhook off. One read and one write. */
const recordGivenUpAlert = async (webhook: WebhookSettings, error: unknown): Promise<boolean> => {
  if (!webhook.id) return false;
  try {
    const ref = getFirestore().collection('webhooks').doc(webhook.id);
    const stored = (await ref.get()).data();
    if (!stored || stored.lastDeliveryStatus === 'permanent_failure') return false;
    const { count, countedAt, switchOff } = countGivenUpAlert(
      { count: stored.exhaustedRetryCount, countedAt: stored.exhaustedCountedAt },
      Date.now(),
      WEBHOOK_CIRCUIT_BREAKER_THRESHOLD
    );
    await ref.update({ exhaustedRetryCount: count, exhaustedCountedAt: countedAt });
    if (!switchOff) return false;
    emitAlertMetric('webhook_circuit_breaker_tripped', { webhookId: webhook.id, exhaustedRetryCount: count });
    logger.error(`Circuit breaker tripped for webhook ${webhook.id}: no delivery for two days or more`);
    await stopWebhook(webhook, error, 'circuit_breaker');
    return true;
  } catch (cbError) {
    logger.error(`Failed to update circuit breaker for webhook ${webhook.id}:`, cbError);
    return false;
  }
};

/** One line for an alert that arrives long after it happened, null for one that is on time. */
export const lateNote = (occurredAt: number, timezone?: string | null): string | null => {
  const late = lateBy(occurredAt, Date.now());
  return late && `Sent late: this happened ${late} ago, at ${formatDateForCheck(new Date(occurredAt), timezone)}. Your webhook did not answer then.`;
};

/**
 * sent, refused: done with, go on with the next one.
 * failed: the receiver is down, leave the rest waiting.
 * suspect: it failed, but that may be about this one alert (see mayBeTheMessage).
 * stopped: the webhook takes nothing more. lost: the other runner has this one.
 */
type QueuedSendOutcome = 'sent' | 'refused' | 'failed' | 'suspect' | 'stopped' | 'lost';

/** Claim one waiting alert, send it and store what came of it. */
const sendClaimedAlert = async (
  doc: QueuedWebhookAlert,
  webhook: WebhookSettings,
  next?: QueuedWebhookAlert
): Promise<QueuedSendOutcome> => {
  const data = doc.data();
  const trackerKey = getWebhookTrackerKey(webhook);
  const metric = { deliveryId: data.deliveryId, eventType: data.eventType, channel: data.channel };

  const sent = await withUrlLock(webhook.url, async (): Promise<{ error?: unknown } | null> => {
    if (!(await claimAlert(doc, Date.now() + CLAIM_MS))) return null;
    try {
      await sendQueuedAlert(data, webhook);
      return {};
    } catch (error) {
      return { error: error ?? new Error('unknown error') };
    } finally {
      await sleep(PER_URL_SEND_DELAY_MS);
    }
  });
  if (!sent) return 'lost';

  if (sent.error === undefined) {
    await removeAlerts([doc.id], next);
    // The receiver is back: the next live alert goes straight out.
    markDeliverySuccess(webhookFailureTracker, trackerKey);
    emitAlertMetric('webhook_retry_delivered', metric);
    return 'sent';
  }

  const error = sent.error;
  if (isNonRetryableError(error)) {
    await removeAlerts([doc.id], next);
    emitAlertMetric('webhook_retry_non_retryable', { ...metric, httpStatus: extractHttpStatus(error) });
    logger.warn(`Dropping webhook retry ${data.deliveryId}: HTTP ${extractHttpStatus(error)} is a non-retryable error`);
    if (!isPermanentWebhookError(error)) return 'refused';
    await stopWebhook(webhook, error, 'invalid');
    return 'stopped';
  }

  recordDeliveryFailure(webhookFailureTracker, trackerKey, error);
  const attempt = (data.attempt ?? 1) + 1;
  const now = Date.now();
  const age = now - data.createdAt.toMillis();
  if (age >= WEBHOOK_RETRY_FOR_MS) {
    await removeAlerts([doc.id], next, now + KNOCK_AGAIN_MS);
    emitAlertMetric('webhook_retry_dropped', metric);
    logger.error(`Dropping webhook retry ${data.deliveryId} after ${attempt} attempts: ${getRetryErrorMessage(error)}`);
    return (await recordGivenUpAlert(webhook, error)) ? 'stopped' : 'failed';
  }

  await rescheduleAlert(doc, {
    attempt,
    lastError: getRetryErrorMessage(error),
    isRateLimited: isRateLimitError(error),
    nextAttemptAt: now + webhookRetryDelay(age, WEBHOOK_RETRY_FOR_MS),
  });
  return mayBeTheMessage(attempt, extractHttpStatus(error)) ? 'suspect' : 'failed';
};

/** The webhook as it is now, null when it takes no alerts any more. On trouble: as it was when the alert was queued. */
const currentWebhook = async (queued: WebhookSettings): Promise<WebhookSettings | null> => {
  if (!queued.id) return queued;
  try {
    const row = await getWebhookById(queued.id);
    if (!row || row.data.enabled === false || row.data.lastDeliveryStatus === 'permanent_failure') return null;
    return { ...row.data, id: queued.id };
  } catch (error) {
    logger.warn(`Could not read webhook ${queued.id} before a retry, using the queued copy`, error);
    return queued;
  }
};

/** Another runner has it, or its own retry is a moment away. */
const isTakenOrSoon = (doc: QueuedWebhookAlert, now: number): boolean => {
  const wait = doc.data().nextAttemptAt.toMillis() - now;
  return wait > 0 && wait <= CLAIM_MS;
};

/**
 * The receiver refuses the head but may take the others, so they get their try
 * while the head keeps its own schedule. Ends at the first one that fails.
 */
const sendPastHead = async (webhookKey: string, head: QueuedWebhookAlert, webhook: WebhookSettings): Promise<'stopped' | 'done'> => {
  const others = (await listWaitingForWebhook(webhookKey, MAX_QUEUED_SENDS_PER_RUN + 1))
    .filter((doc) => doc.id !== head.id && doc.data().orderKey !== head.data().orderKey);
  let sent = 0;
  for (const doc of others) {
    if (isTakenOrSoon(doc, Date.now())) break;
    const outcome = await sendClaimedAlert(doc, webhook);
    if (outcome === 'stopped') return 'stopped';
    if (outcome !== 'sent' && outcome !== 'refused') break;
    if (outcome === 'sent' && sent++ === 0) await updateWebhookHealthSuccess(webhook);
  }
  return 'done';
};

/** A live alert got through, so what still waits need not wait for its next turn. One read, at most one write. */
const wakeWaitingAlerts = async (webhookKey: string): Promise<void> => {
  try {
    const [head] = await listWaitingForWebhook(webhookKey, 1);
    const now = Date.now();
    if (head && head.data().nextAttemptAt.toMillis() > now && !isTakenOrSoon(head, now)) await parkAlert(head, now);
  } catch (error) {
    logger.warn(`Could not wake the waiting alerts of ${webhookKey}`, error);
  }
};

/**
 * Send what waits for one webhook, oldest first, until something fails or this
 * run's share is used. Returns the alert at the head when the rest has to wait
 * for it, and null when nothing has to. `knock`: a new alert came in, which is
 * reason to try before the head's own time.
 */
const drainWebhook = async (webhookKey: string, knock: boolean): Promise<{ waitFor: string } | null> => {
  let webhook: WebhookSettings | null | undefined;
  for (let sent = 0; sent < MAX_QUEUED_SENDS_PER_RUN;) {
    const [head, second] = await listWaitingForWebhook(webhookKey, 2);
    if (!head) return null;
    const data = head.data();
    const now = Date.now();
    const nextAttemptAt = data.nextAttemptAt.toMillis();
    // After a delivery the receiver is known to be up, so one that was parked
    // behind the last head goes now. The other runner may have parked it while
    // that head was on its way, and then nobody else wakes it for hours.
    if (nextAttemptAt > now && (sent === 0 || isTakenOrSoon(head, now))) {
      if (!knock || isTakenOrSoon(head, now)) return { waitFor: head.id };
      const knockAt = data.updatedAt.toMillis() + KNOCK_AGAIN_MS;
      if (knockAt > now) {
        if (knockAt < nextAttemptAt) await parkAlert(head, knockAt);
        return { waitFor: head.id };
      }
    }

    if (webhook === undefined) webhook = await currentWebhook(data.webhook);
    if (!webhook) {
      await clearWaitingForWebhook(webhookKey);
      return null;
    }

    if (data.expireAt.toMillis() <= now) {
      await removeAlerts([head.id], second);
      continue;
    }

    const outcome = await sendClaimedAlert(head, webhook, second);
    if (outcome === 'lost') return { waitFor: head.id };
    if (outcome === 'failed') {
      // Given up: the one behind it is the head now.
      const [waitFor] = await listWaitingForWebhook(webhookKey, 1);
      return waitFor ? { waitFor: waitFor.id } : null;
    }
    if (outcome === 'stopped' || (outcome === 'suspect' && (await sendPastHead(webhookKey, head, webhook)) === 'stopped')) {
      await clearWaitingForWebhook(webhookKey);
      return null;
    }
    if (outcome === 'suspect') return { waitFor: head.id };
    // One write per run, not per alert.
    if (outcome === 'sent' && sent === 0) await updateWebhookHealthSuccess(webhook);
    sent += 1;
  }
  return null;
};

/** An alert queued by the code from before 2027. It knows no order, so it goes on its own. */
const sendLegacyAlert = async (doc: QueuedWebhookAlert): Promise<void> => {
  const webhook = await currentWebhook(doc.data().webhook);
  if (!webhook) return removeAlerts([doc.id]);
  if ((await sendClaimedAlert(doc, webhook)) === 'sent') await updateWebhookHealthSuccess(webhook);
};

let isDrainingWebhookRetries = false;
let lastWebhookRetryDrain = 0;

const drainWebhookRetryQueue = async (): Promise<void> => {
  const start = Date.now();
  if (isDrainingWebhookRetries || start - lastWebhookRetryDrain < WEBHOOK_RETRY_DRAIN_INTERVAL_MS) {
    return;
  }
  isDrainingWebhookRetries = true;
  lastWebhookRetryDrain = start;

  try {
    // One broken receiver can have many alerts due at once. Parking them costs
    // no request, so go on to the next page for the other customers' alerts.
    const drained = new Map<string, { waitFor: string } | null>();
    const legacySeen = new Set<string>();
    for (let page = 0; page < MAX_DUE_PAGES; page++) {
      const due = await listDueAlerts(Date.now(), WEBHOOK_RETRY_BATCH_SIZE);
      const keyOf = (doc: QueuedWebhookAlert) => doc.data().webhookKey;
      const keys = [...new Set(due.map(keyOf))].filter((key): key is string => !!key && !drained.has(key));
      const legacy = due.filter((doc) => !keyOf(doc) && !legacySeen.has(doc.id));
      legacy.forEach((doc) => legacySeen.add(doc.id));

      const results = await Promise.allSettled([
        ...keys.map(async (key) => {
          drained.set(key, null);
          const now = Date.now();
          const knock = due.some((doc) => keyOf(doc) === key && isFreshAlert(doc.data().attempt, doc.data().createdAt.toMillis(), now));
          drained.set(key, await drainWebhook(key, knock));
        }),
        ...legacy.map(sendLegacyAlert),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') logger.error('Error sending queued webhook alerts', result.reason);
      }

      const parked = await Promise.all(due.map((doc) => {
        const wait = drained.get(keyOf(doc) ?? '');
        return wait && wait.waitFor !== doc.id ? parkAlert(doc, Date.now() + PARK_MS) : false;
      }));
      if (due.length < WEBHOOK_RETRY_BATCH_SIZE) break;
      if (keys.length === 0 && legacy.length === 0 && !parked.includes(true)) break;
    }
  } catch (error) {
    logger.error('Error draining webhook retry queue', error);
  } finally {
    isDrainingWebhookRetries = false;
  }
};
// QA: drain once per run (not per alert) and verify queued retries still deliver.
// Expose draining so callers can run it once per execution instead of per alert.
export const drainQueuedWebhookRetries = async (): Promise<void> => drainWebhookRetryQueue();

// ============================================================================
// WEBHOOK DISPATCH ORCHESTRATION
// ============================================================================

export const dispatchWebhooks = async (
  webhooks: WebhookSettings[],
  sendFn: WebhookSendFn,
  context: WebhookDispatchContext
): Promise<{ sent: number; queued: number; skipped: number }> => {
  const stats = { sent: 0, queued: 0, skipped: 0 };
  if (!webhooks.length) {
    return stats;
  }

  for (let i = 0; i < webhooks.length; i += MAX_PARALLEL_NOTIFICATIONS) {
    const batch = webhooks.slice(i, i + MAX_PARALLEL_NOTIFICATIONS);
    await Promise.all(
      batch.map(async webhook => {
        const outcome = await sendWebhookWithGuards(
          webhook,
          sendFn,
          { ...context, deliveryId: createWebhookDeliveryId(webhook, context.website, context.eventType) }
        );
        if (outcome === 'sent') {
          stats.sent += 1;
        } else if (outcome === 'queued') {
          stats.queued += 1;
        } else {
          stats.skipped += 1;
        }
      })
    );

    if (i + MAX_PARALLEL_NOTIFICATIONS < webhooks.length) {
      await sleep(WEBHOOK_BATCH_DELAY_MS);
    }
  }

  return stats;
};

const sendWebhookWithGuards = async (
  webhook: WebhookSettings,
  sendFn: WebhookSendFn,
  context: WebhookAttemptContext
): Promise<'sent' | 'skipped' | 'queued'> => {
  // Circuit breaker: skip webhooks already marked as permanently failed
  if (webhook.lastDeliveryStatus === 'permanent_failure') {
    logger.warn(
      `Skipping webhook ${webhook.id} (${context.eventType}): marked as permanent_failure`
    );
    emitAlertMetric('webhook_circuit_breaker_skipped', {
      eventType: context.eventType,
      webhookId: webhook.id,
    });
    return 'skipped';
  }

  const occurredAt = Date.now();
  const trackerKey = getWebhookTrackerKey(webhook);
  const waiting = await waitingForSameCheck(webhook, context);

  /** Join the queue without a send. */
  const waitInLine = async (waitMs: number): Promise<'queued' | 'skipped'> => {
    logger.info(`Webhook alert queued for ${trackerKey} (${context.eventType}), next try in ${waitMs}ms`);
    emitAlertMetric('webhook_deferred', { key: trackerKey, eventType: context.eventType });
    const queued = await queueWebhookAlert(webhook, context, waiting, { occurredAt, notBefore: Date.now() + waitMs });
    return queued ? 'queued' : 'skipped';
  };

  // An earlier alert about this check has not arrived yet: an UP must not
  // overtake its DOWN.
  if (waiting.length > 0) return waitInLine(0);
  // The receiver just failed. Leave it alone for a moment, and keep the alert.
  const backoff = webhookBackoffRemaining(webhookFailureTracker, trackerKey);
  if (backoff > 0) return waitInLine(backoff);

  const wasDown = webhookFailureTracker.has(trackerKey) || webhook.lastDeliveryStatus === 'failed';
  // Serialize sends to the same URL to avoid rate limiting (e.g. Discord 429s)
  const result = await withUrlLock(webhook.url, async (): Promise<{ backoff: number } | { error?: unknown }> => {
    // The send before this one may have failed while this one stood in line.
    const wait = webhookBackoffRemaining(webhookFailureTracker, trackerKey);
    if (wait > 0) return { backoff: wait };
    try {
      await sendFn(webhook);
      markDeliverySuccess(webhookFailureTracker, trackerKey);
      return {};
    } catch (error) {
      // A 4xx is an answer, not an outage: it holds no later alert back.
      if (!isNonRetryableError(error)) recordDeliveryFailure(webhookFailureTracker, trackerKey, error);
      return { error: error ?? new Error('unknown error') };
    } finally {
      await sleep(PER_URL_SEND_DELAY_MS);
    }
  });

  if ('backoff' in result) return waitInLine(result.backoff);

  if (result.error === undefined) {
    emitAlertMetric('webhook_sent', { key: trackerKey, eventType: context.eventType });
    await updateWebhookHealthSuccess(webhook);
    if (wasDown) await wakeWaitingAlerts(trackerKey);
    return 'sent';
  }

  const error = result.error;
  logger.error(`Failed to send webhook ${trackerKey} for ${context.website.name}`, error);

  if (isPermanentWebhookError(error)) {
    emitAlertMetric('webhook_permanent_failure', { key: trackerKey, eventType: context.eventType });
    await stopWebhook(webhook, error, 'invalid');
    return 'skipped';
  }

  emitAlertMetric('webhook_failed', { key: trackerKey, eventType: context.eventType });
  await updateWebhookHealthFailure(webhook, error, false);

  // 400 and 405: the receiver refuses this message, and would refuse it again.
  if (isNonRetryableError(error)) {
    emitAlertMetric('webhook_not_retryable', {
      deliveryId: context.deliveryId,
      eventType: context.eventType,
      channel: context.channel,
      httpStatus: extractHttpStatus(error),
    });
    return 'skipped';
  }

  const notBefore = Date.now() + webhookRetryDelay(0, WEBHOOK_RETRY_FOR_MS);
  return (await queueWebhookAlert(webhook, context, waiting, { occurredAt, notBefore }, error)) ? 'queued' : 'skipped';
};

// Normalize a stored status value (online/offline/UP/DOWN/REDIRECT/…) to the
// UP/DOWN vocabulary used in alert titles. Returns null for unknown/empty so we
// don't render a meaningless "Previous Status: unknown" line.
function formatPreviousStatusLabel(previousStatus?: string | null): string | null {
  const v = (previousStatus ?? '').trim().toLowerCase();
  if (!v || v === 'unknown') return null;
  if (v === 'online' || v === 'up' || v === 'redirect') return 'UP';
  if (v === 'offline' || v === 'down' || v === 'reachable_with_error') return 'DOWN';
  return previousStatus as string;
}

// ============================================================================
// SEND PUSHOVER NOTIFICATION (shared by status and SSL paths)
// ============================================================================

// Pushover uses application/x-www-form-urlencoded — not JSON. Custom headers
// from `webhook.headers` are merged in case the user wants extra observability
// headers, but the signing secret is intentionally NOT applied: Pushover is a
// trusted third-party API endpoint, not a user-controlled receiver that would
// verify HMAC.
async function sendPushoverNotification(
  webhook: WebhookSettings,
  credentials: PushoverCredentials,
  title: string,
  message: string,
  priority: PushoverPriority,
  linkUrl?: string,
  linkTitle?: string,
  occurredAt: number = Date.now(),
): Promise<void> {
  const body = buildPushoverFormBody({
    credentials,
    title,
    message,
    priority,
    url: linkUrl,
    urlTitle: linkUrl ? (linkTitle ?? 'Open in browser') : undefined,
    timestampSec: Math.floor(occurredAt / 1000),
  });

  // Spread user-supplied headers FIRST so we can pin Content-Type after them —
  // Pushover only accepts application/x-www-form-urlencoded and a stray
  // override in the Advanced panel would break every notification.
  const headers: Record<string, string> = {
    ...webhook.headers,
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'Exit1-Website-Monitor/1.0',
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(PUSHOVER_API_URL, {
      method: 'POST',
      headers,
      body: body.toString(),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const responseBody = await response.text();

    if (!response.ok) {
      // Pushover returns 4xx with {"status":0,"errors":[...]} on bad creds/params,
      // 429 on monthly quota exhausted, 5xx on server issues. The generic HTTP error
      // here flows through the existing isNonRetryableError / isRateLimitError logic.
      throw new Error(`HTTP ${response.status}: ${responseBody || response.statusText}`);
    }
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

// ============================================================================
// POST (shared by every JSON webhook)
// ============================================================================

/** Signs the body when the webhook has a secret. Throws `HTTP <status>: <body>` on a refusal. */
export async function postWebhook(webhook: WebhookSettings, requestUrl: string, payload: unknown): Promise<void> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Exit1-Website-Monitor/1.0',
    ...webhook.headers,
  };

  if (webhook.secret) {
    const crypto = await import('crypto');
    const signature = crypto
      .createHmac('sha256', webhook.secret)
      .update(JSON.stringify(payload))
      .digest('hex');
    headers['X-Exit1-Signature'] = `sha256=${signature}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await guardedFetch(requestUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    // Consume response body to release the connection back to the pool
    const body = await response.text();

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${body || response.statusText}`);
    }

  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

// ============================================================================
// SEND WEBHOOK (status alerts)
// ============================================================================

export async function sendWebhook(
  webhook: WebhookSettings,
  website: Website,
  eventType: WebhookEvent,
  previousStatus: string,
  /** When it happened. A retried alert says so, and not when it was sent. */
  occurredAt: number = Date.now()
): Promise<void> {
  // No bare `object` member here: it silently accepted anything and let the
  // WebhookPayload branch drift out of sync with types.ts (`error` vs `lastError`).
  // Provider-specific bodies get their own named type instead.
  let payload: WebhookPayload | ProviderWebhookBody;
  let requestUrl = webhook.url;

  const isSlack = webhook.webhookType === 'slack' || webhook.webhookType === 'pumble' || webhook.url.includes('hooks.slack.com') || webhook.url.includes('api.pumble.com') || webhook.url.includes('hooks.pumble.com');
  const isDiscord = webhook.webhookType === 'discord' || webhook.url.includes('discord.com') || webhook.url.includes('discordapp.com');
  const isTeams = webhook.webhookType === 'teams' || isTeamsUrl(webhook.url);
  const isPagerDuty = webhook.webhookType === 'pagerduty';
  const isOpsgenie = webhook.webhookType === 'opsgenie';
  const isPushover = webhook.webhookType === 'pushover';
  const isTelegram = webhook.webhookType === 'telegram';

  // Optional response time (informational only)
  const responseTimeMessage = website.responseTime ? `Response Time: ${website.responseTime}ms` : '';
  const isProtocolCheckWh = website.type === 'ping' || website.type === 'websocket';
  // Status code is meaningless for ping/websocket checks — skip it to avoid misleading labels
  const statusCodeMessage = isProtocolCheckWh ? null : formatStatusCode(website.lastStatusCode);
  // Error reason and target IP — especially useful for ping check diagnostics
  const errorMessage = (website.lastError && eventType === 'website_down') ? website.lastError : '';
  const targetIpMessage = website.targetIp ? `Target IP: ${website.targetIp}` : '';
  const late = lateNote(occurredAt, website.timezone);

  // Pushover uses a form-encoded body to a fixed endpoint, and Telegram goes
  // through our bot, so both short-circuit the JSON.stringify pipeline below.
  // They share the title and detail lines.
  if (isPushover || isTelegram) {
    const credentials = isPushover ? extractPushoverCredentials(webhook.url) : null;
    if (isPushover && !credentials) {
      throw new Error('Pushover webhook URL is missing token or user key');
    }
    // Mirror the emoji convention used in the Slack/Discord/Teams messages so
    // the Pushover subject is scannable at a glance (alarm/tick/warning).
    const emoji = eventType === 'website_down' ? '🚨' :
                  eventType === 'website_up' ? '✅' :
                  eventType === 'ssl_error' ? '🔒' :
                  eventType === 'ssl_warning' ? '⚠️' : '⚠️';
    const statusText = eventType === 'website_down' ? 'DOWN' :
                      eventType === 'website_up' ? 'UP' :
                      eventType === 'website_error' ? 'ERROR' :
                      eventType === 'ssl_error' ? 'SSL ERROR' :
                      eventType === 'ssl_warning' ? 'SSL WARNING' : 'ALERT';
    const title = `${emoji} ${website.name} is ${statusText}`;
    const lines: string[] = [`URL: ${website.url}`];
    if (responseTimeMessage) lines.push(responseTimeMessage);
    if (statusCodeMessage) lines.push(`Status Code: ${statusCodeMessage}`);
    if (errorMessage) lines.push(`Error: ${errorMessage}`);
    if (targetIpMessage) lines.push(targetIpMessage);
    if (late) lines.push(late);
    // Previous state, matching the email body. Normalize to the same UP/DOWN
    // vocabulary as the title so "online"/"offline" don't read inconsistently.
    const prevStatus = formatPreviousStatusLabel(previousStatus);
    if (prevStatus) lines.push(`Previous Status: ${prevStatus}`);
    // The supplementary link goes to the in-app incident, not website.url:
    // ping/tcp/udp/websocket checks have non-HTTP urls (e.g. ping://host) that a
    // phone can't open, and HTTP urls are already clickable in the body anyway.
    const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
    const incidentUrl = `${baseUrl}/logs?check=${encodeURIComponent(website.id)}`;
    if (!credentials) {
      if (!(await isTelegramChatLinked(webhook.userId, webhook.url))) {
        // A failed delivery, not a silent skip: the caller records lastError
        // on the webhook so the owner sees why nothing arrived.
        emitAlertMetric('telegram_unlinked_chat_skipped', { webhookId: webhook.id, userId: webhook.userId });
        throw new Error(TELEGRAM_UNLINKED_ERROR);
      }
      await sendTelegramAlert(webhook.url, title, lines, { url: incidentUrl, label: 'Go to incident' });
      return;
    }
    const priority = mapEventToPushoverPriority(eventType, credentials.priority ?? 0, website.severity);
    await sendPushoverNotification(webhook, credentials, title, lines.join('\n'), priority, incidentUrl, 'Go to Incident', occurredAt);
    return;
  }

  if (isPagerDuty) {
    const routingKey = extractPagerDutyRoutingKey(webhook.url);
    if (!routingKey) {
      throw new Error('PagerDuty webhook URL is missing the routing_key query parameter');
    }
    const { action, severity } = mapEventToPagerDuty(eventType);
    const statusText = eventType === 'website_down' ? 'DOWN'
      : eventType === 'website_up' ? 'UP'
      : eventType === 'website_error' ? 'ERROR'
      : 'ALERT';
    const summary = `${website.name} is ${statusText}`;
    const details: Record<string, unknown> = {
      url: website.url,
      previous_status: previousStatus,
      check_type: website.type || 'website',
    };
    if (website.responseTime !== undefined) details.response_time_ms = website.responseTime;
    if (statusCodeMessage) details.status_code = statusCodeMessage;
    if (errorMessage) details.error = errorMessage;
    if (website.targetIp) details.target_ip = website.targetIp;
    if (late) details.note = late;

    payload = buildPagerDutyEnvelope({
      routingKey,
      eventAction: action,
      dedupKey: getIncidentDedupKey(website.id, eventType),
      summary,
      severity,
      source: website.url,
      timestamp: occurredAt,
      customDetails: details,
      links: [{ href: website.url, text: website.name }],
    });
    requestUrl = PAGERDUTY_EVENTS_URL;
  } else if (isOpsgenie) {
    const { priority, isResolve } = mapEventToOpsgenie(eventType);
    const statusText = eventType === 'website_down' ? 'DOWN'
      : eventType === 'website_up' ? 'UP'
      : eventType === 'website_error' ? 'ERROR'
      : 'ALERT';
    const descriptionLines: string[] = [`URL: ${website.url}`];
    if (responseTimeMessage) descriptionLines.push(responseTimeMessage);
    if (statusCodeMessage) descriptionLines.push(`Status Code: ${statusCodeMessage}`);
    if (errorMessage) descriptionLines.push(`Error: ${errorMessage}`);
    if (targetIpMessage) descriptionLines.push(targetIpMessage);
    if (late) descriptionLines.push(late);

    const details: Record<string, string> = { url: website.url, previous_status: previousStatus };
    if (website.responseTime !== undefined) details.response_time_ms = String(website.responseTime);
    if (statusCodeMessage) details.status_code = statusCodeMessage;
    if (errorMessage) details.error = errorMessage;
    if (website.targetIp) details.target_ip = website.targetIp;

    const delivery = buildOpsgenieDelivery({
      baseUrl: webhook.url,
      message: `${website.name} is ${statusText}`,
      alias: getIncidentDedupKey(website.id, eventType),
      description: descriptionLines.join('\n'),
      priority,
      source: 'exit1.dev',
      tags: ['exit1', 'uptime', statusText.toLowerCase()],
      details,
      isResolve,
    });
    payload = delivery.body;
    requestUrl = delivery.url;
  } else if (isSlack) {
    const emoji = eventType === 'website_down' ? '🚨' :
                  eventType === 'website_up' ? '✅' :
                  eventType === 'ssl_error' ? '🔒' :
                  eventType === 'ssl_warning' ? '⚠️' : '⚠️';

    const statusText = eventType === 'website_down' ? 'DOWN' :
                      eventType === 'website_up' ? 'UP' :
                      eventType === 'ssl_error' ? 'SSL ERROR' :
                      eventType === 'ssl_warning' ? 'SSL WARNING' : 'ALERT';

    let message = `${emoji} *${escapeSlack(website.name)}* is ${statusText}\nURL: ${escapeSlack(website.url)}\nTime: ${formatDateForCheck(new Date(occurredAt), website.timezone)}`;

    if (responseTimeMessage) {
      message += `\n${escapeSlack(responseTimeMessage)}`;
    }
    if (statusCodeMessage) {
      message += `\nStatus Code: ${statusCodeMessage}`;
    }
    if (errorMessage) {
      message += `\nError: ${escapeSlack(errorMessage)}`;
    }
    if (targetIpMessage) {
      message += `\n${escapeSlack(targetIpMessage)}`;
    }
    if (late) message += `\n${late}`;

    payload = { text: message };
  } else if (isDiscord) {
    const emoji = eventType === 'website_down' ? '🚨' :
                  eventType === 'website_up' ? '✅' :
                  eventType === 'ssl_error' ? '🔒' :
                  eventType === 'ssl_warning' ? '⚠️' : '⚠️';

    const statusText = eventType === 'website_down' ? 'DOWN' :
                      eventType === 'website_up' ? 'UP' :
                      eventType === 'ssl_error' ? 'SSL ERROR' :
                      eventType === 'ssl_warning' ? 'SSL WARNING' : 'ALERT';

    let message = `${emoji} **${website.name}** is ${statusText}\nURL: ${website.url}\nTime: ${formatDateForCheck(new Date(occurredAt), website.timezone)}`;

    if (responseTimeMessage) {
      message += `\n**${responseTimeMessage}**`;
    }
    if (statusCodeMessage) {
      message += `\n**Status Code: ${statusCodeMessage}**`;
    }
    if (errorMessage) {
      message += `\n**Error: ${errorMessage}**`;
    }
    if (targetIpMessage) {
      message += `\n${targetIpMessage}`;
    }
    if (late) message += `\n${late}`;

    payload = { content: message, allowed_mentions: DISCORD_NO_MENTIONS };
  } else if (isTeams) {
    const emoji = eventType === 'website_down' ? '🚨' :
                  eventType === 'website_up' ? '✅' :
                  eventType === 'ssl_error' ? '🔒' :
                  eventType === 'ssl_warning' ? '⚠️' : '⚠️';

    const statusText = eventType === 'website_down' ? 'DOWN' :
                      eventType === 'website_up' ? 'UP' :
                      eventType === 'ssl_error' ? 'SSL ERROR' :
                      eventType === 'ssl_warning' ? 'SSL WARNING' : 'ALERT';

    const summaryText = `${emoji} ${website.name} is ${statusText}`;
    const containerStyle = (eventType === 'website_down') ? 'attention' :
                           (eventType === 'website_up') ? 'good' : 'warning';

    const cardBody: object[] = [
      {
        type: "Container",
        style: containerStyle,
        items: [
          {
            type: "TextBlock",
            text: summaryText,
            weight: "Bolder",
            size: "Medium",
            wrap: true,
          },
        ],
      },
      {
        type: "FactSet",
        facts: [
          { title: "URL", value: website.url },
          { title: "Time", value: formatDateForCheck(new Date(occurredAt), website.timezone) },
          ...(responseTimeMessage ? [{ title: "Response Time", value: `${website.responseTime}ms` }] : []),
          ...(statusCodeMessage ? [{ title: "Status Code", value: statusCodeMessage }] : []),
          ...(errorMessage ? [{ title: "Error", value: errorMessage }] : []),
          ...(targetIpMessage ? [{ title: "Target IP", value: website.targetIp! }] : []),
          ...(late ? [{ title: "Note", value: late }] : []),
        ],
      },
    ];

    payload = {
      type: "message",
      summary: summaryText,
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body: cardBody,
        },
      }],
    };
  } else {
    const emoji = eventType === 'website_down' ? '🚨' :
                  eventType === 'website_up' ? '✅' :
                  eventType === 'ssl_error' ? '🔒' :
                  eventType === 'ssl_warning' ? '⚠️' : '⚠️';
    const statusText = eventType === 'website_down' ? 'DOWN' :
                      eventType === 'website_up' ? 'UP' :
                      eventType === 'ssl_error' ? 'SSL ERROR' :
                      eventType === 'ssl_warning' ? 'SSL WARNING' : 'ALERT';

    payload = {
      event: eventType,
      summary: `${emoji} ${website.name} is ${statusText}`,
      timestamp: occurredAt,
      website: {
        id: website.id,
        name: website.name,
        url: website.url,
        type: website.type || 'website',
        status: website.status || 'unknown',
        responseTime: website.responseTime,
        responseTimeLimit: website.responseTimeLimit,
        responseTimeExceeded: typeof website.responseTimeLimit === 'number' && website.responseTimeLimit > 0 && typeof website.responseTime === 'number' && website.responseTime > website.responseTimeLimit,
        lastStatusCode: website.lastStatusCode,
        statusCodeInfo: statusCodeMessage || undefined,
        error: errorMessage || undefined,
        targetIp: website.targetIp || undefined,
      },
      previousStatus,
      userId: website.userId,
    };
  }

  await postWebhook(webhook, requestUrl, payload);
}

// ============================================================================
// SEND SSL WEBHOOK
// ============================================================================

export async function sendSSLWebhook(
  webhook: WebhookSettings,
  website: Website,
  eventType: WebhookEvent,
  sslCertificate: SSLCertificateData,
  occurredAt: number = Date.now()
): Promise<void> {
  const isSlack = webhook.webhookType === 'slack' || webhook.webhookType === 'pumble' || webhook.url.includes('hooks.slack.com') || webhook.url.includes('api.pumble.com') || webhook.url.includes('hooks.pumble.com');
  const isDiscord = webhook.webhookType === 'discord' || webhook.url.includes('discord.com') || webhook.url.includes('discordapp.com');
  const isTeams = webhook.webhookType === 'teams' || isTeamsUrl(webhook.url);
  const isPagerDuty = webhook.webhookType === 'pagerduty';
  const isOpsgenie = webhook.webhookType === 'opsgenie';
  const isPushover = webhook.webhookType === 'pushover';
  const isTelegram = webhook.webhookType === 'telegram';

  const late = lateNote(occurredAt, website.timezone);

  // Pushover (form-encoded, fixed endpoint) and Telegram (our bot) short-circuit.
  if (isPushover || isTelegram) {
    const credentials = isPushover ? extractPushoverCredentials(webhook.url) : null;
    if (isPushover && !credentials) {
      throw new Error('Pushover webhook URL is missing token or user key');
    }
    const emoji = eventType === 'ssl_error' ? '🔒' : '⚠️';
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const title = `${emoji} ${website.name}: ${statusText}`;
    const lines: string[] = [`URL: ${website.url}`];
    if (sslCertificate.error) lines.push(`Error: ${sslCertificate.error}`);
    if (sslCertificate.daysUntilExpiry !== undefined) lines.push(`Expires in: ${sslCertificate.daysUntilExpiry} days`);
    if (sslCertificate.issuer) lines.push(`Issuer: ${sslCertificate.issuer}`);
    if (late) lines.push(late);
    const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
    const incidentUrl = `${baseUrl}/logs?check=${encodeURIComponent(website.id)}`;
    if (!credentials) {
      if (!(await isTelegramChatLinked(webhook.userId, webhook.url))) {
        // A failed delivery, not a silent skip: the caller records lastError
        // on the webhook so the owner sees why nothing arrived.
        emitAlertMetric('telegram_unlinked_chat_skipped', { webhookId: webhook.id, userId: webhook.userId });
        throw new Error(TELEGRAM_UNLINKED_ERROR);
      }
      await sendTelegramAlert(webhook.url, title, lines, { url: incidentUrl, label: 'Go to incident' });
      return;
    }
    const priority = mapEventToPushoverPriority(eventType, credentials.priority ?? 0, website.severity);
    await sendPushoverNotification(webhook, credentials, title, lines.join('\n'), priority, incidentUrl, 'Go to Incident', occurredAt);
    return;
  }

  // No bare `object` member here: it silently accepted anything and let the
  // WebhookPayload branch drift out of sync with types.ts (`error` vs `lastError`).
  // Provider-specific bodies get their own named type instead.
  let payload: WebhookPayload | ProviderWebhookBody;
  let requestUrl = webhook.url;

  if (isPagerDuty) {
    const routingKey = extractPagerDutyRoutingKey(webhook.url);
    if (!routingKey) {
      throw new Error('PagerDuty webhook URL is missing the routing_key query parameter');
    }
    const { action, severity } = mapEventToPagerDuty(eventType);
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const details: Record<string, unknown> = { url: website.url };
    if (sslCertificate.error) details.error = sslCertificate.error;
    if (sslCertificate.daysUntilExpiry !== undefined) details.days_until_expiry = sslCertificate.daysUntilExpiry;
    if (sslCertificate.issuer) details.issuer = sslCertificate.issuer;
    if (sslCertificate.subject) details.subject = sslCertificate.subject;
    if (sslCertificate.validTo) details.valid_to = new Date(sslCertificate.validTo).toISOString();
    if (late) details.note = late;

    payload = buildPagerDutyEnvelope({
      routingKey,
      eventAction: action,
      dedupKey: getIncidentDedupKey(website.id, eventType),
      summary: `${website.name} — ${statusText}`,
      severity,
      source: website.url,
      timestamp: occurredAt,
      customDetails: details,
      links: [{ href: website.url, text: website.name }],
    });
    requestUrl = PAGERDUTY_EVENTS_URL;
  } else if (isOpsgenie) {
    const { priority, isResolve } = mapEventToOpsgenie(eventType);
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const descriptionLines = [`URL: ${website.url}`];
    if (sslCertificate.error) descriptionLines.push(`Error: ${sslCertificate.error}`);
    if (sslCertificate.daysUntilExpiry !== undefined) descriptionLines.push(`Expires in: ${sslCertificate.daysUntilExpiry} days`);
    if (sslCertificate.issuer) descriptionLines.push(`Issuer: ${sslCertificate.issuer}`);
    if (late) descriptionLines.push(late);

    const details: Record<string, string> = { url: website.url };
    if (sslCertificate.error) details.error = sslCertificate.error;
    if (sslCertificate.daysUntilExpiry !== undefined) details.days_until_expiry = String(sslCertificate.daysUntilExpiry);
    if (sslCertificate.issuer) details.issuer = sslCertificate.issuer;

    const delivery = buildOpsgenieDelivery({
      baseUrl: webhook.url,
      message: `${website.name} — ${statusText}`,
      alias: getIncidentDedupKey(website.id, eventType),
      description: descriptionLines.join('\n'),
      priority,
      source: 'exit1.dev',
      tags: ['exit1', 'ssl'],
      details,
      isResolve,
    });
    payload = delivery.body;
    requestUrl = delivery.url;
  } else if (isSlack) {
    const emoji = eventType === 'ssl_error' ? '🔒' : '⚠️';
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const errorMsg = sslCertificate.error ? `\nError: ${escapeSlack(sslCertificate.error)}` : '';
    const expiryMsg = sslCertificate.daysUntilExpiry !== undefined ? `\nExpires in: ${sslCertificate.daysUntilExpiry} days` : '';

    payload = {
      text: `${emoji} *${escapeSlack(website.name)}* - ${statusText}\nURL: ${escapeSlack(website.url)}\nTime: ${formatDateForCheck(new Date(occurredAt), website.timezone)}${errorMsg}${expiryMsg}${late ? `\n${late}` : ''}`
    };
  } else if (isDiscord) {
    const emoji = eventType === 'ssl_error' ? '🔒' : '⚠️';
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const errorMsg = sslCertificate.error ? `\nError: ${sslCertificate.error}` : '';
    const expiryMsg = sslCertificate.daysUntilExpiry !== undefined ? `\nExpires in: ${sslCertificate.daysUntilExpiry} days` : '';

    payload = {
      content: `${emoji} **${website.name}** - ${statusText}\nURL: ${website.url}\nTime: ${formatDateForCheck(new Date(occurredAt), website.timezone)}${errorMsg}${expiryMsg}${late ? `\n${late}` : ''}`,
      allowed_mentions: DISCORD_NO_MENTIONS,
    };
  } else if (isTeams) {
    const emoji = eventType === 'ssl_error' ? '🔒' : '⚠️';
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';
    const summaryText = `${emoji} ${website.name} - ${statusText}`;
    const containerStyle = eventType === 'ssl_error' ? 'attention' : 'warning';

    const facts: { title: string; value: string }[] = [
      { title: "URL", value: website.url },
      { title: "Time", value: formatDateForCheck(new Date(occurredAt), website.timezone) },
    ];
    if (sslCertificate.error) {
      facts.push({ title: "Error", value: sslCertificate.error });
    }
    if (sslCertificate.daysUntilExpiry !== undefined) {
      facts.push({ title: "Expires in", value: `${sslCertificate.daysUntilExpiry} days` });
    }
    if (late) facts.push({ title: "Note", value: late });

    payload = {
      type: "message",
      summary: summaryText,
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body: [
            {
              type: "Container",
              style: containerStyle,
              items: [
                {
                  type: "TextBlock",
                  text: summaryText,
                  weight: "Bolder",
                  size: "Medium",
                  wrap: true,
                },
              ],
            },
            {
              type: "FactSet",
              facts,
            },
          ],
        },
      }],
    };
  } else {
    const emoji = eventType === 'ssl_error' ? '🔒' : '⚠️';
    const statusText = eventType === 'ssl_error' ? 'SSL ERROR' : 'SSL WARNING';

    payload = {
      event: eventType,
      summary: `${emoji} ${website.name} - ${statusText}`,
      timestamp: occurredAt,
      website: {
        id: website.id,
        name: website.name,
        url: website.url,
        status: website.status || 'unknown',
        responseTime: website.responseTime,
        lastError: undefined,
        detailedStatus: website.detailedStatus,
        sslCertificate: {
          valid: sslCertificate.valid,
          issuer: sslCertificate.issuer,
          subject: sslCertificate.subject,
          validFrom: sslCertificate.validFrom,
          validTo: sslCertificate.validTo,
          daysUntilExpiry: sslCertificate.daysUntilExpiry,
          error: sslCertificate.error,
        },
      },
      userId: website.userId,
    };
  }

  await postWebhook(webhook, requestUrl, payload);
}

// ============================================================================
// TEST HOOKS (exported for testing)
// ============================================================================

// Expose createWebhookRetryRecord for test hooks
export { createWebhookRetryRecord };
