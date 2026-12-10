import test from "node:test";
import assert from "node:assert/strict";

import {
  abandonedAction,
  abandonedAlertResult,
  alertAnnounced,
  isBaselineSuperseded,
  toAlertedStateUpdate,
} from "../abandoned-invocation";
import {
  budgetWindowCache,
  emailMonthlyBudgetWindowCache,
  refundEmailBudgetUnits,
  refundSmsBudgetUnits,
  releaseEmailThrottleSlot,
  releaseSmsThrottleSlot,
  smsBudgetWindowCache,
  smsMonthlyBudgetWindowCache,
  smsThrottleWindowCache,
  throttleWindowCache,
} from "../alert-throttle";
import { CONFIG } from "../config";
import { applyPendingRetryFlags, shouldRetryAlert } from "../alert-retry-flags";
import { __alertTestHooks, getSystemHealthGateStatus, triggerAlert } from "../alert";
import type { Website } from "../types";

// Regression coverage for the 2026-12-09 "DOWN mail, never an UP mail" bug.
//
// The EU runner lost its network. 16 check invocations sat inside
// triggerAlert (the Firestore read in verifyAlertable has no deadline) for
// more than CHECK_INVOCATION_TIMEOUT_MS, so the runner abandoned them: it
// aborted their signal and rescheduled the checks. When the network came back
// the abandoned invocations carried on, mailed the DOWN, and then hit the
// "abandoned invocations publish nothing" guard in processOneCheck, which
// dropped the offline status. The check stayed "online" in memory and in
// Firestore, the next healthy probe was online -> online, and no UP followed.
//
// The invariant: a delivered alert and the stored status always agree.
//   - an abandoned invocation starts no new alert channel, and
//   - if a channel delivered anyway, the announced state is published.
// And the reverse: nobody told DOWN means no stored DOWN, so no UP.

const T0 = 1_796_841_500_000; // the abandoned invocation's probe time
const LATER = T0 + 170_000;   // when its parked alert finally returned

// ── A small model of the runner's view of one check ──────────────────────
// The schedule's check object plus the status hook that patches it, and the
// transition rule processOneCheck applies (an alert fires when the confirmed
// status differs from the previous one). Enough to replay the sequence.
interface ModelCheck {
  status: string;
  consecutiveFailures: number;
  nextCheckAt: number;
  lastChecked: number;
  lastStatusChange?: number;
}
const applyHook = (check: ModelCheck, update: Record<string, unknown>): void => {
  // Mirrors the runner's setStatusUpdateHook: the schedule only moves when
  // the update carries nextCheckAt; the other fields are patched as given.
  Object.assign(check, update);
};
const healthyProbe = (check: ModelCheck): { alert: "website_up" | null } => {
  const alert = check.status === "offline" ? "website_up" as const : null;
  check.status = "online";
  check.consecutiveFailures = 0;
  return { alert };
};
// The update the abandoned invocation had built for its confirmed DOWN.
const downUpdate = () => ({
  status: "offline",
  consecutiveFailures: 3,
  consecutiveSuccesses: 0,
  lastChecked: T0,
  updatedAt: T0,
  nextCheckAt: T0 + 60_000,
  lastStatusChange: T0,
  lastDowntime: T0,
  lastError: "Ping failed",
});
const onlineCheck = (): ModelCheck => ({
  status: "online",
  consecutiveFailures: 2,
  // The runner rescheduled the check when it abandoned the invocation.
  nextCheckAt: LATER + 20_000,
  lastChecked: T0 - 60_000,
});

test("the bug: an abandoned invocation that delivered a DOWN and dropped its status gets no UP", () => {
  const check = onlineCheck();
  // Old rule: aborted means return, whatever the alert did. Nothing is
  // published, so the model check is untouched.
  const next = healthyProbe(check);
  assert.equal(next.alert, null, "online -> online is no transition: the customer never hears UP");
});

test("the fix: a delivered DOWN is published even when the invocation was abandoned, so the next healthy probe sends the UP", () => {
  const check = onlineCheck();

  assert.equal(abandonedAction(true), "publish_alerted");
  applyHook(check, toAlertedStateUpdate(downUpdate(), LATER));

  assert.equal(check.status, "offline", "the system now knows the check is in an alerted-down state");
  assert.equal(check.lastStatusChange, T0, "the outage keeps the time it was observed");
  assert.equal(check.nextCheckAt, LATER, "the check is probed again at once from the published baseline");

  const next = healthyProbe(check);
  assert.equal(next.alert, "website_up", "offline -> online: the matching UP goes out");
});

test("the reverse: an abandoned invocation that delivered nothing publishes nothing, so no UP without a DOWN", () => {
  const check = onlineCheck();
  assert.equal(abandonedAction(false), "drop");
  // Dropped: no hook call. The check is still online.
  const next = healthyProbe(check);
  assert.equal(next.alert, null);
  assert.equal(check.status, "online");
});

test("toAlertedStateUpdate replaces the stale nextCheckAt with an immediate recheck and restamps the probe clock", () => {
  const published = toAlertedStateUpdate(downUpdate(), LATER);
  assert.notEqual(published.nextCheckAt, T0 + 60_000, "the probe's own nextCheckAt is minutes old");
  assert.equal(published.nextCheckAt, LATER);
  // A lastChecked from before a deploy window would turn the next probe into
  // a silent post-deploy baseline and swallow the UP.
  assert.equal(published.lastChecked, LATER);
  assert.equal(published.updatedAt, LATER);
  assert.equal(published.status, "offline");
  assert.equal(published.lastDowntime, T0);
  assert.equal(published.consecutiveFailures, 3);
});

test("toAlertedStateUpdate does not mutate the update it was given", () => {
  const original = downUpdate();
  toAlertedStateUpdate(original, LATER);
  assert.equal(original.nextCheckAt, T0 + 60_000);
  assert.equal(original.lastChecked, T0);
});

test("an alert abandoned before any channel started reports every unskipped channel as owed", () => {
  assert.deepEqual(abandonedAlertResult(), {
    delivered: false, reason: "aborted",
    emailNeedsRetry: true, smsNeedsRetry: true, webhooksNeedRetry: true,
  });
  // A retry that only owed the SMS must not re-arm the delivered channels.
  assert.deepEqual(abandonedAlertResult({ skipEmail: true, skipWebhooks: true }), {
    delivered: false, reason: "aborted",
    emailNeedsRetry: false, smsNeedsRetry: true, webhooksNeedRetry: false,
  });
});

test("'aborted' is not a reason-level retry: the per-channel flags decide", () => {
  // The reason axis is skip-blind (see alert-retry-flags.ts). If it retried
  // on 'aborted', an SMS-only retry would re-arm an email that already went.
  assert.equal(shouldRetryAlert("aborted"), false);
  const flags: Record<string, unknown> = {};
  applyPendingRetryFlags(flags, abandonedAlertResult({ skipEmail: true, skipWebhooks: true }), "offline", LATER, {});
  assert.equal(flags.pendingDownEmail, false);
  assert.equal(flags.pendingDownSms, true);
  assert.equal(flags.pendingDownWebhooks, false);
});

test("triggerAlert sends nothing and records no flip once the invocation is abandoned", async () => {
  __alertTestHooks.resetSystemHealthGate();
  const controller = new AbortController();
  controller.abort();
  const website = {
    id: "check_abandoned", userId: "user_1", name: "Aran Hall FTTP",
    url: "ping://185.14.210.111", status: "offline",
  } as unknown as Website;
  // No settings, no Firestore, no network: an already-abandoned call must
  // return before it touches any of them.
  const result = await triggerAlert(website, "online", "offline", { consecutiveFailures: 3 }, undefined, {
    signal: controller.signal,
  });
  assert.deepEqual(result, abandonedAlertResult());
  assert.equal(getSystemHealthGateStatus().downFlipCount, 0, "an unpublished transition must not count toward the health gate");
});

test("isBaselineSuperseded: a newer probe must not write over a status another invocation just published", () => {
  // The abandoned invocation published "offline" while this healthy probe was
  // in flight. Writing "online" now would erase the DOWN without an UP.
  assert.equal(isBaselineSuperseded("online", "offline", "online"), true);
  // The mirror case: a late UP was published while a failing probe ran.
  assert.equal(isBaselineSuperseded("offline", "online", "offline"), true);
});

test("isBaselineSuperseded stays out of the way on every ordinary write", () => {
  // Nothing changed underneath the probe: steady state and plain transitions.
  assert.equal(isBaselineSuperseded("online", "online", "online"), false);
  assert.equal(isBaselineSuperseded("online", "online", "offline"), false);
  assert.equal(isBaselineSuperseded("offline", "offline", "online"), false);
  // Another writer landed on the status this probe is writing: they agree.
  assert.equal(isBaselineSuperseded("online", "offline", "offline"), false);
  // A check with no status yet is "unknown" on both sides.
  assert.equal(isBaselineSuperseded(undefined, undefined, "online"), false);
  assert.equal(isBaselineSuperseded(undefined, "unknown", "online"), false);
});

test("replay with a newer probe in flight: the stale online write is skipped and the re-probe sends the UP", () => {
  const check = onlineCheck();
  // Healthy probe B starts and records the status it decides against.
  const statusAtDecision = check.status;
  // Abandoned invocation A publishes its delivered DOWN while B is awaiting.
  applyHook(check, toAlertedStateUpdate(downUpdate(), LATER));
  // B is about to write "online".
  assert.equal(isBaselineSuperseded(statusAtDecision, check.status, "online"), true);
  // B skips its write. The check is still due, so it is probed again, now
  // from the offline baseline.
  const next = healthyProbe(check);
  assert.equal(next.alert, "website_up");
});

// ── Follow-ups from the review of the first fix ───────────────────────────

test("late publish after a newer probe: the immediate recheck sends the UP without waiting a full interval", () => {
  const INTERVAL = 60 * 60_000;
  const check = onlineCheck();
  // The rescheduled probe ran first, found the target healthy and wrote
  // online with a full-interval nextCheckAt.
  healthyProbe(check);
  check.nextCheckAt = LATER + INTERVAL;
  // Then the abandoned invocation's send completed and it published offline.
  applyHook(check, toAlertedStateUpdate(downUpdate(), LATER + 5_000));
  assert.equal(check.status, "offline");
  assert.equal(check.nextCheckAt, LATER + 5_000, "due now, not in an hour");
  assert.equal(healthyProbe(check).alert, "website_up");
});

test("a webhook left in the retry queue counts as announced, so its state is published", () => {
  // Slow webhook endpoints pushed the invocation past the abort: the send
  // failed and was queued, email and SMS were skipped as aborted. The queue
  // delivers the DOWN webhook later with no look at the check.
  const queuedOnly = {
    delivered: false, reason: "none" as const,
    emailNeedsRetry: true, smsNeedsRetry: true, webhooksQueued: true,
  };
  assert.equal(alertAnnounced(queuedOnly), true);
  assert.equal(abandonedAction(alertAnnounced(queuedOnly)), "publish_alerted");

  // The published state carries the channels that never started as owed.
  const update: Record<string, unknown> = downUpdate();
  applyPendingRetryFlags(update, queuedOnly, "offline", LATER, {});
  assert.equal(update.pendingDownEmail, true);
  assert.equal(update.pendingDownSms, true);
  assert.equal(update.pendingDownWebhooks, false, "the retry queue owns the webhook, it is not re-driven");

  const check = onlineCheck();
  applyHook(check, toAlertedStateUpdate(update, LATER));
  assert.equal(healthyProbe(check).alert, "website_up", "the DOWN webhook gets its UP");
});

test("alertAnnounced: nothing sent and nothing queued is still nothing", () => {
  assert.equal(alertAnnounced(abandonedAlertResult()), false);
  assert.equal(alertAnnounced({ delivered: false }), false);
  assert.equal(alertAnnounced({ delivered: false, webhooksQueued: false }), false);
  assert.equal(alertAnnounced({ delivered: true }), true);
  assert.equal(abandonedAction(alertAnnounced(abandonedAlertResult())), "drop");
});

test("error path: an abandoned invocation that announced a DOWN publishes it the same way as the main path", () => {
  // The update the error path builds for a confirmed DOWN. It used to be
  // written as built: nextCheckAt and lastChecked from a probe minutes old.
  const errorUpdate = { ...downUpdate(), lastError: "Check chk has no usable url", detailedStatus: "DOWN" };
  const published = toAlertedStateUpdate(errorUpdate, LATER);
  assert.equal(published.lastChecked, LATER, "not the stale probe time, which could read as a post-deploy baseline");
  assert.equal(published.nextCheckAt, LATER);
  assert.equal(published.status, "offline");
  assert.equal(published.lastError, "Check chk has no usable url");
  // And one that announced nothing publishes nothing.
  assert.equal(abandonedAction(false), "drop");
});

test("an email skipped as aborted hands its throttle slot back, so the real alert is not throttled", async () => {
  const docId = `user_1__check_1__website_down__${T0}`;
  const runCache = new Set<string>([docId]);
  throttleWindowCache.set(docId, { windowStart: T0, windowEnd: T0 + 60_000 });
  const deleted: string[] = [];
  const slot = { docId };

  releaseEmailThrottleSlot(slot, runCache, async (collection, id) => { deleted.push(`${collection}/${id}`); });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(throttleWindowCache.has(docId), false);
  assert.equal(runCache.has(docId), false);
  assert.deepEqual(deleted, [`${CONFIG.EMAIL_THROTTLE_COLLECTION}/${docId}`]);
  assert.equal(slot.docId, undefined, "a slot is handed back once");
});

test("an SMS skipped as aborted hands its throttle slot back too", async () => {
  const docId = `user_1__check_1__website_down__${T0}`;
  const runCache = new Set<string>([docId]);
  smsThrottleWindowCache.set(docId, { windowStart: T0, windowEnd: T0 + 60_000 });
  const deleted: string[] = [];

  releaseSmsThrottleSlot({ docId }, runCache, async (collection, id) => { deleted.push(`${collection}/${id}`); });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(smsThrottleWindowCache.has(docId), false);
  assert.equal(runCache.has(docId), false);
  assert.deepEqual(deleted, [`${CONFIG.SMS_THROTTLE_COLLECTION}/${docId}`]);
});

test("handing back a slot that was never taken does nothing, and a failed delete is swallowed", async () => {
  let calls = 0;
  // Throttled sends never fill the slot ref: there is nothing to release.
  releaseEmailThrottleSlot({}, new Set(), async () => { calls++; });
  releaseEmailThrottleSlot(undefined, undefined, async () => { calls++; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);

  // Firestore may be the very thing that is down. The caches are cleared
  // anyway and the rejection must not surface.
  const docId = `user_2__check_2__website_up__${T0}`;
  throttleWindowCache.set(docId, { windowStart: T0, windowEnd: T0 + 60_000 });
  releaseEmailThrottleSlot({ docId }, undefined, async () => { throw new Error("UNAVAILABLE"); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(throttleWindowCache.has(docId), false);
});

test("an aborted send gives its budget units back", () => {
  const userId = "user_refund";
  const window = { windowStart: T0, windowEnd: T0 + 3_600_000 };
  budgetWindowCache.set(userId, { ...window, count: 5 });
  emailMonthlyBudgetWindowCache.set(userId, { ...window, count: 41 });
  const budgetCache = new Map([[userId, 5]]);
  const emailMonthlyBudgetCache = new Map([[userId, 41]]);

  refundEmailBudgetUnits(userId, { budgetCache, emailMonthlyBudgetCache }, T0 + 1_000);

  assert.equal(budgetWindowCache.get(userId)?.count, 4);
  assert.equal(emailMonthlyBudgetWindowCache.get(userId)?.count, 40);
  assert.equal(budgetCache.get(userId), 4);
  assert.equal(emailMonthlyBudgetCache.get(userId), 40);

  smsBudgetWindowCache.set(userId, { ...window, count: 1 });
  smsMonthlyBudgetWindowCache.set(userId, { ...window, count: 9 });
  refundSmsBudgetUnits(userId, undefined, T0 + 1_000);
  assert.equal(smsBudgetWindowCache.get(userId)?.count, 0);
  assert.equal(smsMonthlyBudgetWindowCache.get(userId)?.count, 8);

  for (const cache of [budgetWindowCache, emailMonthlyBudgetWindowCache, smsBudgetWindowCache, smsMonthlyBudgetWindowCache]) {
    cache.delete(userId);
  }
});

test("a budget refund never goes below zero and leaves an expired window alone", () => {
  const userId = "user_refund_edge";
  budgetWindowCache.set(userId, { windowStart: T0, windowEnd: T0 + 3_600_000, count: 0 });
  emailMonthlyBudgetWindowCache.set(userId, { windowStart: T0 - 10, windowEnd: T0 - 1, count: 7 });

  refundEmailBudgetUnits(userId, undefined, T0);

  assert.equal(budgetWindowCache.get(userId)?.count, 0);
  assert.equal(emailMonthlyBudgetWindowCache.get(userId)?.count, 7, "the unit belonged to a window that is over");
  // No entry at all: nothing to refund, nothing created.
  refundEmailBudgetUnits("user_unknown", undefined, T0);
  assert.equal(budgetWindowCache.has("user_unknown"), false);

  budgetWindowCache.delete(userId);
  emailMonthlyBudgetWindowCache.delete(userId);
});
