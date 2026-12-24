/**
 * Pure helpers for the per-channel alert retry bookkeeping.
 *
 * Extracted from checks.ts so the (subtle, regression-prone) retry-flag logic
 * can be unit-tested in isolation — mirroring the ssl-alert-state.ts pattern.
 *
 * Background — the "deferred alert dropped" bug: on a single transition one
 * channel can deliver while the other is deferred. SMS has its own per-user
 * budget/throttle and can also hit a transient send error, so a down/recovery
 * alert may go out on email/webhook immediately while the SMS is deferred to a
 * retry on the next probe. The old code collapsed both channels into a single
 * `pendingUp/DownEmail` flag driven solely by the EMAIL outcome — so when email
 * succeeded it cleared the flag and the deferred SMS retry was lost forever.
 * Tracking the two channels separately fixes this.
 *
 * (The per-channel minConsecutiveEvents debounce that originally produced this
 * deferral was removed; the per-check Down-confirmation gate now handles flap
 * suppression. The budget/throttle/send-error deferral shape remains.)
 */

import type { AlertResult } from './alert';

export type AlertReason =
  | 'flap' | 'settings' | 'missingRecipient' | 'throttle'
  | 'none' | 'error' | 'maintenance_mode' | 'system_health_gate'
  | 'check_disabled' | 'account_unclaimed' | 'aborted' | undefined;

/** Reasons that warrant a follow-up retry based on the reason ALONE.
 *  `settings`/`missingRecipient`/`maintenance_mode`/`check_disabled` are
 *  deliberate suppressions and are NOT retried.
 *
 *  `system_health_gate` is deliberately absent here but IS retried — via the
 *  explicit per-channel flags (emailNeedsRetry/smsNeedsRetry/webhooksNeedRetry)
 *  that triggerAlert attaches to every gate-suppressed result. The gate can't
 *  distinguish an exit1-side false-alarm storm from a mass REAL outage (a big
 *  CDN outage downs 50+ customers at once), so its suppression must defer
 *  alerts, not drop them. It can't live in this reason-based check because the
 *  reason axis is email-centric and skip-blind: a gate hit on an SMS-only
 *  retry must not re-arm the already-delivered email channel. */
export const shouldRetryAlert = (reason?: AlertReason): boolean =>
  reason === 'flap' || reason === 'error' || reason === 'throttle';

/**
 * Oldest owed UP alert that is still sent. The hourly budget opens again after
 * at most an hour, and most checks run again within the ten minutes on top, so
 * whatever an hourly limit or a provider outage held back still arrives.
 */
export const OWED_UP_MAX_AGE_MS = 70 * 60 * 1000;

/**
 * True when an owed UP alert is old news and must be dropped instead of
 * retried. Without an end, an account at its monthly mail limit retried every
 * owed UP on every probe, and weeks old recoveries would have gone out the
 * moment the limit reset. An owed DOWN has no such end: it is still true while
 * the check is down.
 *
 * The age counts from the newest of the two times stored on the check: when
 * the UP was first owed, and when the status last changed (flags from before
 * 2026-12-24 that only a text or webhook was owed on hold no time of their
 * own). A flag with neither time is of unknown age and counts as old: every
 * new flag gets one. A check that runs rarely always gets one retry.
 */
export function isOwedUpTooOld(
  check: { pendingUpSince?: number | null; lastStatusChange?: number | null; checkFrequency?: number | null },
  now: number,
): boolean {
  const owedSince = Math.max(Number(check.pendingUpSince) || 0, Number(check.lastStatusChange) || 0);
  if (owedSince <= 0) return true;
  const intervalMs = Math.max(0, Number(check.checkFrequency) || 0) * 60_000;
  return now - owedSince > Math.max(OWED_UP_MAX_AGE_MS, intervalMs * 1.5);
}

/** The mutable subset of fields applyPendingRetryFlags writes. */
export interface PendingRetryFlags {
  pendingDownEmail?: boolean;
  pendingDownSince?: number | null;
  pendingUpEmail?: boolean;
  pendingUpSince?: number | null;
  pendingDownSms?: boolean;
  pendingUpSms?: boolean;
  pendingDownWebhooks?: boolean;
  pendingUpWebhooks?: boolean;
}

/** Apply pending email/SMS retry flags based on an alert result.
 *  Handles the case where webhooks succeeded but email/SMS need retry —
 *  sets pendingUp/DownEmail and pendingUp/DownSms so the next check cycle
 *  retries with skipWebhooks to avoid duplicate webhook delivery.
 *
 *  Email and SMS are tracked on SEPARATE flags because a single transition can
 *  satisfy one channel while the other is still deferred — e.g. a recovery where
 *  email sends immediately but SMS is blocked by its per-user budget/throttle
 *  (or a transient send error) and must retry on the next probe. Collapsing both
 *  into one flag silently dropped the still-pending channel's retry (the
 *  "deferred alert dropped" bug). `result.reason` is email-centric, so it only
 *  feeds the email flag; smsNeedsRetry is the authoritative SMS signal. */
export function applyPendingRetryFlags(
  updateData: PendingRetryFlags & Record<string, unknown>,
  result: AlertResult,
  status: string,
  now: number,
  check: { pendingDownSince?: number | null; pendingUpSince?: number | null },
): void {
  // When delivered=true, triggerAlert returns no `reason`, so shouldRetryAlert
  // is false and this reduces to plain emailNeedsRetry — preserving the prior
  // "delivered && !emailNeedsRetry ⇒ clear" semantics while adding the SMS axis.
  const emailNeedsRetry = Boolean(result.emailNeedsRetry) || shouldRetryAlert(result.reason);
  const smsNeedsRetry = result.smsNeedsRetry === true;
  // Webhooks are re-driven ONLY when they were never dispatched at all (gate
  // suppression / pre-dispatch crash — see AlertResult.webhooksNeedRetry).
  // Dispatched-but-failed webhooks belong to the webhook retry queue.
  const webhooksNeedRetry = result.webhooksNeedRetry === true;
  if (status === "offline") {
    if (emailNeedsRetry) {
      updateData.pendingDownEmail = true;
      if (!check.pendingDownSince) updateData.pendingDownSince = now;
    } else {
      updateData.pendingDownEmail = false;
      updateData.pendingDownSince = null;
    }
    updateData.pendingDownSms = smsNeedsRetry;
    updateData.pendingDownWebhooks = webhooksNeedRetry;
    // Down again: an UP still owed from before is moot. The scheduled path
    // clears these itself, manual checks rely on it here. A stale
    // pendingUpSince would make the next UP look old.
    updateData.pendingUpEmail = false;
    updateData.pendingUpSince = null;
    updateData.pendingUpSms = false;
    updateData.pendingUpWebhooks = false;
  } else if (status === "online") {
    updateData.pendingUpEmail = emailNeedsRetry;
    // One clock for all channels: isOwedUpTooOld needs it whichever is owed.
    if (!emailNeedsRetry && !smsNeedsRetry && !webhooksNeedRetry) {
      updateData.pendingUpSince = null;
    } else if (!check.pendingUpSince) {
      updateData.pendingUpSince = now;
    }
    updateData.pendingUpSms = smsNeedsRetry;
    updateData.pendingUpWebhooks = webhooksNeedRetry;
  }
}
