/**
 * Pure rules for a check invocation its caller has given up on.
 *
 * The VPS runner bounds every processOneCheck call (CHECK_INVOCATION_TIMEOUT_MS)
 * and aborts the invocation's signal when the bound is hit. The check is then
 * rescheduled, but the abandoned invocation keeps running in the background
 * until its parked await settles. Two things used to go wrong there:
 *
 *   1. It could still SEND an alert. On 2026-12-09 the EU runner lost its
 *      network; 16 invocations sat in the alert path's Firestore read for more
 *      than 120s, were abandoned, and mailed their DOWN the moment the network
 *      came back.
 *   2. It then dropped its status write (the "abandoned invocations publish
 *      nothing" guard), so the check stayed "online" everywhere. The next
 *      healthy probe saw online -> online and the customer never got an UP.
 *
 * The invariant these helpers protect: a delivered alert and the stored status
 * always agree. An abandoned invocation starts no new alert channel, and if a
 * channel delivered anyway (a send already in flight, or a webhook handed to
 * the retry queue), the state it announced is published after all.
 *
 * Kept free of firebase imports so it can be unit-tested (same pattern as
 * status-transition.ts and alert-retry-flags.ts).
 */

import type { AlertResult } from './alert-helpers';

/**
 * What an abandoned invocation does with its status update.
 *  - 'drop': nobody was told anything. The result is stale, the check has been
 *    rescheduled, publish nothing (the pre-existing behaviour).
 *  - 'publish_alerted': a channel delivered. The state the customer was told
 *    about must be stored, or the matching UP (or DOWN) can never follow.
 */
export type AbandonedAction = 'drop' | 'publish_alerted';

export function abandonedAction(alertDelivered: boolean): AbandonedAction {
  return alertDelivered ? 'publish_alerted' : 'drop';
}

/**
 * Result of an alert that was abandoned before any channel started. Nothing
 * was delivered; every channel the caller did not skip is reported as owed, so
 * a caller that does persist (it delivered on an earlier call) re-drives them
 * through the pendingDown / pendingUp flags.
 */
export function abandonedAlertResult(skip?: {
  skipEmail?: boolean; skipSms?: boolean; skipWebhooks?: boolean;
}): AlertResult {
  return {
    delivered: false,
    reason: 'aborted',
    emailNeedsRetry: !skip?.skipEmail,
    smsNeedsRetry: !skip?.skipSms,
    webhooksNeedRetry: !skip?.skipWebhooks,
  };
}

/**
 * True when an alert call told the customer something, or will. A channel
 * that delivered counts, and so does a webhook that failed and was handed to
 * the webhook retry queue: the queue delivers it later on its own, with no
 * further look at the check. If the state behind it were dropped, a DOWN
 * webhook would arrive for a check the system still holds as online and the
 * matching UP could never follow.
 */
export function alertAnnounced(result: Pick<AlertResult, 'delivered' | 'webhooksQueued'>): boolean {
  return result.delivered === true || result.webhooksQueued === true;
}

/**
 * Turn the update an abandoned invocation built into the one it may still
 * publish after delivering an alert.
 *
 *  - nextCheckAt is replaced by "now": the probe's own value is stale, and the
 *    runner's reschedule may already have run. If that newer probe wrote the
 *    opposite status with a full-interval nextCheckAt and this late publish
 *    then lands over it, the matching alert (the UP after a late DOWN) would
 *    wait a whole check interval. An immediate recheck from the published
 *    baseline closes that. It is one extra probe per abandoned invocation
 *    that announced an alert, so it cannot loop.
 *  - lastChecked / updatedAt are restamped: the probe is minutes old, and a
 *    lastChecked from before a deploy window would make the next probe look
 *    like a post-deploy baseline and swallow the matching alert.
 *
 * lastStatusChange, lastDowntime and lastFailureTime keep the probe's own
 * time: that is when the outage was observed.
 */
export function toAlertedStateUpdate<T extends { nextCheckAt?: unknown; lastChecked?: number; updatedAt?: number }>(
  update: T,
  nowMs: number,
): T {
  return { ...update, lastChecked: nowMs, updatedAt: nowMs, nextCheckAt: nowMs };
}

/**
 * True when another writer changed the check's status while this invocation
 * was deciding, and this invocation is about to write a different status over
 * it. On the VPS the check object is shared with the schedule, so the status
 * hook of another invocation (an abandoned one publishing its alerted state, a
 * manual check) shows up here. Writing anyway would erase that transition
 * without an alert; the caller skips its write and the check is probed again
 * from the new baseline.
 *
 * False when the status is unchanged, or when the other writer landed on the
 * very status this invocation is writing (both agree, nothing is erased).
 */
export function isBaselineSuperseded(
  statusAtDecision: string | undefined,
  statusNow: string | undefined,
  statusToWrite: string,
): boolean {
  const before = statusAtDecision ?? 'unknown';
  const current = statusNow ?? 'unknown';
  return current !== before && current !== statusToWrite;
}
