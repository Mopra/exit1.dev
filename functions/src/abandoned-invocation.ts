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
 * channel delivered anyway (a send already in flight), the state it announced
 * is published after all.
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
 * Turn the update an abandoned invocation built into the one it may still
 * publish after delivering an alert.
 *
 *  - nextCheckAt is removed: the runner already rescheduled the check, and the
 *    stale value would pull the schedule backwards (the status hook only moves
 *    the schedule when the field is present).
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
  // Typed as T: nextCheckAt is optional in every caller's type, and Omit<>
  // would lose the named fields of a type that also has an index signature.
  const published = { ...update, lastChecked: nowMs, updatedAt: nowMs };
  delete published.nextCheckAt;
  return published;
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
