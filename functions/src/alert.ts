/**
 * Alert system entry point.
 *
 * This module orchestrates status and SSL alerts by coordinating webhooks,
 * email, and SMS delivery through the extracted sub-modules:
 *
 *   alert-helpers.ts   – shared types, constants, utilities, caches
 *   alert-throttle.ts  – per-check/per-user throttle & budget guards
 *   alert-webhook.ts   – webhook dispatch, retry queue, health tracking
 *   alert-email.ts     – email notifications (status, SSL, limit-reached)
 *   alert-sms.ts       – SMS notifications (status, SSL)
 *   alert-domain.ts    – domain intelligence alerts
 *
 * All public exports are re-exported here so existing consumers
 * (`import { ... } from './alert'`) continue to work unchanged.
 */

import * as logger from "firebase-functions/logger";
import { Website, WebhookEvent } from './types';

// ── Namespace imports for internal use ─────────────────────────────

import * as helpers from './alert-helpers';
import * as webhookModule from './alert-webhook';
import * as emailModule from './alert-email';
import * as smsModule from './alert-sms';
import * as whatsappModule from './alert-whatsapp';
import { isWhatsAppConfigured } from './env';
import { CONFIG } from './config';
import { firestore } from './init';
import { decideSSLAlertTransition, normalizeSSLAlertState, type SSLAlertState } from './ssl-alert-state';
import { sendTransactionalEmail } from './email-send';
import { notifyPublicMonitorFollowers } from './public-monitor-follows';
import { pushPublicMonitorTransition } from './public-monitor-freshness';
import { eventAllowedForCheck } from './email-gate';
import { DOWN_REMINDER_BUDGET_SHARE } from './down-reminder';
import { abandonedAlertResult } from './abandoned-invocation';
import { isOwedUpTooOld } from './alert-retry-flags';
import { maintenanceHoldsAlerts } from './maintenance-flag';

/**
 * Hard ceiling on the numbers one alert texts, SMS and WhatsApp together. The
 * budget is one unit per alert whatever the list length, so this ceiling is
 * what bounds the cost of one alert. The settings callable caps new lists
 * below it; no normal account reaches it.
 */
const MAX_SMS_RECIPIENTS_PER_ALERT = 10;

/**
 * The numbers one alert texts: SMS first, then WhatsApp, in stored order, cut
 * at the hard ceiling. Spends no budget.
 */
function capSmsRecipients(
  website: Website,
  smsRecipients: string[],
  whatsappRecipients: string[],
): { sms: string[]; whatsapp: string[] } {
  const total = smsRecipients.length + whatsappRecipients.length;
  if (total <= MAX_SMS_RECIPIENTS_PER_ALERT) return { sms: smsRecipients, whatsapp: whatsappRecipients };
  logger.warn(`SMS recipients cut to the per-alert ceiling for user ${website.userId}: ${MAX_SMS_RECIPIENTS_PER_ALERT}/${total} messaged`);
  const sms = smsRecipients.slice(0, MAX_SMS_RECIPIENTS_PER_ALERT);
  return { sms, whatsapp: whatsappRecipients.slice(0, MAX_SMS_RECIPIENTS_PER_ALERT - sms.length) };
}

// Re-exported so external consumers can `import { SSLAlertState } from './alert'`.
export type { SSLAlertState } from './ssl-alert-state';

// ── In-memory webhook throttle ──────────────────────────────────────
// Prevents alert storms from flapping checks. Keyed by `checkId__eventType`.
// Emails/SMS have Firestore-backed throttles; webhooks had none, causing
// hundreds of alerts when a check rapidly toggles DOWN→UP→DOWN.
const webhookThrottle = new Map<string, number>();

// Periodic cleanup of stale entries (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, ts] of webhookThrottle) {
    if (now - ts > 24 * 60 * 60 * 1000) webhookThrottle.delete(key);
  }
}, 5 * 60 * 1000);

function isWebhookThrottled(checkId: string, eventType: string): boolean {
  const key = `${checkId}__${eventType}`;
  const windowMs = CONFIG.WEBHOOK_THROTTLE_WINDOWS[eventType] ?? CONFIG.WEBHOOK_THROTTLE_DEFAULT_MS;
  const lastSent = webhookThrottle.get(key);
  const now = Date.now();
  if (lastSent && now - lastSent < windowMs) return true;
  webhookThrottle.set(key, now);
  return false;
}

// ── System-level health gate ────────────────────────────────────────
// Detects infrastructure-wide failures (VPS outage, network issues) by
// tracking UP→DOWN transitions across all checks and tripping when too many
// DISTINCT USERS see flips in a short window. Counting distinct users
// (not distinct checks) is what separates an exit1-side fault — which hits
// many unrelated accounts at once — from a single customer's own outage,
// which lights up many of THEIR checks but only one owner.
//
// Restarts are handled per check, not here: admins pause checks with
// deploy_mode, and the first run after it follows server-resume.ts.

interface DownFlipEntry {
  ts: number;
  /** Owning user. Falls back to the entry's checkId when no userId is
   *  available, so the entry still counts as exactly one "owner". */
  userId: string;
}

interface SystemHealthGateState {
  /** Map of checkId → {ts, userId} for the last UP→DOWN flip of that check.
   *  Keyed by checkId so repeated flips of the same check collapse and the
   *  rolling-window eviction can walk entries by timestamp. */
  downFlips: Map<string, DownFlipEntry>;
  /** When the gate tripped (null = open / healthy) */
  trippedAt: number | null;
  /** Whether operator has been notified for this trip */
  notified: boolean;
  /** Snapshot of the trip stats at the moment the gate tripped, so the
   *  operator notification reports what tripped it — not whatever has
   *  accumulated since (entries continue to be recorded during cooldown). */
  lastTripStats: { distinctUsers: number; totalChecks: number } | null;
}

const systemHealthGate: SystemHealthGateState = {
  downFlips: new Map(),
  trippedAt: null,
  notified: false,
  lastTripStats: null,
};

/**
 * Record a status transition. Only UP→DOWN flips are tracked.
 * Called from triggerAlert before the suppression check so the gate
 * always has an accurate picture of what's happening.
 *
 * `userId` is the owning user for the check. If absent/empty, we fall back
 * to keying the entry's owner by its checkId so the entry still counts as
 * exactly one owner — never crashes, never drops the entry.
 */
function recordStatusTransition(
  checkId: string,
  userId: string | undefined | null,
  oldStatus: string,
  newStatus: string,
): void {
  const wasUp = oldStatus === 'online' || oldStatus === 'UP' || oldStatus === 'REDIRECT';
  const isDown = newStatus === 'offline' || newStatus === 'DOWN' || newStatus === 'REACHABLE_WITH_ERROR';
  if (!(wasUp && isDown)) return;
  let owner: string;
  if (typeof userId === 'string' && userId.length > 0) {
    owner = userId;
  } else {
    owner = checkId;
    logger.warn(
      `recordStatusTransition: missing userId for check ${checkId}; ` +
      `keying owner by checkId — entry still counts as one user for the system health gate.`
    );
  }
  systemHealthGate.downFlips.set(checkId, { ts: Date.now(), userId: owner });
}

/**
 * Check whether the system health gate is tripped (threshold-based: too many
 * DISTINCT USERS see UP→DOWN flips in a short window, indicating a
 * system-wide outage). Returns true if alerts should be SUPPRESSED.
 */
function isSystemHealthGateTripped(): boolean {
  const now = Date.now();

  // If currently tripped, check if cooldown has expired
  if (systemHealthGate.trippedAt) {
    if (now - systemHealthGate.trippedAt < CONFIG.SYSTEM_HEALTH_GATE_COOLDOWN_MS) {
      return true; // Still in cooldown — suppress
    }
    // Cooldown expired — reset
    systemHealthGate.trippedAt = null;
    systemHealthGate.notified = false;
    systemHealthGate.lastTripStats = null;
    systemHealthGate.downFlips.clear();
    return false;
  }

  // Evict flips outside the rolling window
  const windowStart = now - CONFIG.SYSTEM_HEALTH_GATE_WINDOW_MS;
  for (const [checkId, entry] of systemHealthGate.downFlips) {
    if (entry.ts < windowStart) systemHealthGate.downFlips.delete(checkId);
  }

  // Count DISTINCT users among surviving entries.
  const distinctUsers = new Set<string>();
  for (const entry of systemHealthGate.downFlips.values()) {
    distinctUsers.add(entry.userId);
  }

  if (distinctUsers.size >= CONFIG.SYSTEM_HEALTH_GATE_USER_THRESHOLD) {
    const totalChecks = systemHealthGate.downFlips.size;
    systemHealthGate.trippedAt = now;
    systemHealthGate.lastTripStats = { distinctUsers: distinctUsers.size, totalChecks };
    logger.warn(
      `SYSTEM HEALTH GATE TRIPPED: ${distinctUsers.size} distinct users / ${totalChecks} checks DOWN ` +
      `in ${CONFIG.SYSTEM_HEALTH_GATE_WINDOW_MS / 1000}s. ` +
      `Suppressing ALL alerts for ${CONFIG.SYSTEM_HEALTH_GATE_COOLDOWN_MS / 60000} minutes.`
    );
    return true;
  }

  return false;
}

/**
 * Send a one-time operator notification when the gate trips.
 * Fire-and-forget — failure to send should never block alerting logic.
 */
function maybeNotifyOperator(): void {
  if (!systemHealthGate.trippedAt || systemHealthGate.notified) return;
  systemHealthGate.notified = true;

  const operatorEmail = CONFIG.SYSTEM_HEALTH_GATE_OPERATOR_EMAIL;
  if (!operatorEmail) return;

  try {
    // Prefer the snapshot captured at trip time; fall back to live counts
    // for robustness if the snapshot is somehow missing.
    const distinctUsers = systemHealthGate.lastTripStats?.distinctUsers
      ?? new Set(Array.from(systemHealthGate.downFlips.values(), e => e.userId)).size;
    const totalChecks = systemHealthGate.lastTripStats?.totalChecks
      ?? systemHealthGate.downFlips.size;
    const windowSec = CONFIG.SYSTEM_HEALTH_GATE_WINDOW_MS / 1000;
    const cooldownMin = CONFIG.SYSTEM_HEALTH_GATE_COOLDOWN_MS / 60000;

    sendTransactionalEmail({
      to: operatorEmail,
      category: 'internal',
      subject: `[exit1] System health gate tripped — ${distinctUsers} distinct users / ${totalChecks} checks DOWN`,
      html: `
        <div style="font-family:monospace;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
          <h2 style="margin:0 0 12px 0;color:#f87171">System Health Gate Tripped</h2>
          <p><strong>${distinctUsers}</strong> distinct users (across <strong>${totalChecks}</strong> checks) saw UP→DOWN flips within <strong>${windowSec}s</strong>.</p>
          <p>All user notifications are <strong>suppressed for ${cooldownMin} minutes</strong>.</p>
          <p>Monitors continue running and recording data — only alerts are paused.</p>
          <p style="margin-top:16px;color:#94a3b8">Distinct-user counting is the signal for an exit1-wide fault. A single customer's own outage will hit many of THEIR checks but only one owner — it should not trip the gate. If this fired, investigate the VPS runner and network connectivity.</p>
        </div>
      `,
    }).catch(err => logger.warn('Failed to send system health gate operator notification:', err));
  } catch (err) {
    logger.warn('Failed to send system health gate operator notification:', err);
  }
}

/** Expose gate status for testing and observability. */
export function getSystemHealthGateStatus(): {
  tripped: boolean; reason: 'threshold' | null;
  /** Total check entries currently in the gate's rolling window. */
  downFlipCount: number;
  /** Distinct users among the current downFlip entries — the value compared
   *  against SYSTEM_HEALTH_GATE_USER_THRESHOLD. */
  distinctUserCount: number;
  trippedAt: number | null;
} {
  const now = Date.now();
  const inCooldown = systemHealthGate.trippedAt !== null &&
    (now - systemHealthGate.trippedAt) < CONFIG.SYSTEM_HEALTH_GATE_COOLDOWN_MS;
  const distinctUsers = new Set<string>();
  for (const entry of systemHealthGate.downFlips.values()) distinctUsers.add(entry.userId);
  return {
    tripped: inCooldown,
    reason: inCooldown ? 'threshold' : null,
    downFlipCount: systemHealthGate.downFlips.size,
    distinctUserCount: distinctUsers.size,
    trippedAt: systemHealthGate.trippedAt,
  };
}

// ── Re-export everything for external consumers ────────────────────
// Using `export { X } from '...'` so names are available to importers
// of this module without conflicting with the namespace imports above.

// Types & interfaces
export type {
  AlertSettingsCache,
  AlertContext,
  AlertResult,
  SSLCertificateData,
  DeliveryFailureMeta as AlertDeliveryFailureMeta,
} from './alert-helpers';

// Helpers
export {
  resolveAlertSettings,
  fetchAlertSettingsFromFirestore,
  filterWebhooksForEvent,
  getSSLAlertState,
  resolvePerFolder,
  getEmailRecipientsForCheck,
  getEmailRecipients,
  getSmsRecipients,
  formatDateForCheck,
  formatDateOnlyForCheck,
  formatStatusCode,
  calculateDeliveryBackoff,
  evaluateDeliveryState,
  recordDeliveryFailure,
  markDeliverySuccess,
  createWebhookDeliveryId,
} from './alert-helpers';

// Throttle / budget
export {
  enableDeferredBudgetWrites,
  disableDeferredBudgetWrites,
  flushDeferredBudgetWrites,
} from './alert-throttle';

// Webhook
export {
  drainQueuedWebhookRetries,
  dispatchWebhooks,
  sendWebhook,
  sendSSLWebhook,
} from './alert-webhook';

// Email
export {
  sendEmailNotification,
  sendSSLEmailNotification,
  deliverEmailAlert,
  sendLimitReachedEmail,
} from './alert-email';

// SMS
export {
  sendSmsNotification,
  sendSslSmsNotification,
  sendSmsMessage,
  deliverSmsAlert,
} from './alert-sms';

// Domain
export {
  triggerDomainAlert,
  triggerDomainRenewalAlert,
} from './alert-domain';

// DNS
export {
  triggerDnsRecordAlert,
  triggerDnsResolutionFailedAlert,
} from './alert-dns';

// ============================================================================
// TRIGGER STATUS ALERT
// ============================================================================

/**
 * Re-read the check from Firestore to verify it is still alertable.
 *
 * The `website` object the alert path receives is the caller's in-memory
 * copy, which can be stale: a missed `check_edits` event (e.g. a Firestore
 * stream disconnect) leaves the VPS runner probing — and alerting on — a
 * check the user has already disabled. This is the last line of defense:
 * regardless of how the probe got scheduled, a check that is disabled (or
 * deleted, or in maintenance) in Firestore must not alert.
 *
 * Only called when an alert is actually about to fire, so the extra read is
 * rare. Fails open on read errors — dropping a real DOWN alert is worse
 * than sending a spurious one.
 */
async function verifyAlertable(
  website: Website
): Promise<'check_disabled' | 'maintenance_mode' | 'account_unclaimed' | null> {
  if (website.disabled) return 'check_disabled';
  try {
    const snap = await firestore.collection('checks').doc(website.id).get();
    if (!snap.exists) return 'check_disabled'; // deleted mid-flight
    const fresh = snap.data();
    if (fresh?.disabled === true) {
      logger.info(`Alert suppressed for ${website.name} (${website.id}): disabled in Firestore, in-memory copy was stale`);
      return 'check_disabled';
    }
    if (fresh && maintenanceHoldsAlerts(fresh, Date.now())) return 'maintenance_mode';
    // Read fresh, not from the in-memory copy: a claim clears the flag and
    // the very next alert must go out even if check_edits hasn't landed yet.
    if (fresh?.agentUnclaimed === true) return 'account_unclaimed';
    // While we have the fresh doc, sync severity onto the in-memory copy —
    // otherwise a stale copy maps the alert priority (e.g. Pushover) from a
    // value the user has already changed.
    if (fresh) {
      if (typeof fresh.severity === 'number') {
        website.severity = fresh.severity as Website['severity'];
      } else {
        delete website.severity;
      }
    }
  } catch (error) {
    logger.warn(`Alertable verification read failed for ${website.id}, failing open:`, error);
    // Failing open is for real alerts. A check the in-memory copy says is
    // still held for an unclaimed account stays held.
    if (website.agentUnclaimed) return 'account_unclaimed';
  }
  return null;
}

export async function triggerAlert(
  website: Website,
  oldStatus: string,
  newStatus: string,
  counters?: { consecutiveFailures?: number; consecutiveSuccesses?: number },
  context?: helpers.AlertContext,
  options?: {
    skipWebhooks?: boolean; skipEmail?: boolean; skipSms?: boolean; isRetry?: boolean;
    /** Recovery only: when the outage began (ms), so the UP email can say how long it lasted. */
    downSince?: number;
    /**
     * Aborted when the caller has given up on this invocation (the VPS
     * runner's per-check timeout). An abandoned invocation starts no new
     * channel: its status write may never happen, and an alert without the
     * matching state is how a DOWN mail ends up with no UP (2026-12-09). A
     * send already in flight cannot be recalled; the caller handles that by
     * publishing the state whenever `delivered` comes back true.
     */
    signal?: AbortSignal;
  }
): Promise<helpers.AlertResult> {
  // Suppress all alerts during maintenance mode
  if (website.maintenanceMode) {
    return { delivered: false, reason: 'maintenance_mode' };
  }
  // An owed UP that is old news is dropped here, before any read, budget unit
  // or send. 'none' is not retried, so the caller clears the flags of every
  // channel. A fresh recovery is never a retry and always goes on.
  if (options?.isRetry && newStatus === 'online' && isOwedUpTooOld(website, Date.now())) {
    logger.info(`Owed UP alert dropped as too old for ${website.name} (${website.id})`);
    return { delivered: false, reason: 'none' };
  }
  const abandoned = () => options?.signal?.aborted === true;
  // Before the health gate records the flip: an abandoned transition is not
  // published, so it must not count toward the gate either.
  if (abandoned()) {
    return abandonedAlertResult(options);
  }

  // System health gate: only record REAL status transitions into the gate's
  // flip window — not retries of an already-recorded transition. Retries must
  // declare themselves via options.isRetry (skipWebhooks alone is not a
  // reliable signal anymore: a gate-suppressed transition never dispatched its
  // webhooks, so its retry legitimately runs with webhooks enabled).
  if (!options?.isRetry) {
    recordStatusTransition(website.id, website.userId, oldStatus, newStatus);
  }
  if (isSystemHealthGateTripped()) {
    maybeNotifyOperator();
    // The gate exists to mute exit1-side false-alarm storms — but it cannot
    // tell those apart from a mass REAL outage (e.g. a big CDN going down
    // takes 50+ customers' sites with it). Suppression must therefore be a
    // deferral, not a drop: report every channel that was about to fire as
    // needs-retry so the caller arms pendingDown/Up* and the alert is
    // re-driven once the gate clears. Channels the caller told us to skip
    // were already satisfied — never re-arm those.
    return {
      delivered: false,
      reason: 'system_health_gate',
      emailNeedsRetry: !options?.skipEmail,
      smsNeedsRetry: !options?.skipSms,
      webhooksNeedRetry: !options?.skipWebhooks,
    };
  }

  // Hoisted above the try so the catch can report per-channel state truthfully
  // instead of collapsing to a blanket 'error' that loses the SMS/webhook axes.
  let webhookStats = { sent: 0, queued: 0, skipped: 0 };
  let emailOutcome: string = 'none';
  let smsOutcome: string = 'none';

  try {
    // NOTE: Do NOT enrich website from statusUpdateBuffer here.
    // triggerAlert is called BEFORE addStatusUpdate writes the current check result to the buffer,
    // so the buffer contains STALE data from a previous scheduler cycle. Reading it would overwrite
    // the fresh check result data (detailedStatus, lastStatusCode, lastError) already set by the caller,
    // causing false alerts (e.g. "IS DOWN" email with body showing "Current Status: UP").

    // Determine webhook event type using the verified status
    const isOnline = newStatus === 'online' || newStatus === 'UP' || newStatus === 'REDIRECT';
    const isOffline = newStatus === 'offline' || newStatus === 'DOWN' || newStatus === 'REACHABLE_WITH_ERROR';
    const wasOffline = oldStatus === 'offline' || oldStatus === 'DOWN' || oldStatus === 'REACHABLE_WITH_ERROR';
    const wasOnline = oldStatus === 'online' || oldStatus === 'UP' || oldStatus === 'REDIRECT';

    let eventType: WebhookEvent;

    // DNS checks: use standard website_down / website_up so webhooks configured
    // for those events fire correctly. DNS-specific events (dns_record_changed,
    // dns_resolution_failed) are sent separately via triggerDnsRecordAlert.
    if (website.type === 'dns') {
      if (isOffline) {
        eventType = 'website_down';
      } else if (isOnline && wasOffline) {
        eventType = 'website_up';
      } else {
        return { delivered: false, reason: 'none' };
      }
    } else if (isOffline) {
      eventType = 'website_down';
    } else if (isOnline && wasOffline) {
      eventType = 'website_up';
    } else if (isOnline && !wasOnline) {
      eventType = 'website_up';
    } else {
      return { delivered: false, reason: 'none' };
    }

    // Backstop: verify against Firestore that the check is still enabled
    // before any channel fires (see verifyAlertable).
    const suppression = await verifyAlertable(website);
    if (suppression) {
      return { delivered: false, reason: suppression };
    }
    // The read above is a Firestore call with no deadline of its own. It is
    // where the 2026-12-09 invocations sat while the runner had no network,
    // long past the point their worker gave up on them. Nothing has been sent
    // yet, so stop here.
    if (abandoned()) {
      return abandonedAlertResult(options);
    }

    // Public monitors (exit1.dev/status pages) also email the users who follow
    // them and push the new status to the page right away. Fire-and-forget:
    // both dedupe or tolerate retries and must never delay or fail the owner's
    // alert.
    if (website.public === true) {
      void notifyPublicMonitorFollowers(website, eventType);
      void pushPublicMonitorTransition(website, eventType);
    }

    const settings = await helpers.resolveAlertSettings(website.userId, context);
    if (abandoned()) {
      return abandonedAlertResult(options);
    }
    const allWebhooks = settings.webhooks || [];
    const webhooks = helpers.filterWebhooksForEvent(allWebhooks, eventType, website.id, website.folder);

    if (allWebhooks.length > 0 && webhooks.length !== allWebhooks.length) {
      logger.info(`Webhook filter: ${allWebhooks.length} total, ${webhooks.length} matched for ${eventType} on ${website.name} (id=${website.id})`);
    }

    if (webhooks.length > 0 && !options?.skipWebhooks) {
      if (isWebhookThrottled(website.id, eventType)) {
        webhookStats = { sent: 0, queued: 0, skipped: webhooks.length };
      } else {
        webhookStats = await webhookModule.dispatchWebhooks(
          webhooks,
          webhook => webhookModule.sendWebhook(webhook, website, eventType, oldStatus),
          { website, eventType, channel: 'status', previousStatus: oldStatus }
        );
      }
    }

    const emailResult: { delivered: boolean; reason?: 'flap' | 'settings' | 'missingRecipient' | 'throttle' | 'none' | 'error' } = await (async () => {
      // Channel skip — used by SMS-only retries so an already-delivered email
      // is not re-sent on the follow-up probe (would duplicate the alert).
      if (options?.skipEmail) {
        emailOutcome = 'skipped';
        return { delivered: false, reason: 'none' as const };
      }
      // Abandoned while the webhooks were going out: do not start the email.
      // Reported as owed below, so a caller that persists re-drives it.
      if (abandoned()) {
        emailOutcome = 'aborted';
        return { delivered: false, reason: 'none' as const };
      }
      try {
        const emailSettings = settings.email || null;

        if (emailSettings) {
          // Get combined recipients (global + per-check + per-folder) for this specific check
          const emailRecipients = helpers.getEmailRecipientsForCheck(emailSettings, website.id, website.folder);
          if (emailRecipients.length > 0 && emailSettings.enabled !== false) {
            const globalAllows = (emailSettings.events || []).includes(eventType);
            const perCheck = emailSettings.perCheck?.[website.id];
            // Explicitly check if perCheck entry exists and has enabled property
            const perCheckEnabled = perCheck && 'enabled' in perCheck ? perCheck.enabled : undefined;
            const perCheckAllows = perCheck?.events ? perCheck.events.includes(eventType) : undefined;

            // Folder-level fallback: if no perCheck entry, check perFolder
            const perFolder = !perCheck ? helpers.resolvePerFolder(emailSettings, website.folder) : undefined;
            const perFolderEnabled = perFolder && 'enabled' in perFolder ? perFolder.enabled : undefined;
            const perFolderAllows = perFolder?.events ? perFolder.events.includes(eventType) : undefined;

            // Logic:
            // - perCheck takes priority: if perCheck.enabled === true, send based on perCheck/global events
            // - perCheck.enabled === false explicitly excludes (even in 'all' mode)
            // - Otherwise fall back to perFolder (same logic)
            // - If checkFilter.mode === 'all', auto-include checks with no perCheck/perFolder override
            // - Otherwise (mode 'include' or absent), don't send
            const checkFilterMode = emailSettings.checkFilter?.mode;
            const defaultEventsAllow = emailSettings.checkFilter?.defaultEvents
              ? emailSettings.checkFilter.defaultEvents.includes(eventType) : undefined;
            const shouldSend = perCheckEnabled === true
              ? (perCheckAllows ?? globalAllows)
              : perCheckEnabled === false ? false
              : perFolderEnabled === true
                ? (perFolderAllows ?? globalAllows)
                : perFolderEnabled === false ? false
                : checkFilterMode === 'all' ? (defaultEventsAllow ?? globalAllows)
                : false;

            if (shouldSend) {
              // Flap suppression is handled upstream by the per-check Down-
              // confirmation gate (see checks.ts), which holds a check online
              // until the outage is confirmed — so no separate per-channel
              // debounce is applied here. Deliver as soon as the transition is
              // observed, matching the webhook path.
              // Send to all recipients (global + per-check) - throttle/budget check happens once for the alert,
              // then we send to all recipients if allowed
              const deliveryResult = await emailModule.deliverEmailAlert({
                website,
                eventType,
                context,
                // Last look before the provider send: the throttle and budget
                // steps inside are Firestore calls with no deadline, and an
                // invocation parked there used to mail a stale DOWN minutes
                // after its worker gave up on it.
                shouldAbort: abandoned,
                send: async () => {
                  // Send to all recipients (global + per-check) with delay to avoid Resend rate limit (2 req/sec).
                  // One budget unit per alert; the list is only cut at the hard per-alert ceiling.
                  const budgeted = emailModule.capEmailRecipients(website, emailRecipients);
                  for (let i = 0; i < budgeted.length; i++) {
                    const recipient = budgeted[i];
                    if (i > 0) {
                      await new Promise(resolve => setTimeout(resolve, 600));
                    }
                    await emailModule.sendEmailNotification(recipient, website, eventType, oldStatus, emailSettings.emailFormat || 'html',
                      eventType === 'website_up' && options?.downSince ? { downSince: options.downSince } : undefined);
                  }
                },
              });

              if (deliveryResult === 'sent') {
                emailOutcome = 'sent';
                return { delivered: true };
              }

              if (deliveryResult === 'throttled') {
                emailOutcome = 'throttle';
                return { delivered: false, reason: 'throttle' };
              }

              if (deliveryResult === 'aborted') {
                // Abandoned between the first check and the send. The
                // throttle slot and budget units were handed back; the
                // email is owed like any channel that never started.
                emailOutcome = 'aborted';
                return { delivered: false, reason: 'none' as const };
              }

              emailOutcome = 'error';
              return { delivered: false, reason: 'error' };
            } else {
              emailOutcome = 'settings';
              return { delivered: false, reason: 'settings' };
            }
          } else {
            emailOutcome = 'missingRecipient';
            return { delivered: false, reason: 'missingRecipient' };
          }
        } else {
          emailOutcome = 'settings';
          return { delivered: false, reason: 'settings' };
        }
      } catch (emailError) {
        logger.error('Error processing email notifications:', emailError);
        return { delivered: false, reason: 'error' };
      }
    })();

    try {
      // Channel skip — used by email-only retries so an already-delivered SMS
      // is not re-sent on the follow-up probe (would duplicate the alert).
      const smsSettings = options?.skipSms ? null : (settings.sms || null);
      const smsTier = await helpers.resolveSmsTier(website);

      // SMS is enabled for tiers whose TIER_LIMITS.smsAlerts flag is true (Pro).
      // 'indie'/'nano'/'free' resolve to no SMS; legacy 'scale'/'agency' were
      // migrated to 'pro' in resolveSmsTier.
      if (options?.skipSms) {
        smsOutcome = 'skipped';
      } else if (abandoned()) {
        // Same rule as the email channel above.
        smsOutcome = 'aborted';
      } else if (smsTier !== 'pro') {
        smsOutcome = 'tier';
      } else if (smsSettings) {
        const smsRecipients = helpers.getSmsRecipients(smsSettings);
        // WhatsApp numbers share the SMS events, filters, throttle and budget.
        const whatsappRecipients = isWhatsAppConfigured() ? helpers.getWhatsAppRecipients(smsSettings) : [];
        if (smsRecipients.length + whatsappRecipients.length > 0 && smsSettings.enabled !== false) {
          const globalAllows = (smsSettings.events || []).includes(eventType);
          const perCheck = smsSettings.perCheck?.[website.id];
          const perCheckEnabled = perCheck && 'enabled' in perCheck ? perCheck.enabled : undefined;
          const perCheckAllows = perCheck?.events ? perCheck.events.includes(eventType) : undefined;

          const perFolder = !perCheck ? helpers.resolvePerFolder(smsSettings, website.folder) : undefined;
          const perFolderEnabled = perFolder && 'enabled' in perFolder ? perFolder.enabled : undefined;
          const perFolderAllows = perFolder?.events ? perFolder.events.includes(eventType) : undefined;

          const smsCheckFilterMode = smsSettings.checkFilter?.mode;
          const smsDefaultEventsAllow = smsSettings.checkFilter?.defaultEvents
            ? smsSettings.checkFilter.defaultEvents.includes(eventType) : undefined;
          const shouldSend = perCheckEnabled === true
            ? (perCheckAllows ?? globalAllows)
            : perCheckEnabled === false ? false
            : perFolderEnabled === true
              ? (perFolderAllows ?? globalAllows)
              : perFolderEnabled === false ? false
              : smsCheckFilterMode === 'all' ? (smsDefaultEventsAllow ?? globalAllows)
              : false;

          if (shouldSend) {
            // Flap suppression is handled upstream by the per-check Down-
            // confirmation gate (see checks.ts) before any transition fires, so
            // there is no separate per-channel debounce here — deliver as soon
            // as the transition is observed, matching the webhook path.
            {
              // Send to all recipients - throttle/budget check happens once for the alert
              const deliveryResult = await smsModule.deliverSmsAlert({
                website,
                eventType,
                context,
                smsTier,
                // Same last look as the email channel above.
                shouldAbort: abandoned,
                send: async () => {
                  // Send to all recipients, continuing even if some fail
                  const results: { recipient: string; success: boolean; error?: string }[] = [];
                  const budgeted = capSmsRecipients(website, smsRecipients, whatsappRecipients);
                  for (const recipient of budgeted.sms) {
                    try {
                      await smsModule.sendSmsNotification(recipient, website, eventType, oldStatus);
                      results.push({ recipient, success: true });
                    } catch (recipientError) {
                      const errorMsg = recipientError instanceof Error ? recipientError.message : String(recipientError);
                      logger.error(`SMS failed to ${helpers.maskPhone(recipient)} for website ${website.name}: ${errorMsg}`);
                      results.push({ recipient, success: false, error: errorMsg });
                    }
                  }
                  for (const recipient of budgeted.whatsapp) {
                    try {
                      await whatsappModule.sendWhatsAppNotification(recipient, website, eventType, oldStatus);
                      results.push({ recipient, success: true });
                    } catch (recipientError) {
                      const errorMsg = recipientError instanceof Error ? recipientError.message : String(recipientError);
                      logger.error(`WhatsApp failed to ${helpers.maskPhone(recipient)} for website ${website.name}: ${errorMsg}`);
                      results.push({ recipient, success: false, error: errorMsg });
                    }
                  }
                  // If all recipients failed, throw to trigger failure tracking
                  const successCount = results.filter(r => r.success).length;
                  if (successCount === 0) {
                    const errors = results.map(r => `${helpers.maskPhone(r.recipient)}: ${r.error}`).join('; ');
                    throw new Error(`All SMS deliveries failed: ${errors}`);
                  }
                  // Log summary if some failed
                  if (successCount < results.length) {
                    const failedRecipients = results.filter(r => !r.success).map(r => helpers.maskPhone(r.recipient));
                    logger.warn(`SMS partially delivered for ${website.name}: ${successCount}/${results.length} succeeded. Failed: ${failedRecipients.join(', ')}`);
                  }
                },
              });

              if (deliveryResult === 'sent') {
                smsOutcome = 'sent';
              } else if (deliveryResult === 'throttled') {
                smsOutcome = 'throttle';
              } else if (deliveryResult === 'aborted') {
                smsOutcome = 'aborted';
              } else {
                smsOutcome = 'error';
              }
            }
          } else {
            smsOutcome = 'settings';
          }
        } else {
          smsOutcome = 'missingRecipient';
        }
      } else {
        smsOutcome = 'settings';
      }
    } catch (smsError) {
      smsOutcome = 'error';
      logger.error('Error processing SMS notifications:', smsError);
    }

    // Single summary log: only emit when something was actually delivered
    const anythingDelivered = webhookStats.sent > 0 || emailOutcome === 'sent' || smsOutcome === 'sent';
    // A webhook that failed its send is in the webhook retry queue and will
    // be delivered from there. Reported separately from `delivered` so the
    // retry flags and alert_sent keep their meaning; an abandoned invocation
    // reads it to publish the state that webhook announces.
    const webhooksQueued = webhookStats.queued > 0;
    if (anythingDelivered) {
      const errSuffix = website.lastError ? ` err="${String(website.lastError).slice(0, 160)}"` : '';
      const codeSuffix = typeof website.lastStatusCode === 'number' ? ` code=${website.lastStatusCode}` : '';
      logger.info(`ALERT: ${website.name} ${oldStatus}->${newStatus} (${eventType})${codeSuffix}${errSuffix} wh=${webhookStats.sent}/${webhookStats.queued}/${webhookStats.skipped} email=${emailOutcome} sms=${smsOutcome}`);
    }

    // Per-channel retry flags: email/SMS may need retry even if webhooks succeeded.
    // The caller consumes BOTH independently — emailNeedsRetry drives
    // pendingUp/DownEmail and smsNeedsRetry drives pendingUp/DownSms — so a
    // transition that satisfies one channel but defers the other (e.g. SMS
    // blocked by its per-user budget/throttle) doesn't drop the still-pending one.
    // 'aborted' = the channel never started because the invocation was
    // abandoned mid-alert. It is owed like any other deferred channel.
    const emailRetryReasons = ['flap', 'error', 'throttle', 'aborted'];
    const emailNeedsRetry = emailRetryReasons.includes(emailOutcome);
    const smsNeedsRetry = smsOutcome === 'flap' || smsOutcome === 'error' || smsOutcome === 'throttle' || smsOutcome === 'aborted';

    // Return delivered=true if ANY channel succeeded.
    // Webhooks have their own retry mechanism (queueWebhookRetry), so a full
    // alert retry (pendingUpEmail/pendingDownEmail) should only trigger when
    // ALL channels failed — otherwise webhooks get re-sent on every retry cycle.
    // However, emailNeedsRetry/smsNeedsRetry let the caller retry just email/SMS
    // without re-dispatching webhooks (via skipWebhooks option).
    if (anythingDelivered) {
      return { delivered: true, emailNeedsRetry, smsNeedsRetry, ...(webhooksQueued ? { webhooksQueued } : {}) };
    }
    return { ...emailResult, emailNeedsRetry, smsNeedsRetry, ...(webhooksQueued ? { webhooksQueued } : {}) };
  } catch (error) {
    logger.error("Error in triggerAlert:", error);
    // Report per-channel state from the hoisted outcome vars so a crash
    // mid-pipeline defers (rather than drops) exactly the channels that had
    // not delivered yet. A channel that already sent, or that the caller
    // skipped, must not be re-armed — that would duplicate the alert. When
    // something DID deliver before the crash, return delivered=true with no
    // reason (the normal path's contract): applyPendingRetryFlags ORs
    // shouldRetryAlert(reason) into the email axis, so a blanket 'error'
    // reason here would re-arm an email that already went out.
    const deliveredBeforeCrash = webhookStats.sent > 0 || emailOutcome === 'sent' || smsOutcome === 'sent';
    return {
      delivered: deliveredBeforeCrash,
      ...(deliveredBeforeCrash ? {} : { reason: 'error' as const }),
      emailNeedsRetry: !options?.skipEmail && emailOutcome !== 'sent',
      smsNeedsRetry: !options?.skipSms && smsOutcome !== 'sent',
      webhooksNeedRetry: !options?.skipWebhooks &&
        webhookStats.sent === 0 && webhookStats.queued === 0 && webhookStats.skipped === 0,
      ...(webhookStats.queued > 0 ? { webhooksQueued: true } : {}),
    };
  }
}

// ============================================================================
// TRIGGER SSL ALERT
// ============================================================================

/**
 * "Still down" reminder email (opt-in, emailSettings.downReminderIntervalMinutes).
 *
 * Email only: SMS and webhooks keep their one-alert-per-transition contract.
 * Goes to exactly the recipients that got the DOWN email for this check (same
 * per-check / per-folder / filter gate on `website_down`), respects
 * maintenance, disabled checks (fresh Firestore read), the system health gate,
 * bounce suppression, the per-check throttle and the user's budgets. Reminders
 * may only use DOWN_REMINDER_BUDGET_SHARE of the hourly and monthly budgets so
 * they can never starve a real alert. Never retried: a blocked reminder simply
 * waits for the next interval (the caller advances the clock).
 */
export async function triggerDownReminderEmail(
  website: Website,
  downSince: number | undefined,
  context?: helpers.AlertContext,
): Promise<'sent' | 'skipped' | 'throttled' | 'error'> {
  if (website.maintenanceMode) return 'skipped';
  if (isSystemHealthGateTripped()) return 'skipped';
  try {
    const suppression = await verifyAlertable(website);
    if (suppression) return 'skipped';

    const settings = await helpers.resolveAlertSettings(website.userId, context);
    const emailSettings = settings.email || null;
    if (!emailSettings) return 'skipped';
    if (!eventAllowedForCheck(emailSettings, { id: website.id, folder: website.folder }, 'website_down')) {
      return 'skipped';
    }
    const recipients = helpers.getEmailRecipientsForCheck(emailSettings, website.id, website.folder);
    if (recipients.length === 0) return 'skipped';

    const result = await emailModule.deliverEmailAlert({
      website,
      eventType: 'website_down',
      context,
      budgetShare: DOWN_REMINDER_BUDGET_SHARE,
      send: async () => {
        const budgeted = emailModule.capEmailRecipients(website, recipients);
        for (let i = 0; i < budgeted.length; i++) {
          if (i > 0) await new Promise(resolve => setTimeout(resolve, 600));
          await emailModule.sendEmailNotification(budgeted[i], website, 'website_down', 'offline',
            emailSettings.emailFormat || 'html', { downSince, reminder: true });
        }
      },
    });
    if (result === 'sent') {
      logger.info(`ALERT: ${website.name} still down (reminder) email=sent`);
    }
    // 'aborted' needs shouldAbort, which reminders do not pass.
    return result === 'aborted' ? 'skipped' : result;
  } catch (error) {
    logger.error('Error in triggerDownReminderEmail:', error);
    return 'error';
  }
}

export type SSLAlertResult = {
  delivered: boolean;
  reason?: 'flap' | 'settings' | 'missingRecipient' | 'throttle' | 'none' | 'error' | 'maintenance_mode' | 'system_health_gate' | 'check_disabled' | 'account_unclaimed';
  // The value the caller should persist to check.sslAlertedState. Undefined
  // means "leave it unchanged" — e.g. nothing was delivered and no recent alert
  // exists, so the transition must be retried on the next evaluation. Set only
  // when we are confident the user has been (or just was) notified of the
  // current state, or when the cert returned to 'ok'.
  nextAlertedState?: SSLAlertState;
};

export async function triggerSSLAlert(
  website: Website,
  sslCertificate: helpers.SSLCertificateData,
  context?: helpers.AlertContext
): Promise<SSLAlertResult> {
  // Suppress all alerts during maintenance mode. Do NOT advance sslAlertedState,
  // so the transition is re-evaluated (and alerted) once maintenance ends.
  if (website.maintenanceMode) {
    return { delivered: false, reason: 'maintenance_mode' };
  }

  // The user opted out of certificate checks for this target. Leave
  // sslAlertedState untouched so turning the option off alerts on a bad cert.
  if (website.ignoreSslErrors === true) {
    return { delivered: false, reason: 'settings' };
  }

  // System health gate: suppress if infrastructure is failing. Leave
  // sslAlertedState untouched so we retry once the gate clears.
  if (isSystemHealthGateTripped()) {
    maybeNotifyOperator();
    return { delivered: false, reason: 'system_health_gate' };
  }

  try {
    // Compare the freshly computed cert state against the DURABLE last-alerted
    // state (not a transient previous cert snapshot). This is what guarantees an
    // ok->warning edge is detected exactly once, regardless of which writer
    // recomputed the cert or whether the cert object was reused while "fresh".
    const currentState = helpers.getSSLAlertState(sslCertificate);
    const previousState: SSLAlertState = normalizeSSLAlertState(website.sslAlertedState);
    const decision = decideSSLAlertTransition(currentState, previousState);

    // No change since we last notified — nothing to do.
    if (decision.kind === 'noop') {
      return { delivered: false, reason: 'none' };
    }

    // Certificate returned to a healthy state (renewed/fixed). We don't alert on
    // recovery, but we MUST record the reset so a future re-entry into
    // warning/error fires again.
    if (decision.kind === 'reset') {
      return { delivered: false, reason: 'none', nextAlertedState: 'ok' };
    }

    // Moved to a less urgent reminder band (renewed onto a short-lived cert).
    // Record it without alerting so the next band crossing reminds again.
    if (decision.kind === 'rebase') {
      return { delivered: false, reason: 'none', nextAlertedState: decision.state };
    }

    const eventType: WebhookEvent = decision.eventType;

    // Backstop: verify against Firestore that the check is still enabled.
    // Do NOT advance sslAlertedState — like the maintenance suppression
    // above, the transition should re-fire if the check is re-enabled.
    const suppression = await verifyAlertable(website);
    if (suppression) {
      return { delivered: false, reason: suppression };
    }

    // Summary counters for single end-of-function log
    let webhookStats = { sent: 0, queued: 0, skipped: 0 };
    let emailOutcome: string = 'none';
    let smsOutcome: string = 'none';

    const settings = await helpers.resolveAlertSettings(website.userId, context);
    const webhooks = helpers.filterWebhooksForEvent(settings.webhooks, eventType, website.id, website.folder);

    if (webhooks.length > 0) {
      if (isWebhookThrottled(website.id, eventType)) {
        webhookStats = { sent: 0, queued: 0, skipped: webhooks.length };
      } else {
        webhookStats = await webhookModule.dispatchWebhooks(
          webhooks,
          webhook => webhookModule.sendSSLWebhook(webhook, website, eventType, sslCertificate),
          { website, eventType, channel: 'ssl', sslCertificate }
        );
      }
    }

    const emailResult: { delivered: boolean; reason?: 'flap' | 'settings' | 'missingRecipient' | 'throttle' | 'none' | 'error' } = await (async () => {
      try {
        const emailSettings = settings.email || null;

        if (emailSettings) {
          // Get combined recipients (global + per-check + per-folder) for this specific check
          const emailRecipients = helpers.getEmailRecipientsForCheck(emailSettings, website.id, website.folder);
          if (emailRecipients.length > 0 && emailSettings.enabled !== false) {
            const globalAllows = (emailSettings.events || []).includes(eventType);
            const perCheck = emailSettings.perCheck?.[website.id];
            // Explicitly check if perCheck entry exists and has enabled property
            const perCheckEnabled = perCheck && 'enabled' in perCheck ? perCheck.enabled : undefined;
            const perCheckAllows = perCheck?.events ? perCheck.events.includes(eventType) : undefined;

            // Folder-level fallback: if no perCheck entry, check perFolder
            const perFolder = !perCheck ? helpers.resolvePerFolder(emailSettings, website.folder) : undefined;
            const perFolderEnabled = perFolder && 'enabled' in perFolder ? perFolder.enabled : undefined;
            const perFolderAllows = perFolder?.events ? perFolder.events.includes(eventType) : undefined;

            // Logic: perCheck > perFolder > checkFilter 'all' > don't send
            const checkFilterMode = emailSettings.checkFilter?.mode;
            const defaultEventsAllow = emailSettings.checkFilter?.defaultEvents
              ? emailSettings.checkFilter.defaultEvents.includes(eventType) : undefined;
            const shouldSend = perCheckEnabled === true
              ? (perCheckAllows ?? globalAllows)
              : perCheckEnabled === false ? false
              : perFolderEnabled === true
                ? (perFolderAllows ?? globalAllows)
                : perFolderEnabled === false ? false
                : checkFilterMode === 'all' ? (defaultEventsAllow ?? globalAllows)
                : false;

            if (shouldSend) {
              // Send to all recipients (global + per-check + per-folder) - throttle/budget check happens once for the alert
              const deliveryResult = await emailModule.deliverEmailAlert({
                website,
                eventType,
                context,
                send: async () => {
                  // Send to all recipients (global + per-check) with delay to avoid Resend rate limit (2 req/sec).
                  // One budget unit per alert; the list is only cut at the hard per-alert ceiling.
                  const budgeted = emailModule.capEmailRecipients(website, emailRecipients);
                  for (let i = 0; i < budgeted.length; i++) {
                    const recipient = budgeted[i];
                    if (i > 0) {
                      await new Promise(resolve => setTimeout(resolve, 600));
                    }
                    await emailModule.sendSSLEmailNotification(recipient, website, eventType, sslCertificate, emailSettings.emailFormat || 'html');
                  }
                },
              });

              if (deliveryResult === 'sent') {
                emailOutcome = 'sent';
                return { delivered: true };
              }

              if (deliveryResult === 'throttled') {
                emailOutcome = 'throttle';
                return { delivered: false, reason: 'throttle' };
              }

              emailOutcome = 'error';
              return { delivered: false, reason: 'error' };
            } else {
              emailOutcome = 'settings';
              return { delivered: false, reason: 'settings' };
            }
          } else {
            emailOutcome = 'missingRecipient';
            return { delivered: false, reason: 'missingRecipient' };
          }
        } else {
          emailOutcome = 'settings';
          return { delivered: false, reason: 'settings' };
        }
      } catch (emailError) {
        emailOutcome = 'error';
        logger.error('Error processing SSL email notifications:', emailError);
        return { delivered: false, reason: 'error' };
      }
    })();

    try {
      const smsSettings = settings.sms || null;
      const smsTier = await helpers.resolveSmsTier(website);

      // SMS is enabled for tiers whose TIER_LIMITS.smsAlerts flag is true (Pro).
      // 'indie'/'nano'/'free' resolve to no SMS; legacy 'scale'/'agency' were
      // migrated to 'pro' in resolveSmsTier.
      if (smsTier !== 'pro') {
        smsOutcome = 'tier';
      } else if (smsSettings) {
        const smsRecipients = helpers.getSmsRecipients(smsSettings);
        // WhatsApp numbers share the SMS events, filters, throttle and budget.
        const whatsappRecipients = isWhatsAppConfigured() ? helpers.getWhatsAppRecipients(smsSettings) : [];
        if (smsRecipients.length + whatsappRecipients.length > 0 && smsSettings.enabled !== false) {
          const globalAllows = (smsSettings.events || []).includes(eventType);
          const perCheck = smsSettings.perCheck?.[website.id];
          const perCheckEnabled = perCheck && 'enabled' in perCheck ? perCheck.enabled : undefined;
          const perCheckAllows = perCheck?.events ? perCheck.events.includes(eventType) : undefined;

          const perFolder = !perCheck ? helpers.resolvePerFolder(smsSettings, website.folder) : undefined;
          const perFolderEnabled = perFolder && 'enabled' in perFolder ? perFolder.enabled : undefined;
          const perFolderAllows = perFolder?.events ? perFolder.events.includes(eventType) : undefined;

          const smsCheckFilterMode = smsSettings.checkFilter?.mode;
          const smsDefaultEventsAllow = smsSettings.checkFilter?.defaultEvents
            ? smsSettings.checkFilter.defaultEvents.includes(eventType) : undefined;
          const shouldSend = perCheckEnabled === true
            ? (perCheckAllows ?? globalAllows)
            : perCheckEnabled === false ? false
            : perFolderEnabled === true
              ? (perFolderAllows ?? globalAllows)
              : perFolderEnabled === false ? false
              : smsCheckFilterMode === 'all' ? (smsDefaultEventsAllow ?? globalAllows)
              : false;

          if (shouldSend) {
            // Send to all recipients - throttle/budget check happens once for the alert
            const deliveryResult = await smsModule.deliverSmsAlert({
              website,
              eventType,
              context,
              smsTier,
              send: async () => {
                // Send to all recipients, continuing even if some fail
                const results: { recipient: string; success: boolean; error?: string }[] = [];
                const budgeted = capSmsRecipients(website, smsRecipients, whatsappRecipients);
                for (const recipient of budgeted.sms) {
                  try {
                    await smsModule.sendSslSmsNotification(recipient, website, eventType, sslCertificate);
                    results.push({ recipient, success: true });
                  } catch (recipientError) {
                    const errorMsg = recipientError instanceof Error ? recipientError.message : String(recipientError);
                    logger.error(`SSL SMS failed to ${helpers.maskPhone(recipient)} for website ${website.name}: ${errorMsg}`);
                    results.push({ recipient, success: false, error: errorMsg });
                  }
                }
                for (const recipient of budgeted.whatsapp) {
                  try {
                    await whatsappModule.sendSslWhatsAppNotification(recipient, website, eventType, sslCertificate);
                    results.push({ recipient, success: true });
                  } catch (recipientError) {
                    const errorMsg = recipientError instanceof Error ? recipientError.message : String(recipientError);
                    logger.error(`SSL WhatsApp failed to ${helpers.maskPhone(recipient)} for website ${website.name}: ${errorMsg}`);
                    results.push({ recipient, success: false, error: errorMsg });
                  }
                }
                // If all recipients failed, throw to trigger failure tracking
                const successCount = results.filter(r => r.success).length;
                if (successCount === 0) {
                  const errors = results.map(r => `${helpers.maskPhone(r.recipient)}: ${r.error}`).join('; ');
                  throw new Error(`All SSL SMS deliveries failed: ${errors}`);
                }
                // Log summary if some failed
                if (successCount < results.length) {
                  const failedRecipients = results.filter(r => !r.success).map(r => helpers.maskPhone(r.recipient));
                  logger.warn(`SSL SMS partially delivered for ${website.name}: ${successCount}/${results.length} succeeded. Failed: ${failedRecipients.join(', ')}`);
                }
              },
            });

            if (deliveryResult === 'sent') {
              smsOutcome = 'sent';
            } else if (deliveryResult === 'throttled') {
              smsOutcome = 'throttle';
            } else {
              smsOutcome = 'error';
            }
          } else {
            smsOutcome = 'settings';
          }
        } else {
          smsOutcome = 'missingRecipient';
        }
      } else {
        smsOutcome = 'settings';
      }
    } catch (smsError) {
      smsOutcome = 'error';
      logger.error('Error processing SSL SMS notifications:', smsError);
    }

    // Single summary log: only emit when something was actually delivered
    const anythingDelivered = webhookStats.sent > 0 || emailOutcome === 'sent' || smsOutcome === 'sent';
    if (anythingDelivered) {
      logger.info(`SSL ALERT: ${website.name} ${previousState}->${currentState} (${eventType}) wh=${webhookStats.sent}/${webhookStats.queued}/${webhookStats.skipped} email=${emailOutcome} sms=${smsOutcome}`);
    }

    // Advance the durable alert state only when we're confident the user has
    // been notified of `currentState`: either we delivered an alert now, or a
    // recent alert for this check+event was throttled (one already went out —
    // e.g. from the scheduled refresh writer racing the per-check probe).
    // Otherwise leave it unchanged so the transition is retried next cycle —
    // that is what makes a missed warning impossible rather than merely unlikely.
    const recentlyNotified = emailOutcome === 'throttle' || smsOutcome === 'throttle';
    const nextAlertedState: SSLAlertState | undefined =
      (anythingDelivered || recentlyNotified) ? currentState : undefined;

    return { ...emailResult, nextAlertedState };
  } catch (error) {
    logger.error("Error in triggerSSLAlert:", error);
    return { delivered: false, reason: 'error' };
  }
}

// ============================================================================
// TEST HOOKS
// ============================================================================

export const __alertTestHooks = {
  calculateDeliveryBackoff: helpers.calculateDeliveryBackoff,
  evaluateDeliveryState: helpers.evaluateDeliveryState,
  recordDeliveryFailure: helpers.recordDeliveryFailure,
  markDeliverySuccess: helpers.markDeliverySuccess,
  createWebhookRetryRecord: webhookModule.createWebhookRetryRecord,
  recordStatusTransition,
  isSystemHealthGateTripped,
  resetSystemHealthGate: (): void => {
    systemHealthGate.downFlips.clear();
    systemHealthGate.trippedAt = null;
    systemHealthGate.notified = false;
    systemHealthGate.lastTripStats = null;
  },
};
