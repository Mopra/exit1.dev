import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FixedWindowRateLimiter } from "./rate-limit";
import * as logger from "firebase-functions/logger";
import { getUserEmailFromClerk, getUserTierLive } from "./init";
import { WebhookCheckFilter, WebhookSettings } from "./types";
import { addsDnsEvents, DNS_EVENTS_NEED_PAID_PLAN, isTeamsUrl, normalizeEventList } from "./webhook-events";
import { CONFIG } from "./config";
import { CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, RESEND_API_KEY, TELEGRAM_BOT_TOKEN } from "./env";
import {
  PAGERDUTY_EVENTS_URL,
  buildPagerDutyEnvelope,
  extractPagerDutyRoutingKey,
  buildOpsgenieDelivery,
} from "./alert-incident";
import {
  PUSHOVER_API_URL,
  buildPushoverFormBody,
  extractPushoverCredentials,
} from "./alert-pushover";
import { sendTelegramAlert } from "./alert-telegram";
import { assertTelegramChatLinked } from "./telegram-link";
import { triggerResendEvent } from "./resend-sync";
import { notifySettingsEdit } from "./check-helpers";
import { resolveAccountId } from "./team-access";
import { guardedFetch } from "./guarded-fetch";
import {
  addWebhook,
  deleteWebhookDoc,
  getWebhookById,
  listOwnedWebhookIds,
  listWebhooksForAccount,
  newWebhookBatch,
  updateWebhookFields,
} from "./webhooks-repo";

// Every refusal below is an HttpsError: a plain Error reaches the caller as a
// bare "internal", with no message the app can show.

/** The stored webhook, once it is known to exist and to belong to the account. One read. */
async function requireOwnedWebhook(id: unknown, accountId: string): Promise<WebhookSettings> {
  if (typeof id !== "string" || !id) {
    throw new HttpsError("invalid-argument", "Webhook ID required");
  }
  const row = await getWebhookById(id);
  if (!row) {
    throw new HttpsError("not-found", "Webhook not found");
  }
  if (row.data?.userId !== accountId) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }
  return row.data;
}

// Callable function to save webhook settings
export const saveWebhookSettings = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, RESEND_API_KEY],
}, async (request) => {
  const { url, name, events, secret, headers, webhookType, checkFilter } = request.data || {};
  const uid = await resolveAccountId(request, "write");

  // Validate webhook URL
  try {
    new URL(url);
  } catch {
    throw new HttpsError("invalid-argument", "Invalid webhook URL");
  }
  if (webhookType === 'telegram') await assertTelegramChatLinked(uid, url);

  if (!name || !events || events.length === 0) {
    throw new HttpsError("invalid-argument", "Name and events are required");
  }

  const normalizedEvents = normalizeEventList(events);
  if (normalizedEvents.length === 0) {
    throw new HttpsError("invalid-argument", "At least one valid event is required");
  }

  const normalizedCheckFilter = normalizeCheckFilter(checkFilter);
  const checkFilterIds = normalizedCheckFilter.checkIds ?? [];
  const checkFilterFolders = normalizedCheckFilter.folderPaths ?? [];
  if (normalizedCheckFilter.mode === 'include' && checkFilterIds.length === 0 && checkFilterFolders.length === 0) {
    throw new HttpsError("invalid-argument", "At least one check or folder is required when targeting specific checks");
  }

  // Get user tier for webhook limit enforcement
  const userTier = await getUserTierLive(uid);
  const maxWebhooks = CONFIG.getMaxWebhooksForTier(userTier);
  if (userTier === 'free' && addsDnsEvents(normalizedEvents)) {
    throw new HttpsError("permission-denied", DNS_EVENTS_NEED_PAID_PLAN);
  }

  // Check user's current webhook count and duplicates in a single query
  // This reduces 2 Firestore reads to 1
  const userWebhooks = await listWebhooksForAccount(uid);
  if (userWebhooks.length >= maxWebhooks) {
    // Name the real next tier and its real cap rather than hardcoding one:
    // the cheapest upgrade differs by tier and moves whenever we reprice.
    const nextTier = CONFIG.nextTierWithMore(userTier, 'maxWebhooks');
    const upsell = nextTier
      ? `Upgrade to ${nextTier.name} for up to ${nextTier.max} webhooks.`
      : 'Please delete some webhooks before adding new ones.';
    throw new HttpsError("resource-exhausted", `You have reached the maximum of ${maxWebhooks} webhook${maxWebhooks === 1 ? '' : 's'} for your plan. ${upsell}`);
  }
  
  // Check for duplicate URL in the same query results
  const hasDuplicate = userWebhooks.some(row => row.data.url === url);
  if (hasDuplicate) {
    throw new HttpsError("already-exists", "Webhook URL already exists in your list");
  }

  const now = Date.now();
  const isFirstWebhook = userWebhooks.length === 0;
  const webhookId = await addWebhook({
    url,
    name,
    userId: uid,
    enabled: true,
    events: normalizedEvents,
    checkFilter: normalizedCheckFilter.mode === 'include' ? { mode: 'include', checkIds: checkFilterIds, folderPaths: checkFilterFolders } : { mode: 'all' },
    secret: secret || null,
    headers: headers || {},
    webhookType: webhookType || 'generic',
    createdAt: now,
    updatedAt: now,
  });

  // Fire Resend automation events. `user.webhook_created` fires every time;
  // `user.alert_connected` only on the user's first webhook, since it marks
  // the transition from "no alert channels" to "at least one connected".
  // Best-effort — Resend failures must not block the user's save.
  void fireResendWebhookEvents(uid, {
    webhookId,
    webhookType: webhookType || 'generic',
    name,
    isFirstWebhook,
  });

  await notifySettingsEdit(uid);
  return { id: webhookId };
});

async function fireResendWebhookEvents(
  uid: string,
  info: { webhookId: string; webhookType: string; name: string; isFirstWebhook: boolean },
): Promise<void> {
  const apiKey = (() => {
    try { return RESEND_API_KEY.value()?.trim(); }
    catch { return process.env.RESEND_API_KEY?.trim(); }
  })();
  if (!apiKey) return;

  const email = await getUserEmailFromClerk(uid).catch(() => null);
  if (!email) {
    logger.info("Skipped Resend webhook events — email not resolvable", { uid });
    return;
  }

  const eventData = {
    userId: uid,
    webhookId: info.webhookId,
    webhookType: info.webhookType,
    webhookName: info.name,
  };

  const created = await triggerResendEvent(apiKey, email, "user.webhook_created", eventData);
  if (!created.success) {
    logger.warn("Failed to trigger Resend user.webhook_created event", {
      uid, email, error: created.error,
    });
  }

  if (info.isFirstWebhook) {
    const connected = await triggerResendEvent(apiKey, email, "user.alert_connected", eventData);
    if (!connected.success) {
      logger.warn("Failed to trigger Resend user.alert_connected event", {
        uid, email, error: connected.error,
      });
    }
  }
}

// Callable function to update webhook settings
export const updateWebhookSettings = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const { id, url, name, events, enabled, secret, headers, webhookType, checkFilter } = request.data || {};
  const uid = await resolveAccountId(request, "write");

  const webhookData = await requireOwnedWebhook(id, uid);

  // Validate URL if provided
  if (url) {
    try {
      new URL(url);
    } catch {
      throw new HttpsError("invalid-argument", "Invalid webhook URL");
    }
  }
  if ((url || webhookType) && (webhookType ?? webhookData.webhookType) === 'telegram') {
    await assertTelegramChatLinked(uid, url || webhookData.url);
  }

  const updateData: Record<string, unknown> = {
    updatedAt: Date.now(),
  };

  // Saving (the app always sends the URL) starts a stopped webhook again
  if (url !== undefined && webhookData?.lastDeliveryStatus === 'permanent_failure') {
    updateData.lastDeliveryStatus = null;
    updateData.lastError = null;
    updateData.lastErrorAt = null;
    updateData.exhaustedRetryCount = 0;
    updateData.permanentFailureNotifiedAt = null;
  }

  if (url !== undefined) updateData.url = url;
  if (name !== undefined) updateData.name = name;
  if (events !== undefined) {
    const normalizedEvents = normalizeEventList(events);
    // Allow empty events only when webhook is being disabled
    if (normalizedEvents.length === 0 && enabled !== false) {
      throw new HttpsError("invalid-argument", "At least one valid event is required");
    }
    // The plan is only looked up when a DNS event is added. One that is already
    // there stays after a downgrade: it sends nothing without a DNS check.
    if (addsDnsEvents(normalizedEvents, normalizeEventList(webhookData.events)) && (await getUserTierLive(uid)) === 'free') {
      throw new HttpsError("permission-denied", DNS_EVENTS_NEED_PAID_PLAN);
    }
    updateData.events = normalizedEvents;
  }
  if (checkFilter !== undefined) {
    const normalizedCheckFilter = normalizeCheckFilter(checkFilter);
    const checkFilterIds = normalizedCheckFilter.checkIds ?? [];
    const checkFilterFolders = normalizedCheckFilter.folderPaths ?? [];
    if (normalizedCheckFilter.mode === 'include' && checkFilterIds.length === 0 && checkFilterFolders.length === 0) {
      throw new HttpsError("invalid-argument", "At least one check or folder is required when targeting specific checks");
    }
    updateData.checkFilter = normalizedCheckFilter.mode === 'include'
      ? { mode: 'include', checkIds: checkFilterIds, folderPaths: checkFilterFolders }
      : { mode: 'all' };
  }
  if (enabled !== undefined) updateData.enabled = enabled;
  if (secret !== undefined) updateData.secret = secret || null;
  if (headers !== undefined) updateData.headers = headers || {};
  if (webhookType !== undefined) updateData.webhookType = webhookType;

  await updateWebhookFields(id, updateData);
  await notifySettingsEdit(uid);
  return { success: true };
});

// Callable function to delete webhook
export const deleteWebhook = onCall(async (request) => {
  const { id } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  await requireOwnedWebhook(id, uid);

  await deleteWebhookDoc(id);
  await notifySettingsEdit(uid);
  return { success: true };
});

// Callable function to test webhook
const TEST_WEBHOOK_PER_MINUTE = 10;
const testWebhookLimiter = new FixedWindowRateLimiter({ windowMs: 60_000 });

export const testWebhook = onCall({ secrets: [TELEGRAM_BOT_TOKEN] }, async (request) => {
  const { id } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  const webhookData = await requireOwnedWebhook(id, uid);

  // Each test makes an outbound request from our servers to a URL the user
  // chose, so it is limited per account.
  const testDecision = testWebhookLimiter.consume(uid, TEST_WEBHOOK_PER_MINUTE);
  if (!testDecision.allowed) {
    throw new HttpsError(
      "resource-exhausted",
      `Too many test sends. Try again in ${testDecision.retryAfterSeconds ?? testDecision.resetAfterSeconds} seconds.`,
    );
  }

  // Create test payload - detect Slack, Discord, and Teams webhooks and send appropriate format
  const isSlackWebhook = webhookData.webhookType === 'slack' || webhookData.webhookType === 'pumble' || webhookData.url.includes('hooks.slack.com') || webhookData.url.includes('api.pumble.com') || webhookData.url.includes('hooks.pumble.com');
  const isDiscordWebhook = webhookData.webhookType === 'discord' || webhookData.url.includes('discord.com') || webhookData.url.includes('discordapp.com');
  const isTeamsWebhook = webhookData.webhookType === 'teams' || isTeamsUrl(webhookData.url);
  const isPagerDutyWebhook = webhookData.webhookType === 'pagerduty';
  const isOpsgenieWebhook = webhookData.webhookType === 'opsgenie';
  const isPushoverWebhook = webhookData.webhookType === 'pushover';

  if (webhookData.webhookType === 'telegram') {
    // The webhook doc may have been written straight to Firestore, past the
    // save callables, so the chat link is checked again before the bot speaks.
    await assertTelegramChatLinked(uid, webhookData.url);
    try {
      await sendTelegramAlert(webhookData.url, 'Exit1 test', ['Your Telegram integration is working. Real alerts will arrive here.']);
      return { success: true, status: 200, message: 'Test message sent. Check your Telegram chat.' };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMessage, message: `Failed to send test message: ${errorMessage}` };
    }
  }

  // Pushover needs a form-encoded body to a fixed endpoint, not the JSON
  // pipeline below — short-circuit with a dedicated fetch.
  if (isPushoverWebhook) {
    const credentials = extractPushoverCredentials(webhookData.url);
    if (!credentials) {
      return {
        success: false,
        message: "Pushover webhook is missing the token or user key. Edit the integration and re-enter both.",
        error: "missing_pushover_credentials",
      };
    }
    const body = buildPushoverFormBody({
      credentials,
      title: 'Exit1 Test',
      message: 'Your Pushover integration is working — this is a test notification from Exit1.',
      priority: credentials.priority ?? 0,
      url: 'https://app.exit1.dev/integrations',
      urlTitle: 'Open Exit1 integrations',
      timestampSec: Math.floor(Date.now() / 1000),
    });
    // Spread user headers first so Content-Type can't be overridden — Pushover
    // hard-requires application/x-www-form-urlencoded.
    const pushoverHeaders: Record<string, string> = {
      ...webhookData.headers,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Exit1-Website-Monitor/1.0 (Test)',
    };
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(PUSHOVER_API_URL, {
        method: 'POST',
        headers: pushoverHeaders,
        body: body.toString(),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const responseBody = await response.text();
      return {
        success: response.ok,
        status: response.status,
        statusText: response.statusText,
        message: response.ok
          ? 'Test notification sent — check your Pushover device.'
          : `HTTP ${response.status}: ${responseBody || response.statusText}`,
      };
    } catch (error) {
      clearTimeout(timeoutId);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        success: false,
        error: errorMessage,
        message: `Failed to send test notification: ${errorMessage}`,
      };
    }
  }

  let testPayload: object;
  let requestUrl = webhookData.url;
  if (isPagerDutyWebhook) {
    const routingKey = extractPagerDutyRoutingKey(webhookData.url);
    if (!routingKey) {
      return {
        success: false,
        message: "PagerDuty webhook URL is missing the routing_key query parameter.",
        error: "missing_routing_key",
      };
    }
    requestUrl = PAGERDUTY_EVENTS_URL;
    // Unique per click so repeated tests show as fresh incidents instead of dedup-merging
    const testKey = `exit1-test-${id}-${Date.now()}`;
    testPayload = buildPagerDutyEnvelope({
      routingKey,
      eventAction: 'trigger',
      dedupKey: testKey,
      summary: 'Exit1 test webhook — your PagerDuty integration is working',
      severity: 'info',
      source: 'exit1.dev',
      customDetails: { test: true, webhookId: id },
    });
  } else if (isOpsgenieWebhook) {
    const testAlias = `exit1-test-${id}-${Date.now()}`;
    const delivery = buildOpsgenieDelivery({
      baseUrl: webhookData.url,
      message: 'Exit1 test webhook',
      alias: testAlias,
      description: 'Your Opsgenie integration is working. This is a test alert from Exit1.',
      priority: 'P5',
      source: 'exit1.dev',
      tags: ['exit1', 'test'],
      details: { test: 'true', webhookId: id },
    });
    requestUrl = delivery.url;
    testPayload = delivery.body;
  } else if (isSlackWebhook) {
    // Send Slack-compatible payload
    testPayload = {
      text: "🔔 Exit1 Test Webhook - Your webhook is working correctly!"
    };
  } else if (isDiscordWebhook) {
    // Send Discord-compatible payload
    testPayload = {
      content: "🔔 **Exit1 Test Webhook** - Your webhook is working correctly!"
    };
  } else if (isTeamsWebhook) {
    // Send Microsoft Teams Adaptive Card payload
    testPayload = {
      type: "message",
      summary: "Exit1 Test Webhook",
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
              style: "good",
              items: [
                {
                  type: "TextBlock",
                  text: "✅ Exit1 Test Webhook",
                  weight: "Bolder",
                  size: "Medium",
                  wrap: true,
                },
              ],
            },
            {
              type: "TextBlock",
              text: "Your webhook is working correctly!",
              wrap: true,
            },
          ],
        },
      }],
    };
  } else {
    // Standard Exit1 webhook payload. MUST mirror the real uptime payload built in
    // alert-webhook.ts — a test that sends a different shape is worse than no test,
    // because integrators code against it and then break on the first real alert.
    // In particular the error field is `error`, NOT `lastError`.
    testPayload = {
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
      userId: uid,
      test: true,
    };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Exit1-Website-Monitor/1.0 (Test)',
    ...webhookData.headers,
  };

  // Add signature if secret is provided
  if (webhookData.secret) {
    const crypto = await import('crypto');
    const signature = crypto
      .createHmac('sha256', webhookData.secret)
      .update(JSON.stringify(testPayload))
      .digest('hex');
    headers['X-Exit1-Signature'] = `sha256=${signature}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await guardedFetch(requestUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(testPayload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    return {
      success: response.ok,
      status: response.status,
      statusText: response.statusText,
      message: response.ok ? 'Test webhook sent successfully!' : `HTTP ${response.status}: ${response.statusText}`
    };
  } catch (error) {
    clearTimeout(timeoutId);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return {
      success: false,
      error: errorMessage,
      message: `Failed to send test webhook: ${errorMessage}`
    };
  }
});

// Callable function to bulk delete webhooks (reduces N function calls to 1)
export const bulkDeleteWebhooks = onCall(async (request) => {
  const { ids } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new HttpsError("invalid-argument", "Webhook IDs array required");
  }

  // Limit batch size to prevent abuse
  const MAX_BATCH_SIZE = 10;
  const limitedIds = ids.slice(0, MAX_BATCH_SIZE);

  // Verify all webhooks exist and belong to user in a single query
  const FIRESTORE_IN_LIMIT = 10;
  const validIds: string[] = [];
  
  for (let i = 0; i < limitedIds.length; i += FIRESTORE_IN_LIMIT) {
    const chunk = limitedIds.slice(i, i + FIRESTORE_IN_LIMIT);
    const ownedIds = await listOwnedWebhookIds(uid, chunk);
    ownedIds.forEach(ownedId => {
      validIds.push(ownedId);
    });
  }

  if (validIds.length === 0) {
    throw new HttpsError("not-found", "No valid webhooks found to delete");
  }

  // Batch delete all valid webhooks
  const batch = newWebhookBatch();
  validIds.forEach(id => {
    deleteWebhookDoc(id, batch);
  });
  await batch.commit();

  await notifySettingsEdit(uid);
  return { success: true, deletedCount: validIds.length };
});

// Callable function to bulk update webhook status (reduces N function calls to 1)
export const bulkUpdateWebhookStatus = onCall(async (request) => {
  const { ids, enabled } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new HttpsError("invalid-argument", "Webhook IDs array required");
  }
  if (typeof enabled !== 'boolean') {
    throw new HttpsError("invalid-argument", "Enabled status (boolean) required");
  }

  // Limit batch size to prevent abuse
  const MAX_BATCH_SIZE = 10;
  const limitedIds = ids.slice(0, MAX_BATCH_SIZE);

  // Verify all webhooks exist and belong to user in a single query
  const FIRESTORE_IN_LIMIT = 10;
  const validIds: string[] = [];
  
  for (let i = 0; i < limitedIds.length; i += FIRESTORE_IN_LIMIT) {
    const chunk = limitedIds.slice(i, i + FIRESTORE_IN_LIMIT);
    const ownedIds = await listOwnedWebhookIds(uid, chunk);
    ownedIds.forEach(ownedId => {
      validIds.push(ownedId);
    });
  }

  if (validIds.length === 0) {
    throw new HttpsError("not-found", "No valid webhooks found to update");
  }

  // Batch update all valid webhooks
  const batch = newWebhookBatch();
  const now = Date.now();
  // Switching on starts a stopped webhook again, as the single switch does.
  const restart = enabled
    ? { lastDeliveryStatus: null, lastError: null, lastErrorAt: null, exhaustedRetryCount: 0, permanentFailureNotifiedAt: null }
    : {};
  validIds.forEach(id => {
    updateWebhookFields(id, {
      enabled,
      updatedAt: now,
      ...restart,
    }, batch);
  });
  await batch.commit();

  await notifySettingsEdit(uid);
  return { success: true, updatedCount: validIds.length };
});

function normalizeCheckFilter(value: unknown): WebhookCheckFilter {
  if (!value || typeof value !== 'object') {
    return { mode: 'all' };
  }

  const raw = value as { mode?: unknown; checkIds?: unknown; folderPaths?: unknown };
  const mode = raw.mode === 'include' ? 'include' : 'all';
  const rawIds = Array.isArray(raw.checkIds) ? raw.checkIds : [];
  const checkIds = Array.from(
    new Set(
      rawIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    )
  );

  const rawFolders = Array.isArray(raw.folderPaths) ? raw.folderPaths : [];
  const folderPaths = Array.from(
    new Set(
      rawFolders
        .filter((fp): fp is string => typeof fp === 'string')
        .map((fp) => fp.trim())
        .filter((fp) => fp.length > 0)
    )
  );

  return { mode, checkIds, folderPaths };
}

