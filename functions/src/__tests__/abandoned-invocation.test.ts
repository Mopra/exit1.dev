import test from "node:test";
import assert from "node:assert/strict";

import {
  abandonedAction,
  abandonedAlertResult,
  isBaselineSuperseded,
  toAlertedStateUpdate,
} from "../abandoned-invocation";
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
  const rescheduledFor = check.nextCheckAt;

  assert.equal(abandonedAction(true), "publish_alerted");
  applyHook(check, toAlertedStateUpdate(downUpdate(), LATER));

  assert.equal(check.status, "offline", "the system now knows the check is in an alerted-down state");
  assert.equal(check.lastStatusChange, T0, "the outage keeps the time it was observed");
  assert.equal(check.nextCheckAt, rescheduledFor, "the runner's reschedule is not overwritten");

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

test("toAlertedStateUpdate drops nextCheckAt and restamps the probe clock", () => {
  const published = toAlertedStateUpdate(downUpdate(), LATER);
  assert.equal("nextCheckAt" in published, false, "a stale nextCheckAt would pull the schedule backwards");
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
