import { AsyncLocalStorage } from 'node:async_hooks';
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { Website, WebhookEvent, DnsChange } from './types';
import { CONFIG } from './config';
import { CLERK_SECRET_KEY_PROD } from './env';
import { createClerkClient } from '@clerk/backend';
import {
  DeliveryFailureMeta,
  AlertContext,
  EmailSendFn,
  formatDateForCheck,
  formatDateOnlyForCheck,
  formatStatusCode,
  emitAlertMetric,
  escapeHtml,
  maskEmail,
  evaluateDeliveryState,
  markDeliverySuccess,
  recordDeliveryFailure,
  getEmailTrackerKey,
  getThrottleWindowStart,
} from './alert-helpers';
import {
  acquireEmailThrottleSlot,
  acquireUserEmailBudget,
  acquireUserEmailMonthlyBudget,
  emailMonthlyBudgetWindowCache,
  refundEmailBudgetUnits,
  releaseEmailThrottleSlot,
  type ThrottleSlotRef,
} from './alert-throttle';
import {
  emailCapWarningDedupKey,
  shouldWarnEmailCap,
} from './email-cap-warning-policy';
import { isEmailSuppressedCached } from './email-suppression';
import { sendTransactionalEmail as sendViaProvider, TransactionalEmailError, type TransactionalEmailInput } from './email-send';
import { getEmailProviderSettings, resolveProvider } from './email-provider-settings';
import { isCertainlyUnsent } from './budget-count-policy';
import { formatDowntime } from './down-reminder';

// ============================================================================
// OUTPUT ENCODING
// ============================================================================

export { escapeHtml };

/** An escaped href for a check URL: http and https only, anything else is inert. */
export const safeHref = (value: unknown): string => {
  const url = String(value ?? '').trim();
  return /^https?:\/\//i.test(url) ? escapeHtml(url) : '#';
};

/** Subjects are headers: no line breaks, and a sane length. */
export const cleanSubject = (value: string): string =>
  value.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 250);

// ============================================================================
// BOUNCE SUPPRESSION GATE
// ============================================================================

/**
 * Skip recipients Resend told us are bouncing (see emailSuppressions /
 * resend-webhook.ts). Returns true when the send should be skipped.
 * Fails open — a lookup error never blocks an alert.
 *
 * The gate is provider-independent: it blocks the address whichever provider
 * the flag routes to. The *feed* is not — Day3 v1 has no bounce webhook, so
 * while traffic sits on Day3 this list stops learning about new bad addresses.
 * See email-send.ts for how a Day3 suppression rejection is handled.
 */
const skipIfSuppressed = async (toEmail: string, eventType: WebhookEvent | string): Promise<boolean> => {
  const suppressed = await isEmailSuppressedCached(toEmail);
  if (suppressed) {
    logger.info(`Skipping email to suppressed (bouncing) address`, { toEmail: maskEmail(toEmail), eventType });
    emitAlertMetric('email_suppressed_bounce', { toEmail: maskEmail(toEmail), eventType });
  }
  return suppressed;
};

// ============================================================================
// FAILURE TRACKER
// ============================================================================

export const emailFailureTracker = new Map<string, DeliveryFailureMeta>();

// ============================================================================
// EMAIL SEND WITH GUARDS
// ============================================================================

export const sendEmailWithGuards = async (
  trackerKey: string,
  eventType: WebhookEvent,
  sendFn: EmailSendFn
): Promise<'sent' | 'skipped' | 'failed'> => {
  const state = evaluateDeliveryState(emailFailureTracker, trackerKey);

  if (state === 'skipped') {
    emitAlertMetric('email_deferred', { key: trackerKey, eventType });
    return 'skipped';
  }

  if (state === 'dropped') {
    emitAlertMetric('email_dropped', { key: trackerKey, eventType });
    return 'failed';
  }

  try {
    await sendFn();
    markDeliverySuccess(emailFailureTracker, trackerKey);
    emitAlertMetric('email_sent', { key: trackerKey, eventType });
    return 'sent';
  } catch (error) {
    recordDeliveryFailure(emailFailureTracker, trackerKey, error);
    logger.error(`Failed to send email for ${trackerKey} (${eventType})`, error);
    emitAlertMetric('email_failed', { key: trackerKey, eventType });
    return 'failed';
  }
};

// ============================================================================
// DELIVER EMAIL ALERT (with throttle + budget guards)
// ============================================================================

// Resolve the check's cached userTier to the budget lookup tier.
// Legacy values migrate: premium → nano, scale/agency → pro.
const resolveEmailBudgetTier = (website: Website): 'free' | 'indie' | 'nano' | 'pro' => {
  const rawTier = website.userTier as unknown;
  return rawTier === 'pro' || rawTier === 'agency' || rawTier === 'scale' ? 'pro'
    : rawTier === 'nano' || rawTier === 'premium' ? 'nano'
    : rawTier === 'indie' ? 'indie'
    : 'free';
};

/**
 * Hard ceiling on the addresses one alert mails. The budget is one unit per
 * alert whatever the list length (the hourly budget equals the tier's check
 * count on purpose, so an outage of every check still alerts on each one), so
 * this ceiling is what stops one alert mailing an unbounded list. The settings
 * callable caps new lists far below it; no normal account reaches it.
 */
export const MAX_EMAIL_RECIPIENTS_PER_ALERT = 25;

/**
 * The recipients one alert mails: the list in stored order, cut at the hard
 * ceiling. Spends no budget and never returns an empty list for a non-empty
 * input.
 */
export const capEmailRecipients = (website: Website, recipients: string[]): string[] => {
  if (recipients.length <= MAX_EMAIL_RECIPIENTS_PER_ALERT) return recipients;
  logger.warn(`Email recipients cut to the per-alert ceiling for user ${website.userId}: ${MAX_EMAIL_RECIPIENTS_PER_ALERT}/${recipients.length} mailed`);
  emitAlertMetric('email_recipients_ceiling_cut', { userId: website.userId, sent: MAX_EMAIL_RECIPIENTS_PER_ALERT, total: recipients.length });
  return recipients.slice(0, MAX_EMAIL_RECIPIENTS_PER_ALERT);
};

// Mails that went out, or may have, during one deliverEmailAlert call. An alert
// to several addresses throws at the first one that fails, so a failed delivery
// can still have mailed someone. And a timeout says nothing about whether the
// provider took the mail. In both cases the budget unit stays spent, so mails
// that do go out can never escape the limit.
const possibleMails = new AsyncLocalStorage<{ count: number }>();

const sendTransactionalEmail = async (input: TransactionalEmailInput) => {
  // Cached, and the send reads the same settings.
  const primary = resolveProvider(await getEmailProviderSettings(), input.category, input.to);
  try {
    const result = await sendViaProvider(input);
    notePossibleMail();
    return result;
  } catch (error) {
    const refusal = error instanceof TransactionalEmailError ? error : null;
    if (!isCertainlyUnsent(refusal, primary)) notePossibleMail();
    throw error;
  }
};

/** Counts one mail that may have gone out. Exported for tests with a fake `send`. */
export const notePossibleMail = (): void => {
  const scope = possibleMails.getStore();
  if (scope) scope.count += 1;
};

export const deliverEmailAlert = async ({
  website,
  eventType,
  context,
  send,
  budgetShare = 1,
  shouldAbort,
}: {
  website: Website;
  eventType: WebhookEvent;
  context?: AlertContext;
  send: EmailSendFn;
  /**
   * Asked once, right before the provider send. True means the caller has
   * given up on this alert (an abandoned check invocation): nothing is sent,
   * the throttle slot and budget units taken above are handed back, and the
   * result is 'aborted'. Only callers that pass it can get that result.
   */
  shouldAbort?: () => boolean;
  /**
   * Share (0 to 1) of the hourly and monthly budgets this send may use. Real
   * alerts use all of it; "still down" reminders pass less so they stop early
   * and leave room for the alerts that matter.
   */
  budgetShare?: number;
}): Promise<'sent' | 'throttled' | 'error' | 'aborted'> => {
  const share = budgetShare > 0 && budgetShare < 1 ? budgetShare : 1;
  const capFor = (max: number) => (share < 1 ? Math.max(1, Math.floor(max * share)) : max);
  const throttleSlot: ThrottleSlotRef = {};
  const throttleAllowed = await acquireEmailThrottleSlot(
    website.userId,
    website.id,
    eventType,
    context?.throttleCache,
    throttleSlot
  );
  if (!throttleAllowed) {
    emitAlertMetric('email_throttled', { userId: website.userId, eventType });
    return 'throttled';
  }

  const emailTier = resolveEmailBudgetTier(website);

  const budgetAllowed = await acquireUserEmailBudget(
    website.userId,
    CONFIG.EMAIL_USER_BUDGET_WINDOW_MS,
    capFor(CONFIG.getEmailBudgetMaxPerWindowForTier(emailTier)),
    context?.budgetCache
  );
  if (!budgetAllowed) {
    emitAlertMetric('email_budget_blocked', { userId: website.userId, eventType });
    return 'throttled';
  }

  const monthlyAllowed = await acquireUserEmailMonthlyBudget(
    website.userId,
    CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS,
    capFor(CONFIG.getEmailMonthlyBudgetMaxPerWindowForTier(emailTier)),
    context?.emailMonthlyBudgetCache
  );
  if (!monthlyAllowed) {
    emitAlertMetric('email_monthly_budget_blocked', { userId: website.userId, eventType });
    // A reminder stopping at its reduced cap is not the user's limit: no notice.
    if (share < 1) return 'throttled';
    // Fire-and-forget: notify user they hit their monthly email limit
    sendLimitReachedEmail(
      website.userId,
      emailTier,
      'email',
      CONFIG.getEmailMonthlyBudgetMaxPerWindowForTier(emailTier)
    ).catch(() => {});
    return 'throttled';
  }

  // 80% heads-up: real alerts only, fire-and-forget, deduped per window.
  if (share >= 1) {
    const cap = CONFIG.getEmailMonthlyBudgetMaxPerWindowForTier(emailTier);
    const used = emailMonthlyBudgetWindowCache.get(website.userId)?.count;
    if (typeof used === 'number' && shouldWarnEmailCap(used, cap)) {
      sendLimitWarningEmail(website.userId, emailTier, cap, used).catch(() => {});
    }
  }

  // The throttle create and the budget steps above are Firestore calls with
  // no deadline. An invocation abandoned while parked there must not mail a
  // stale alert once they return, and must not leave the slot occupied for
  // the real alert that follows the recheck.
  if (shouldAbort?.()) {
    releaseEmailThrottleSlot(throttleSlot, context?.throttleCache);
    refundEmailBudgetUnits(website.userId, context);
    emitAlertMetric('email_aborted', { userId: website.userId, eventType });
    return 'aborted';
  }

  const trackerKey = getEmailTrackerKey(website.userId, website.id, eventType);
  const possible = { count: 0 };
  const deliveryState = await possibleMails.run(possible, () => sendEmailWithGuards(trackerKey, eventType, send));

  if (deliveryState === 'sent') {
    return 'sent';
  }

  // Nothing left the building (provider said no, or the target is in backoff),
  // and the alert is retried on a later probe. Without this, every retry of one
  // alert spent another unit of the customer's monthly limit. The throttle slot
  // stays taken: it is what spaces the retries out.
  if (possible.count === 0) refundEmailBudgetUnits(website.userId, context);

  return 'error';
};

// ============================================================================
// SEND STATUS EMAIL NOTIFICATION
// ============================================================================

export async function sendEmailNotification(
  toEmail: string,
  website: Website,
  eventType: WebhookEvent,
  previousStatus: string,
  emailFormat: 'html' | 'text' = 'html',
  extras?: {
    /** When the outage began (ms). Recovery: total downtime. Reminder: time down so far. */
    downSince?: number;
    /** A "still down" reminder rather than the DOWN transition alert. */
    reminder?: boolean;
  }
): Promise<void> {
  if (await skipIfSuppressed(toEmail, eventType)) return;

  const statusLabel = website.detailedStatus || website.status;
  const isReminder = extras?.reminder === true && eventType === 'website_down';
  const downtimeLabel = typeof extras?.downSince === 'number' && extras.downSince > 0
    && (isReminder || eventType === 'website_up')
    ? formatDowntime(Date.now() - extras.downSince)
    : null;
  const downtimeFieldLabel = isReminder ? 'Down for' : 'Downtime';
  const reminderFooter = 'This is a reminder because the check is still down. You will get one more email when it recovers. Turn reminders off under Email Alerts in your Exit1 settings.';

  const subject = cleanSubject(isReminder
    ? (downtimeLabel
      ? `STILL DOWN: ${website.name} has been down for ${downtimeLabel}`
      : `STILL DOWN: ${website.name} is still DOWN`)
    : eventType === 'website_down'
      ? `ALERT: ${website.name} is DOWN`
      : eventType === 'website_up'
        ? (downtimeLabel
          ? `RESOLVED: ${website.name} is UP (down for ${downtimeLabel})`
          : `RESOLVED: ${website.name} is UP`)
        : `NOTICE: ${website.name} alert`);

  const downtimeHtml = downtimeLabel
    ? `<div><strong>${downtimeFieldLabel}:</strong> <span style="color:${isReminder ? '#f87171' : '#86efac'}">${escapeHtml(downtimeLabel)}</span> <span style="color:#94a3b8">(since ${escapeHtml(formatDateForCheck(new Date(extras!.downSince!), website.timezone))})</span></div>`
    : '';

  // Build response time info (informational only)
  let responseTimeHtml = '';
  if (website.responseTime) {
    responseTimeHtml = `<div><strong>Response Time:</strong> <span style="color:#38bdf8">${escapeHtml(website.responseTime)}ms</span></div>`;
  }

  // Build status code info (skip for ping/websocket checks — status code is meaningless for these protocols)
  let statusCodeHtml = '';
  const skipStatusCode = website.type === 'ping' || website.type === 'websocket';
  const statusCodeLabel = skipStatusCode ? null : formatStatusCode(website.lastStatusCode);
  if (statusCodeLabel) {
    statusCodeHtml = `<div><strong>Status Code:</strong> <span style="color:#38bdf8">${escapeHtml(statusCodeLabel)}</span></div>`;
  }

  // Build error reason (especially useful for ping checks: "Host Unreachable" vs "Timeout")
  let errorHtml = '';
  if (website.lastError && eventType === 'website_down') {
    const safeError = escapeHtml(website.lastError);
    errorHtml = `<div><strong>Error:</strong> <span style="color:#f87171">${safeError}</span></div>`;
  }

  // Build target IP info (helps identify which resolved IP failed for multi-IP hosts)
  let targetIpHtml = '';
  if (website.targetIp) {
    targetIpHtml = `<div><strong>Target IP:</strong> <span style="color:#38bdf8">${escapeHtml(website.targetIp)}</span></div>`;
  }

  // Phase 2 multi-region: when both regions agree the target is offline,
  // show that as extra confidence in the alert. Only render on website_down
  // events when the most-recent peer probe reachable=true and status=offline.
  let peerConfirmedHtml = '';
  if (
    eventType === 'website_down' &&
    website.peerReachable === true &&
    website.peerStatus === 'offline' &&
    website.peerRegion
  ) {
    peerConfirmedHtml = `<div style="margin-top:6px;padding:6px 10px;border-radius:6px;background:rgba(34,197,94,0.08);border:1px solid rgba(34,197,94,0.25);color:#86efac;font-size:13px"><strong>Confirmed by peer region (${escapeHtml(website.peerRegion)}):</strong> both regions reporting DOWN.</div>`;
  }

  // Build latency breakdown + bottleneck highlight
  const timings = {
    dns: website.dnsMs,
    connect: website.connectMs,
    tls: website.tlsMs,
    ttfb: website.ttfbMs,
  };
  const hasTimings = Object.values(timings).some(v => typeof v === 'number');

  // Determine the bottleneck (highest value) if any timing is notably high
  let bottleneckHtml = '';
  let timingsHtml = '';
  if (hasTimings) {
    const timingEntries: { label: string; key: string; value: number }[] = [
      { label: 'DNS', key: 'dns', value: timings.dns ?? 0 },
      { label: 'Connect', key: 'connect', value: timings.connect ?? 0 },
      { label: 'TLS', key: 'tls', value: timings.tls ?? 0 },
      { label: 'TTFB', key: 'ttfb', value: timings.ttfb ?? 0 },
    ];

    // Find the bottleneck: the phase contributing most to total latency
    const totalTimings = timingEntries.reduce((s, t) => s + t.value, 0);
    const bottleneck = timingEntries.reduce((max, t) => t.value > max.value ? t : max, timingEntries[0]);

    // Show bottleneck if it accounts for > 50% of total and is > 200ms
    if (bottleneck.value > 200 && totalTimings > 0 && bottleneck.value / totalTimings > 0.5) {
      bottleneckHtml = `<div><strong>Latency Bottleneck:</strong> <span style="color:#f59e0b;font-weight:600">${bottleneck.label} ${Math.round(bottleneck.value)}ms</span></div>`;
    }

    // Build the timing breakdown row
    const timingParts = timingEntries
      .filter(t => typeof (timings as Record<string, number | undefined>)[t.key] === 'number')
      .map(t => {
        const isBottleneck = t === bottleneck && bottleneckHtml !== '';
        const color = isBottleneck ? '#f59e0b' : '#38bdf8';
        return `<span style="color:${color}">${t.label} ${Math.round(t.value)}ms</span>`;
      });

    timingsHtml = `<div style="margin-top:8px;padding:8px 10px;border-radius:6px;background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.1);font-size:13px">
      <strong style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:0.5px">Latency Breakdown</strong>
      <div style="margin-top:4px">${timingParts.join(' &nbsp;·&nbsp; ')}</div>
    </div>`;
  }

  const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
  const incidentUrl = `${baseUrl}/logs?check=${encodeURIComponent(website.id)}`;
  const billingUrl = `${baseUrl}/billing`;

  // Show SMS upsell only for free tier users
  const isFreeTier = !website.userTier || website.userTier === 'free';

  if (emailFormat === 'text') {
    // Plain text version for ticket systems and users who prefer plain text
    const lines: string[] = [
      subject,
      '='.repeat(subject.length),
      '',
      formatDateForCheck(new Date(), website.timezone),
      '',
      `Site: ${website.name}`,
      `URL: ${website.url}`,
      `Current Status: ${statusLabel}`,
    ];
    if (downtimeLabel) {
      lines.push(`${downtimeFieldLabel}: ${downtimeLabel} (since ${formatDateForCheck(new Date(extras!.downSince!), website.timezone)})`);
    }
    if (website.responseTime) lines.push(`Response Time: ${website.responseTime}ms`);
    if (statusCodeLabel) lines.push(`Status Code: ${statusCodeLabel}`);
    if (website.lastError && eventType === 'website_down') lines.push(`Error: ${website.lastError}`);
    if (website.targetIp) lines.push(`Target IP: ${website.targetIp}`);
    lines.push(`Previous Status: ${previousStatus}`);
    if (
      eventType === 'website_down' &&
      website.peerReachable === true &&
      website.peerStatus === 'offline' &&
      website.peerRegion
    ) {
      lines.push(`Confirmed by peer region (${website.peerRegion}): both regions reporting DOWN.`);
    }

    // Latency breakdown
    if (hasTimings) {
      const timingEntries = [
        { label: 'DNS', value: timings.dns },
        { label: 'Connect', value: timings.connect },
        { label: 'TLS', value: timings.tls },
        { label: 'TTFB', value: timings.ttfb },
      ];
      const totalTimings = timingEntries.reduce((s, t) => s + (t.value ?? 0), 0);
      const bottleneck = timingEntries.reduce((max, t) => (t.value ?? 0) > (max.value ?? 0) ? t : max, timingEntries[0]);
      if ((bottleneck.value ?? 0) > 200 && totalTimings > 0 && (bottleneck.value ?? 0) / totalTimings > 0.5) {
        lines.push(`Latency Bottleneck: ${bottleneck.label} ${Math.round(bottleneck.value ?? 0)}ms`);
      }
      lines.push('');
      lines.push('Latency Breakdown:');
      timingEntries
        .filter(t => typeof t.value === 'number')
        .forEach(t => lines.push(`  ${t.label}: ${Math.round(t.value!)}ms`));
    }

    lines.push('', `View incident: ${incidentUrl}`);
    if (isReminder) lines.push('', reminderFooter);
    lines.push('', 'Manage email alerts in your Exit1 settings.');

    const text = lines.join('\n');
    await sendTransactionalEmail({
      to: toEmail,
      subject,
      text,
      category: 'alerts',
      meta: { checkId: website.id, userId: website.userId, eventType },
    });
  } else {
    const html = `
    <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
      <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
        <h2 style="margin:0 0 8px 0">${escapeHtml(subject)}</h2>
        <p style="margin:0 0 12px 0;color:#94a3b8">${escapeHtml(formatDateForCheck(new Date(), website.timezone))}</p>
        <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(14,165,233,0.08);border:1px solid rgba(14,165,233,0.2)">
          <div><strong>Site:</strong> ${escapeHtml(website.name)}</div>
          <div><strong>URL:</strong> <a href="${safeHref(website.url)}" style="color:#38bdf8">${escapeHtml(website.url)}</a></div>
          <div><strong>Current Status:</strong> ${escapeHtml(statusLabel)}</div>
          ${downtimeHtml}
          ${responseTimeHtml}
          ${statusCodeHtml}
          ${errorHtml}
          ${targetIpHtml}
          ${bottleneckHtml}
          <div><strong>Previous Status:</strong> ${escapeHtml(previousStatus)}</div>
          ${peerConfirmedHtml}
        </div>
        ${timingsHtml}
        <div style="margin:16px 0 0 0;text-align:center">
          <table role="presentation" style="width:100%;border-collapse:collapse">
            <tr>
              <td style="width:50%;padding:0 4px 0 0">
                <a href="${incidentUrl}" style="display:block;padding:10px 12px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500;text-align:center">Go to Incident</a>
              </td>
              ${isFreeTier ? `<td style="width:50%;padding:0 0 0 4px">
                <a href="${billingUrl}" style="display:block;padding:10px 12px;background:rgba(148,163,184,0.1);color:#38bdf8;text-decoration:none;border-radius:12px;font-weight:500;text-align:center;border:1px solid rgba(148,163,184,0.2)">Get SMS on next incident</a>
              </td>` : ''}
            </tr>
          </table>
        </div>
        <div style="margin:16px 0 0 0;padding:12px;border-radius:8px;background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.1)">
          <p style="margin:0;color:#94a3b8;font-size:14px"><strong style="color:#e2e8f0">Tip:</strong> You can add a comment to this incident to track what happened or note the resolution. <a href="${incidentUrl}" style="color:#38bdf8;text-decoration:none">Add a comment on the logs page</a>.</p>
        </div>
        ${isReminder ? `<p style="margin:16px 0 0 0;color:#94a3b8;font-size:14px">${reminderFooter}</p>` : ''}
        <p style="margin:16px 0 0 0;color:#94a3b8;font-size:14px">Manage email alerts in your Exit1 settings.</p>
      </div>
    </div>
  `;

    await sendTransactionalEmail({
      to: toEmail,
      subject,
      html,
      category: 'alerts',
      meta: { checkId: website.id, userId: website.userId, eventType },
    });
  }
}

// ============================================================================
// SEND SSL EMAIL NOTIFICATION
// ============================================================================

export async function sendSSLEmailNotification(
  toEmail: string,
  website: Website,
  eventType: WebhookEvent,
  sslCertificate: {
    valid: boolean;
    issuer?: string;
    subject?: string;
    validFrom?: number;
    validTo?: number;
    daysUntilExpiry?: number;
    error?: string;
  },
  emailFormat: 'html' | 'text' = 'html'
): Promise<void> {
  if (await skipIfSuppressed(toEmail, eventType)) return;

  const subject = cleanSubject(
    eventType === 'ssl_error'
      ? `SSL ERROR: ${website.name} certificate is invalid`
      : sslCertificate.daysUntilExpiry !== undefined
        ? `SSL WARNING: ${website.name} certificate expires in ${sslCertificate.daysUntilExpiry} ${sslCertificate.daysUntilExpiry === 1 ? 'day' : 'days'}`
        : `SSL WARNING: ${website.name} certificate expires soon`);

  const formatDate = (timestamp?: number) => formatDateOnlyForCheck(timestamp, website.timezone);

  const sslDetails = `
    <div style="margin:8px 0;padding:8px;border-radius:6px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2)">
      <div><strong>Certificate Status:</strong> ${sslCertificate.valid ? 'Valid' : 'Invalid'}</div>
      ${sslCertificate.issuer ? `<div><strong>Issuer:</strong> ${escapeHtml(sslCertificate.issuer)}</div>` : ''}
      ${sslCertificate.subject ? `<div><strong>Subject:</strong> ${escapeHtml(sslCertificate.subject)}</div>` : ''}
      ${sslCertificate.validFrom ? `<div><strong>Valid From:</strong> ${escapeHtml(formatDate(sslCertificate.validFrom))}</div>` : ''}
      ${sslCertificate.validTo ? `<div><strong>Valid Until:</strong> ${escapeHtml(formatDate(sslCertificate.validTo))}</div>` : ''}
      ${sslCertificate.daysUntilExpiry !== undefined ? `<div><strong>Days Until Expiry:</strong> ${escapeHtml(sslCertificate.daysUntilExpiry)}</div>` : ''}
      ${sslCertificate.error ? `<div><strong>Error:</strong> ${escapeHtml(sslCertificate.error)}</div>` : ''}
    </div>
  `;

  if (emailFormat === 'text') {
    const lines: string[] = [
      subject,
      '='.repeat(subject.length),
      '',
      formatDateForCheck(new Date(), website.timezone),
      '',
      `Site: ${website.name}`,
      `URL: ${website.url}`,
      '',
      `Certificate Status: ${sslCertificate.valid ? 'Valid' : 'Invalid'}`,
    ];
    if (sslCertificate.issuer) lines.push(`Issuer: ${sslCertificate.issuer}`);
    if (sslCertificate.subject) lines.push(`Subject: ${sslCertificate.subject}`);
    if (sslCertificate.validFrom) lines.push(`Valid From: ${formatDate(sslCertificate.validFrom)}`);
    if (sslCertificate.validTo) lines.push(`Valid Until: ${formatDate(sslCertificate.validTo)}`);
    if (sslCertificate.daysUntilExpiry !== undefined) lines.push(`Days Until Expiry: ${sslCertificate.daysUntilExpiry}`);
    if (sslCertificate.error) lines.push(`Error: ${sslCertificate.error}`);
    lines.push('', 'Manage SSL alerts in your Exit1 settings.');

    const text = lines.join('\n');
    await sendTransactionalEmail({
      to: toEmail,
      subject,
      text,
      category: 'alerts',
      meta: { checkId: website.id, userId: website.userId, eventType },
    });
  } else {
    const html = `
    <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
      <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
        <h2 style="margin:0 0 8px 0">${escapeHtml(subject)}</h2>
        <p style="margin:0 0 12px 0;color:#94a3b8">${escapeHtml(formatDateForCheck(new Date(), website.timezone))}</p>
        <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(14,165,233,0.08);border:1px solid rgba(14,165,233,0.2)">
          <div><strong>Site:</strong> ${escapeHtml(website.name)}</div>
          <div><strong>URL:</strong> <a href="${safeHref(website.url)}" style="color:#38bdf8">${escapeHtml(website.url)}</a></div>
          ${sslDetails}
        </div>
        <p style="margin:16px 0 0 0;color:#94a3b8">Manage SSL alerts in your Exit1 settings.</p>
      </div>
    </div>
  `;

    await sendTransactionalEmail({
      to: toEmail,
      subject,
      html,
      category: 'alerts',
      meta: { checkId: website.id, userId: website.userId, eventType },
    });
  }
}

// ============================================================================
// SEND DNS RECORD-CHANGE EMAIL
// ============================================================================

export async function sendDnsChangeEmail(
  toEmail: string,
  website: Website,
  changes: DnsChange[],
  eventType: WebhookEvent,
  emailFormat: 'html' | 'text' = 'html'
): Promise<void> {
  if (await skipIfSuppressed(toEmail, eventType)) return;

  const isMissing = eventType === 'dns_record_missing';
  const subject = cleanSubject(isMissing
    ? `DNS ALERT: ${website.name}, records missing`
    : `DNS ALERT: ${website.name}, records changed`);

  const esc = escapeHtml;
  const joinValues = (values: string[]) => (values.length ? esc(values.join(', ')) : '(none)');

  const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
  const incidentUrl = `${baseUrl}/logs?check=${encodeURIComponent(website.id)}`;

  if (emailFormat === 'text') {
    const lines: string[] = [
      subject,
      '='.repeat(subject.length),
      '',
      formatDateForCheck(new Date(), website.timezone),
      '',
      `Domain: ${website.url}`,
      `Check: ${website.name}`,
      '',
      'Changes:',
    ];
    for (const c of changes) {
      lines.push(`  ${c.recordType} (${c.changeType}): ${c.previousValues.join(', ') || '(none)'} -> ${c.newValues.join(', ') || '(none)'}`);
    }
    lines.push('', `View check: ${incidentUrl}`);
    lines.push('', 'Manage email alerts in your Exit1 settings.');

    const text = lines.join('\n');
    await sendTransactionalEmail({
      to: toEmail,
      subject,
      text,
      category: 'alerts',
      meta: { checkId: website.id, userId: website.userId, eventType },
    });
    return;
  }

  const changeRows = changes.map(c => `
        <div style="margin-top:6px">
          <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px"><strong style="color:#e2e8f0">${esc(c.recordType)}</strong> <span style="color:#f59e0b">(${esc(c.changeType)})</span></div>
          <div style="font-size:13px;margin-top:2px"><span style="color:#94a3b8">${joinValues(c.previousValues)}</span> <span style="color:#64748b">&rarr;</span> <span style="color:#38bdf8">${joinValues(c.newValues)}</span></div>
        </div>`).join('');

  const html = `
    <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
      <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
        <h2 style="margin:0 0 8px 0">${escapeHtml(subject)}</h2>
        <p style="margin:0 0 12px 0;color:#94a3b8">${escapeHtml(formatDateForCheck(new Date(), website.timezone))}</p>
        <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.2)">
          <div><strong>Domain:</strong> <a href="${safeHref(/^https?:\/\//i.test(String(website.url ?? '')) ? website.url : `https://${website.url}`)}" style="color:#38bdf8">${esc(website.url)}</a></div>
          <div><strong>Check:</strong> ${esc(website.name)}</div>
        </div>
        <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.1)">
          <strong style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:0.5px">${isMissing ? 'Records Missing' : 'Records Changed'}</strong>
          ${changeRows}
        </div>
        <p style="margin:12px 0 0 0;color:#94a3b8;font-size:14px">DNS monitoring re-baselines automatically after a change, so this check stays online. If the change was unexpected, investigate your DNS provider.</p>
        <div style="margin:16px 0 0 0;text-align:center">
          <a href="${incidentUrl}" style="display:inline-block;padding:10px 16px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">View check</a>
        </div>
        <p style="margin:16px 0 0 0;color:#94a3b8;font-size:14px">Manage email alerts in your Exit1 settings.</p>
      </div>
    </div>
  `;

  await sendTransactionalEmail({
    to: toEmail,
    subject,
    html,
    category: 'alerts',
    meta: { checkId: website.id, userId: website.userId, eventType },
  });
}

// ============================================================================
// LIMIT-REACHED NOTIFICATION EMAILS
// ============================================================================

// Sent once per budget window when a user's monthly email or SMS budget
// is exhausted.  Uses an in-memory Set (keyed by userId + channel +
// windowStart) so we never spam the same user within a single process
// lifetime, plus a Firestore collection with TTL for cross-instance
// dedup.

const limitNotifiedThisWindow = new Set<string>();

/**
 * Send a one-time "you've hit your notification limit" email.
 * - Free users get a CTA to upgrade to Nano.
 * - Nano users get a heads-up without the upgrade nudge.
 * Silently no-ops if we've already notified this user for this channel+window.
 */
export const sendLimitReachedEmail = async (
  userId: string,
  tier: 'free' | 'indie' | 'nano' | 'pro',
  channel: 'email' | 'sms',
  monthlyLimit: number
): Promise<void> => {
  const now = Date.now();
  const windowStart = getThrottleWindowStart(now, CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS);
  const dedupKey = `${userId}__${channel}__${windowStart}`;

  // Fast in-memory dedup
  if (limitNotifiedThisWindow.has(dedupKey)) return;

  try {
    // Cross-instance dedup via Firestore
    const db = getFirestore();
    const docRef = db.collection('limitNotifications').doc(dedupKey);
    const snap = await docRef.get();
    if (snap.exists) {
      limitNotifiedThisWindow.add(dedupKey);
      return;
    }

    // Look up user email from Clerk
    const clerkSecretKey = CLERK_SECRET_KEY_PROD.value();
    if (!clerkSecretKey) {
      logger.warn('Cannot send limit-reached email: Clerk secret key not found');
      return;
    }
    const clerkClient = createClerkClient({ secretKey: clerkSecretKey });
    let user;
    try {
      user = await clerkClient.users.getUser(userId);
    } catch (clerkError: unknown) {
      const err = clerkError as { status?: number; errors?: Array<{ code?: string }> };
      if (err?.status === 404 || err?.errors?.[0]?.code === 'resource_not_found') {
        logger.warn(`Cannot send limit-reached email: user ${userId} not found in Clerk (likely deleted)`);
        return;
      }
      throw clerkError;
    }
    const userEmail = user.primaryEmailAddress?.emailAddress || user.emailAddresses[0]?.emailAddress;
    if (!userEmail) {
      logger.warn(`Cannot send limit-reached email for user ${userId}: no email address found`);
      return;
    }

    const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
    const channelLabel = channel === 'email' ? 'email' : 'SMS';

    const subject = `Your monthly ${channelLabel} notification limit has been reached`;

    // Resolve the actual cheapest upgrade for THIS channel and tier. This was
    // hardcoded to "Nano / 1,000 emails / 20 SMS", which was wrong for Indie
    // users and went stale the moment the budgets moved.
    const nextTier = CONFIG.nextTierWithMore(tier, channel === 'email' ? 'emailMonthly' : 'smsMonthly');
    // Straight to the plan grid with the upgrade preselected. Plain /billing
    // drops a paying user on the Overview tab, which has no plan picker.
    const billingUrl = nextTier
      ? `${baseUrl}/billing?tab=plans&plan=${nextTier.tier}`
      : `${baseUrl}/billing?tab=plans`;

    // The budget is a fixed 30-day bucket aligned to the epoch, not a calendar
    // month or the billing cycle, so name the day it actually resets. Bucket
    // edges fall on 00:00 UTC.
    const resetWindowMs = channel === 'sms'
      ? CONFIG.SMS_USER_MONTHLY_BUDGET_WINDOW_MS
      : CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS;
    const resetAt = getThrottleWindowStart(now, resetWindowMs) + resetWindowMs;
    const resetDate = new Date(resetAt).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    const upgradeCta = nextTier
      ? `<div style="margin:16px 0;padding:16px;border-radius:8px;background:rgba(14,165,233,0.08);border:1px solid rgba(14,165,233,0.2)">
            <p style="margin:0 0 8px 0;color:#e2e8f0;font-weight:500">Need more notifications?</p>
            <p style="margin:0 0 12px 0;color:#94a3b8">Upgrade to the <strong style="color:#e2e8f0">${nextTier.name} plan</strong> and get up to <strong style="color:#e2e8f0">${nextTier.max.toLocaleString()} ${channel === 'email' ? 'emails' : 'SMS'}</strong> per month, plus faster check intervals, more monitors, and more webhooks.</p>
            <div style="text-align:center">
              <a href="${billingUrl}" style="display:inline-block;padding:12px 24px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">Upgrade to ${nextTier.name}</a>
            </div>
          </div>`
      : '';

    const html = `
      <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
        <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
          <h2 style="margin:0 0 8px 0">${channelLabel} Notification Limit Reached</h2>
          <p style="margin:0 0 12px 0;color:#94a3b8">${formatDateForCheck(new Date())}</p>

          <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.2)">
            <p style="margin:0;color:#e2e8f0">You've used all <strong>${monthlyLimit.toLocaleString()} ${channelLabel.toLowerCase()} notifications</strong> included in your plan for this 30-day period.</p>
          </div>

          <div style="margin:16px 0;padding:12px;border-radius:8px;background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.1)">
            <p style="margin:0 0 8px 0;color:#e2e8f0;font-weight:500">What this means:</p>
            <ul style="margin:0;padding-left:20px;color:#94a3b8">
              <li>Your monitors are still running and tracking uptime as normal</li>
              <li>New ${channelLabel.toLowerCase()} notifications will be paused until your limit resets on ${resetDate}</li>
              ${channel === 'email' && tier === 'free' ? '<li>Webhook notifications (Slack, Discord, etc.) are not affected by this limit</li>' : ''}
              ${channel === 'sms' ? '<li>Email notifications are not affected by this limit</li>' : ''}
            </ul>
          </div>

          ${upgradeCta}

          <p style="margin:16px 0 0 0;color:#94a3b8;font-size:14px">Your ${channelLabel.toLowerCase()} limit will automatically reset on ${resetDate} (UTC). You don't need to take any action to resume notifications.</p>
        </div>
      </div>
    `;

    await sendTransactionalEmail({
      to: userEmail,
      subject,
      html,
      category: 'account',
      meta: { userId, channel, tier },
    });

    // Mark as notified in Firestore with TTL so it auto-cleans
    const windowEnd = windowStart + CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS;
    await docRef.set({
      userId,
      channel,
      sentAt: now,
      expireAt: Timestamp.fromMillis(windowEnd + 24 * 60 * 60 * 1000),
    });

    limitNotifiedThisWindow.add(dedupKey);
    logger.info(`Sent ${channel} limit-reached email to ${maskEmail(userEmail)} for user ${userId} (tier=${tier}, limit=${monthlyLimit})`);
  } catch (error) {
    logger.error(`Failed to send ${channel} limit-reached email for user ${userId}:`, error);
  }
};

/**
 * One heads-up when an account has used 80% of its monthly email cap. Sent via
 * Day3 (transactional seam), at most once per account per 30-day window.
 * Dedupe: in-memory set, then a Firestore doc keyed per window. Never throws.
 */
export const sendLimitWarningEmail = async (
  userId: string,
  tier: 'free' | 'indie' | 'nano' | 'pro',
  monthlyLimit: number,
  used: number
): Promise<void> => {
  const now = Date.now();
  const windowStart = getThrottleWindowStart(now, CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS);
  const dedupKey = emailCapWarningDedupKey(userId, windowStart);
  if (limitNotifiedThisWindow.has(dedupKey)) return;

  try {
    const db = getFirestore();
    const docRef = db.collection('limitNotifications').doc(dedupKey);
    const snap = await docRef.get();
    if (snap.exists) {
      limitNotifiedThisWindow.add(dedupKey);
      return;
    }

    const clerkSecretKey = CLERK_SECRET_KEY_PROD.value();
    if (!clerkSecretKey) {
      logger.warn('Cannot send email-cap warning: Clerk secret key not found');
      return;
    }
    const clerkClient = createClerkClient({ secretKey: clerkSecretKey });
    let user;
    try {
      user = await clerkClient.users.getUser(userId);
    } catch (clerkError: unknown) {
      const err = clerkError as { status?: number; errors?: Array<{ code?: string }> };
      if (err?.status === 404 || err?.errors?.[0]?.code === 'resource_not_found') return;
      throw clerkError;
    }
    const userEmail = user.primaryEmailAddress?.emailAddress || user.emailAddresses[0]?.emailAddress;
    if (!userEmail) return;

    const baseUrl = process.env.FRONTEND_URL || 'https://app.exit1.dev';
    const nextTier = CONFIG.nextTierWithMore(tier, 'emailMonthly');
    const billingUrl = nextTier
      ? `${baseUrl}/billing?tab=plans&plan=${nextTier.tier}`
      : `${baseUrl}/billing?tab=plans`;
    const resetWindowMs = CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS;
    const resetDate = new Date(windowStart + resetWindowMs).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    const upgradeCta = nextTier
      ? `<p style="margin:12px 0;color:#94a3b8">The <strong style="color:#e2e8f0">${nextTier.name} plan</strong> includes up to <strong style="color:#e2e8f0">${nextTier.max.toLocaleString()} emails</strong> per month.</p>
         <div style="text-align:center"><a href="${billingUrl}" style="display:inline-block;padding:12px 24px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">Upgrade to ${nextTier.name}</a></div>`
      : '';

    const html = `
      <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
        <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
          <h2 style="margin:0 0 8px 0">You have used 80% of your monthly emails</h2>
          <p style="margin:0 0 12px 0;color:#e2e8f0">${used.toLocaleString()} of ${monthlyLimit.toLocaleString()} alert emails are used in this 30-day period. Once the limit is hit, new email alerts pause until it resets on ${resetDate} (UTC). Your monitors keep running.</p>
          ${upgradeCta}
        </div>
      </div>
    `;

    await sendTransactionalEmail({
      to: userEmail,
      subject: 'You have used 80% of your monthly alert emails',
      html,
      category: 'account',
      meta: { userId, channel: 'email_warn80', tier },
    });

    await docRef.set({
      userId,
      channel: 'email_warn80',
      sentAt: now,
      expireAt: Timestamp.fromMillis(windowStart + resetWindowMs + 24 * 60 * 60 * 1000),
    });
    limitNotifiedThisWindow.add(dedupKey);
    logger.info(`Sent email-cap 80% warning to user ${userId} (tier=${tier}, used=${used}, limit=${monthlyLimit})`);
  } catch (error) {
    logger.error(`Failed to send email-cap warning for user ${userId}:`, error);
  }
};

