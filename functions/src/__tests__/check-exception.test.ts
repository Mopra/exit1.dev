import test from "node:test";
import assert from "node:assert/strict";

import {
  INTERNAL_CHECK_FAILURE_TAG,
  INTERNAL_CHECK_STUCK_TAG,
  INTERNAL_FAST_RETRIES,
  InternalFailureTracker,
  announcedExceptionAction,
  endsInternalFailureStreak,
  internalFailureLogLine,
  internalRecoveredLogLine,
  internalStuckLogLine,
  planCheckException,
  type CheckExceptionPlan,
  type CheckStage,
} from "../check-exception";
import { toAlertedStateUpdate } from "../abandoned-invocation";

// Regression coverage for the 2026-12-09 false DOWN alerts whose error text
// was our own timeout:
//
//   19:35:22 ALERT: Day3 online->offline (website_down) ...
//            err="alertSettings(<uid>) timed out after 15000ms"
//
// The EU runner had lost its network. The alert-settings read (Firestore)
// timed out inside processOneCheck, the rejection landed in the catch block,
// and the catch booked it as a failed probe of the customer's target: it
// advanced consecutiveFailures and, at the threshold, wrote "offline" and
// alerted.
//
// The rule: only an exception from the probe function is about the target.
// Anything else keeps the check exactly as it was and looks again soon.

const NOW = 1_796_841_322_000;
const RULES = {
  downConfirmationAttempts: 3,
  downConfirmationWindowMs: 5 * 60 * 1000,
  immediateRecheckDelayMs: 30 * 1000,
};
const REGULAR_NEXT = NOW + 2 * 60 * 1000;

// ── A small model of the runner's view of one check ──────────────────────
interface ModelCheck {
  status: string;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastFailureTime?: number | null;
  lastChecked: number;
  nextCheckAt: number;
  downConfirmationAttempts?: number;
  immediateRecheckEnabled?: boolean;
}
const healthyCheck = (over: Partial<ModelCheck> = {}): ModelCheck => ({
  status: "online",
  consecutiveFailures: 0,
  consecutiveSuccesses: 40,
  lastFailureTime: null,
  lastChecked: NOW - 120_000,
  nextCheckAt: NOW,
  ...over,
});
const plan = (check: ModelCheck, stage: CheckStage, now = NOW): CheckExceptionPlan =>
  planCheckException({
    stage,
    now,
    consecutiveFailures: check.consecutiveFailures,
    lastFailureTime: check.lastFailureTime,
    downConfirmationAttempts: check.downConfirmationAttempts,
    immediateRecheckEnabled: check.immediateRecheckEnabled,
    regularNextCheckAt: REGULAR_NEXT,
    rules: RULES,
  });
// What processOneCheck's catch does with a plan: the two non-alerting kinds
// are one addStatusUpdate (the runner's hook patches the schedule's check
// with the fields given); 'confirmed_down' is the branch that writes offline
// and calls triggerAlert.
const applyPlan = (check: ModelCheck, p: CheckExceptionPlan): { alerted: boolean } => {
  if (p.kind === "confirmed_down") {
    check.status = "offline";
    check.consecutiveFailures = p.nextConsecutiveFailures;
    check.consecutiveSuccesses = 0;
    check.lastFailureTime = p.failureStartTime;
    check.lastChecked = NOW;
    return { alerted: true };
  }
  Object.assign(check, p.update);
  return { alerted: false };
};

test("the bug: before the fix a settings timeout walked a healthy check to a confirmed DOWN", () => {
  // The old catch had no notion of where the exception came from, which is
  // the same as treating every exception as a probe failure.
  const check = healthyCheck();
  let alerted = false;
  for (let i = 0; i < 3; i++) {
    alerted = applyPlan(check, plan(check, "probe", NOW + i * 30_000)).alerted;
  }
  assert.equal(check.status, "offline");
  assert.equal(alerted, true, "three timeouts of our own Firestore read alerted the customer");
});

test("an internal settings timeout changes neither status nor counters and never alerts", () => {
  const check = healthyCheck();
  const before = { ...check };

  // However often it happens: there is no threshold to cross.
  for (let i = 0; i < 10; i++) {
    const p = plan(check, "internal", NOW + i * 30_000);
    assert.equal(p.kind, "internal_retry");
    const { alerted } = applyPlan(check, p);
    assert.equal(alerted, false);
  }

  assert.equal(check.status, before.status);
  assert.equal(check.consecutiveFailures, before.consecutiveFailures);
  assert.equal(check.consecutiveSuccesses, before.consecutiveSuccesses);
  assert.equal(check.lastFailureTime, before.lastFailureTime);
  assert.equal(check.lastChecked, before.lastChecked, "no probe result, so the probe clock does not move");
});

test("an internal failure writes the schedule move and nothing else", () => {
  const p = plan(healthyCheck(), "internal");
  assert.equal(p.kind, "internal_retry");
  if (p.kind !== "internal_retry") return;
  assert.deepEqual(p.update, { updatedAt: NOW, nextCheckAt: NOW + 30_000 });
  // The fields the status buffer treats as a transition (status-transition.ts)
  // are all absent, so on the VPS this is a deferred heartbeat, not a write.
  for (const field of ["status", "detailedStatus", "lastError", "consecutiveFailures", "consecutiveSuccesses", "lastFailureTime", "lastChecked", "lastStatusChange", "downtimeCount"]) {
    assert.equal(field in p.update, false, `${field} must not be written`);
  }
});

test("an internal failure is retried after the short delay even when immediate recheck is off", () => {
  // immediateRecheckEnabled is about confirming the customer's outages. Our
  // own failure is not one, and waiting a full interval (up to an hour)
  // would leave a real transition unreported for that long.
  const p = plan(healthyCheck({ immediateRecheckEnabled: false }), "internal");
  assert.equal(p.kind, "internal_retry");
  if (p.kind !== "internal_retry") return;
  assert.equal(p.update.nextCheckAt, NOW + RULES.immediateRecheckDelayMs);
});

test("an internal failure does not disturb a down confirmation that is under way", () => {
  // Two real probe failures are on the books. The third probe fails too, but
  // the settings read for its alert times out.
  const check = healthyCheck({ consecutiveFailures: 2, consecutiveSuccesses: 0, lastFailureTime: NOW - 60_000 });
  const { alerted } = applyPlan(check, plan(check, "internal"));
  assert.equal(alerted, false);
  assert.equal(check.consecutiveFailures, 2, "the streak is neither advanced nor reset");
  assert.equal(check.lastFailureTime, NOW - 60_000);
  assert.equal(check.status, "online");
  assert.equal(check.nextCheckAt, NOW + 30_000, "the recheck re-observes the failure and alerts once settings can be read");
});

test("an internal failure on an offline check does not touch it either", () => {
  // The recovery probe succeeded and the settings read for the UP timed out.
  // The old catch counted that as one more failure of a target that had just
  // answered.
  const check = healthyCheck({ status: "offline", consecutiveFailures: 7, consecutiveSuccesses: 0, lastFailureTime: NOW - 600_000 });
  const { alerted } = applyPlan(check, plan(check, "internal"));
  assert.equal(alerted, false);
  assert.equal(check.status, "offline");
  assert.equal(check.consecutiveFailures, 7);
});

test("a real probe failure still counts: first failure starts the confirmation", () => {
  const check = healthyCheck();
  const p = plan(check, "probe");
  assert.deepEqual(p, {
    kind: "confirming_down",
    update: {
      lastChecked: NOW,
      updatedAt: NOW,
      nextCheckAt: NOW + 30_000,
      consecutiveFailures: 1,
      consecutiveSuccesses: 0,
      lastFailureTime: NOW,
    },
  });
  const { alerted } = applyPlan(check, p);
  assert.equal(alerted, false);
  assert.equal(check.status, "online", "held online until confirmed, as before");
  assert.equal(check.consecutiveFailures, 1);
});

test("a real probe failure still alerts at the confirmation threshold", () => {
  const check = healthyCheck();
  const started = NOW;
  assert.equal(applyPlan(check, plan(check, "probe", started)).alerted, false);
  assert.equal(applyPlan(check, plan(check, "probe", started + 30_000)).alerted, false);
  const third = plan(check, "probe", started + 60_000);
  assert.deepEqual(third, { kind: "confirmed_down", nextConsecutiveFailures: 3, failureStartTime: started });
  assert.equal(applyPlan(check, third).alerted, true);
  assert.equal(check.status, "offline");
});

test("a real probe failure keeps the per-check confirmation settings", () => {
  // downConfirmationAttempts = 1: the first failure is already confirmed.
  assert.equal(plan(healthyCheck({ downConfirmationAttempts: 1 }), "probe").kind, "confirmed_down");
  // Immediate recheck off: confirmation waits for the normal interval.
  const slow = plan(healthyCheck({ immediateRecheckEnabled: false }), "probe");
  assert.equal(slow.kind, "confirming_down");
  if (slow.kind === "confirming_down") assert.equal(slow.update.nextCheckAt, REGULAR_NEXT);
});

test("a real probe failure outside the confirmation window is confirmed at once", () => {
  // The streak began more than the window ago: no further holding back.
  const check = healthyCheck({ consecutiveFailures: 1, lastFailureTime: NOW - RULES.downConfirmationWindowMs - 1 });
  assert.deepEqual(plan(check, "probe"), {
    kind: "confirmed_down",
    nextConsecutiveFailures: 2,
    failureStartTime: NOW - RULES.downConfirmationWindowMs - 1,
  });
});

test("replay of the incident: probe failures count, the settings timeout in between does not", () => {
  const check = healthyCheck();
  // 19:34:22 the probe function throws (counted), 19:34:52 it throws again.
  applyPlan(check, plan(check, "probe", NOW));
  applyPlan(check, plan(check, "probe", NOW + 30_000));
  assert.equal(check.consecutiveFailures, 2);
  // 19:35:22 the probe is fine but the settings read times out after 15 s.
  const { alerted } = applyPlan(check, plan(check, "internal", NOW + 60_000));
  assert.equal(alerted, false, "no ALERT line with err=\"alertSettings(...) timed out\"");
  assert.equal(check.status, "online");
  assert.equal(check.consecutiveFailures, 2);
});

test("the internal failure log line starts with the greppable tag and names the check", () => {
  const line = internalFailureLogLine(
    { id: "chk_1", name: "Day3", url: "https://day3.example", status: "online" },
    "alertSettings(user_1) timed out after 15000ms",
    30_000,
  );
  assert.equal(line.startsWith(`${INTERNAL_CHECK_FAILURE_TAG} check=chk_1 (Day3)`), true);
  assert.match(line, /status kept at online/);
  assert.match(line, /recheck in 30s/);
  assert.match(line, /alertSettings\(user_1\) timed out after 15000ms$/);
  // A check with no status yet.
  assert.match(internalFailureLogLine({ id: "chk_2" }, "boom", 30_000), /^INTERNAL_CHECK_FAILURE check=chk_2 \(chk_2\) status kept at unknown/);
});

// ── The internal retry is bounded and visible ─────────────────────────────
//
// A post-probe internal failure that repeats on every run used to be retried
// every 30 seconds for ever: 2,880 probes and error lines a day per stuck
// check, and nobody was told.

// processOneCheck around the tracker: the catch records the failure and
// plans the retry, the wrapper clears the streak on a completed run.
const runInternalFailure = (tracker: InternalFailureTracker, check: ModelCheck, id: string, now: number) => {
  const record = tracker.recordFailure(id, now);
  const p = planCheckException({
    stage: "internal",
    now,
    internalStreak: record.streak,
    consecutiveFailures: check.consecutiveFailures,
    lastFailureTime: check.lastFailureTime,
    regularNextCheckAt: now + 2 * 60 * 1000,
    rules: RULES,
  });
  const { alerted } = applyPlan(check, p);
  return { record, plan: p, alerted };
};

test("the first five internal failures retry after 30 s, then the check goes back to its normal interval", () => {
  const tracker = new InternalFailureTracker();
  const check = healthyCheck();
  let now = NOW;
  const delays: number[] = [];
  const stuckLines: number[] = [];
  for (let run = 1; run <= 12; run++) {
    const { record, plan: p, alerted } = runInternalFailure(tracker, check, "chk_1", now);
    assert.equal(alerted, false);
    assert.equal(p.kind, "internal_retry");
    if (p.kind !== "internal_retry") return;
    assert.equal(record.streak, run);
    assert.equal(p.fastRetry, run <= INTERNAL_FAST_RETRIES);
    delays.push(p.recheckDelayMs);
    if (record.crossedThreshold) stuckLines.push(run);
    now = p.update.nextCheckAt;
  }
  assert.deepEqual(delays, [30_000, 30_000, 30_000, 30_000, 30_000, 120_000, 120_000, 120_000, 120_000, 120_000, 120_000, 120_000]);
  assert.deepEqual(stuckLines, [6], "one escalation line, when the threshold is crossed, not on every retry after it");
  // However long it lasts: never a status change, never an alert.
  assert.equal(check.status, "online");
  assert.equal(check.consecutiveFailures, 0);
});

test("a stuck check costs no more probes a day than a healthy one", () => {
  const tracker = new InternalFailureTracker();
  const check = healthyCheck();
  const day = 24 * 60 * 60 * 1000;
  let now = NOW;
  let probes = 0;
  while (now < NOW + day) {
    const { plan: p } = runInternalFailure(tracker, check, "chk_1", now);
    if (p.kind !== "internal_retry") return;
    probes++;
    now = p.update.nextCheckAt;
  }
  const healthy = day / (2 * 60 * 1000); // 720
  assert.equal(probes <= healthy + INTERNAL_FAST_RETRIES, true, `${probes} probes; it was 2,880 before`);
});

test("a long internal streak never becomes a DOWN, whatever the confirmation settings", () => {
  const tracker = new InternalFailureTracker();
  const check = healthyCheck({ downConfirmationAttempts: 1 });
  for (let i = 0; i < 500; i++) {
    const { plan: p, alerted } = runInternalFailure(tracker, check, "chk_1", NOW + i * 120_000);
    assert.equal(p.kind, "internal_retry");
    assert.equal(alerted, false);
  }
  assert.equal(check.status, "online");
  assert.equal(tracker.snapshot(NOW + 500 * 120_000).maxStreak, 500);
});

test("the slow retry is never sooner than the short delay and never later than the normal interval", () => {
  const base = { stage: "internal" as const, now: NOW, internalStreak: 9, rules: RULES };
  // An interval boundary that falls inside the short delay.
  const tight = planCheckException({ ...base, regularNextCheckAt: NOW + 5_000 });
  assert.equal(tight.kind === "internal_retry" && tight.update.nextCheckAt, NOW + 30_000);
  const hourly = planCheckException({ ...base, regularNextCheckAt: NOW + 3_600_000 });
  assert.equal(hourly.kind === "internal_retry" && hourly.update.nextCheckAt, NOW + 3_600_000);
  // The number of quick retries is a rule.
  const custom = planCheckException({ ...base, internalStreak: 3, regularNextCheckAt: REGULAR_NEXT, rules: { ...RULES, internalFastRetries: 2 } });
  assert.equal(custom.kind === "internal_retry" && custom.fastRetry, false);
});

test("the first run that completes clears the streak and removes the entry", () => {
  const tracker = new InternalFailureTracker();
  for (let i = 0; i < 3; i++) tracker.recordFailure("chk_1", NOW + i * 30_000);
  assert.equal(tracker.snapshot(NOW + 90_000).checksFailing, 1);

  assert.equal(tracker.recordCompleted("chk_1"), 3);
  const after = tracker.snapshot(NOW + 120_000);
  assert.equal(after.checksFailing, 0);
  assert.equal(after.maxStreak, 0);
  assert.equal(after.oldestStreakStartedAt, null);
  assert.equal(after.totalSinceBoot, 3, "the total since boot is kept");

  // A healthy check has no entry and clearing it is free.
  assert.equal(tracker.recordCompleted("chk_1"), 0);
  assert.equal(tracker.recordCompleted("never_failed"), 0);
  // The next failure starts a new streak with the quick retries again.
  const again = tracker.recordFailure("chk_1", NOW + 200_000);
  assert.deepEqual(again, { streak: 1, firstFailureAt: NOW + 200_000, fastRetry: true, crossedThreshold: false });
});

test("a streak is escalated once, and again only after it was cleared in between", () => {
  const tracker = new InternalFailureTracker({ fastRetries: 2 });
  const crossed = (n: number) => Array.from({ length: n }, (_, i) => tracker.recordFailure("chk_1", NOW + i).crossedThreshold);
  assert.deepEqual(crossed(6), [false, false, true, false, false, false]);
  assert.equal(tracker.wasStuck(tracker.recordCompleted("chk_1")), true);
  assert.deepEqual(crossed(3), [false, false, true]);
  assert.equal(tracker.snapshot(NOW).stuckSinceBoot, 2);
  assert.equal(tracker.wasStuck(2), false);
});

test("the snapshot for /health: failing checks, stuck checks, longest streak, total since boot", () => {
  const tracker = new InternalFailureTracker();
  assert.deepEqual(tracker.snapshot(NOW), {
    checksFailing: 0, checksStuck: 0, maxStreak: 0, oldestStreakStartedAt: null,
    totalSinceBoot: 0, stuckSinceBoot: 0, fastRetries: INTERNAL_FAST_RETRIES,
  });
  for (let i = 0; i < 8; i++) tracker.recordFailure("stuck", NOW + i * 1000);
  tracker.recordFailure("blip", NOW + 500);
  tracker.recordFailure("gone", NOW + 600);
  tracker.recordCompleted("gone");
  assert.deepEqual(tracker.snapshot(NOW + 10_000), {
    checksFailing: 2, checksStuck: 1, maxStreak: 8, oldestStreakStartedAt: NOW,
    totalSinceBoot: 10, stuckSinceBoot: 1, fastRetries: INTERNAL_FAST_RETRIES,
  });
});

test("the tracker is bounded: stale entries are pruned and the map never exceeds its size", () => {
  const hour = 60 * 60 * 1000;
  const tracker = new InternalFailureTracker({ maxEntries: 3, staleAfterMs: 48 * hour, pruneEveryMs: 10 * 60 * 1000 });
  // A check that was deleted mid-streak never completes a run.
  tracker.recordFailure("deleted", NOW);
  tracker.recordFailure("alive", NOW + hour);
  assert.equal(tracker.snapshot(NOW + 47 * hour).checksFailing, 2);
  assert.equal(tracker.snapshot(NOW + 48 * hour).checksFailing, 1, "not touched for two days: pruned");
  // Pruned on the write path too, without anyone reading /health.
  tracker.recordFailure("other", NOW + 60 * hour);
  assert.equal(tracker.snapshot(NOW + 60 * hour).checksFailing, 1, "'alive' went stale as well");

  // Size bound: the entry touched longest ago makes room.
  const small = new InternalFailureTracker({ maxEntries: 3 });
  small.recordFailure("a", NOW);
  small.recordFailure("b", NOW + 1);
  small.recordFailure("c", NOW + 2);
  small.recordFailure("a", NOW + 3); // a is fresh again
  small.recordFailure("d", NOW + 4); // b is the oldest now
  assert.equal(small.snapshot(NOW + 5).checksFailing, 3);
  assert.equal(small.recordCompleted("b"), 0, "b was evicted");
  assert.equal(small.recordCompleted("a"), 2);
});

test("which results end a streak: every completed run, not a failure of ours and not an abandoned invocation", () => {
  for (const reason of [undefined, "no-changes", "confirming-down", "superseded", "disabled", "maintenance"]) {
    assert.equal(endsInternalFailureStreak({ reason }), true, String(reason));
  }
  for (const reason of ["internal-error", "alert-published-after-error", "aborted", "aborted-alert-published"]) {
    assert.equal(endsInternalFailureStreak({ reason }), false, reason);
  }
});

test("the log lines: the retry line carries the streak, the escalation and recovery lines have their own tags", () => {
  const check = { id: "chk_1", name: "Day3", status: "online" };
  assert.match(internalFailureLogLine(check, "boom", 30_000, 3), /^INTERNAL_CHECK_FAILURE check=chk_1 \(Day3\) .*recheck in 30s \(3 in a row\): boom$/);
  assert.match(internalFailureLogLine(check, "boom", 120_000, 6), /recheck in 120s \(6 in a row\): boom$/);
  const stuck = internalStuckLogLine(check, "boom", 6, NOW, 120_000);
  assert.equal(stuck.startsWith(`${INTERNAL_CHECK_STUCK_TAG} check=chk_1 (Day3) failed internally 6 times in a row since ${new Date(NOW).toISOString()}`), true);
  assert.match(stuck, /no DOWN alert from this/);
  assert.match(stuck, /next look in 120s on the normal interval: boom$/);
  assert.match(internalStuckLogLine(check, "boom", 6, NOW), /next look on the normal interval: boom$/);
  // grep INTERNAL_CHECK_STUCK does not match the per-retry line, and the
  // per-retry tag does not match the escalation line.
  assert.equal(internalFailureLogLine(check, "boom", 30_000, 6).includes(INTERNAL_CHECK_STUCK_TAG), false);
  assert.equal(stuck.includes(`${INTERNAL_CHECK_FAILURE_TAG} `), false);
  assert.equal(internalRecoveredLogLine("chk_1", 9), "INTERNAL_CHECK_RECOVERED check=chk_1 completed a run after 9 internal failures in a row");
});

// ── A throw after an alert was announced ─────────────────────────────────
//
// alertDelivered used to live inside the try, so the catch could not see it:
// an exception after the DOWN had gone out was booked as an internal retry
// and the offline status was never stored. The next healthy probe was then
// online -> online and no UP followed.

// What the catch does, around the pure rule. `published` is the status hook.
const catchAfterThrow = (
  check: ModelCheck,
  state: { alertAnnounced: boolean; builtUpdate: Partial<ModelCheck> | null; aborted: boolean },
  now: number,
): { published: Partial<ModelCheck> | null; reason: string } => {
  const action = announcedExceptionAction({
    alertAnnounced: state.alertAnnounced,
    hasBuiltUpdate: state.builtUpdate !== null,
    aborted: state.aborted,
  });
  if (action !== "none" && state.builtUpdate) {
    const update = action === "publish_abandoned"
      ? toAlertedStateUpdate(state.builtUpdate, now)
      : state.builtUpdate;
    Object.assign(check, update);
    return { published: update, reason: action === "publish_abandoned" ? "aborted-alert-published" : "alert-published-after-error" };
  }
  if (state.aborted) return { published: null, reason: "aborted" };
  const p = plan(check, "internal", now);
  applyPlan(check, p);
  return { published: p.kind === "internal_retry" ? p.update : null, reason: "internal-error" };
};
const offlineUpdate = (now: number): Partial<ModelCheck> => ({
  status: "offline", consecutiveFailures: 3, consecutiveSuccesses: 0,
  lastFailureTime: now - 60_000, lastChecked: now, nextCheckAt: now + 120_000,
});

test("the bug: a throw after the DOWN went out left the check online", () => {
  // Before the fix the catch had no view of the flag, which is the same as
  // the flag being false.
  const check = healthyCheck();
  const { reason } = catchAfterThrow(check, { alertAnnounced: false, builtUpdate: offlineUpdate(NOW), aborted: false }, NOW);
  assert.equal(reason, "internal-error");
  assert.equal(check.status, "online", "the customer was told DOWN and the stored status says online");
});

test("a throw after an announced DOWN publishes the offline state it announced", () => {
  const check = healthyCheck();
  const built = offlineUpdate(NOW);
  const { published, reason } = catchAfterThrow(check, { alertAnnounced: true, builtUpdate: built, aborted: false }, NOW + 200);
  assert.equal(reason, "alert-published-after-error");
  assert.equal(published, built, "the update the main path would have written, unchanged");
  assert.equal(check.status, "offline");
  assert.equal(check.consecutiveFailures, 3);
  assert.equal(check.nextCheckAt, NOW + 120_000, "its own schedule: no retry storm from this path");
  // The next healthy probe is now offline -> online, so the UP follows.
});

test("a throw after an announced UP publishes the online state the same way", () => {
  const check = healthyCheck({ status: "offline", consecutiveFailures: 9, consecutiveSuccesses: 0 });
  const built: Partial<ModelCheck> = { status: "online", consecutiveFailures: 0, consecutiveSuccesses: 1, lastFailureTime: null, lastChecked: NOW, nextCheckAt: NOW + 120_000 };
  catchAfterThrow(check, { alertAnnounced: true, builtUpdate: built, aborted: false }, NOW);
  assert.equal(check.status, "online");
  assert.equal(check.consecutiveFailures, 0);
});

test("abandoned and announced: the catch publishes like the main path's abandoned publish", () => {
  const check = healthyCheck();
  const later = NOW + 140_000;
  const { published, reason } = catchAfterThrow(check, { alertAnnounced: true, builtUpdate: offlineUpdate(NOW), aborted: true }, later);
  assert.equal(reason, "aborted-alert-published");
  assert.equal(check.status, "offline");
  assert.equal(published?.nextCheckAt, later, "probed again at once");
  assert.equal(published?.lastChecked, later, "fresh clocks");
});

test("no alert announced: no state is recorded, abandoned or not", () => {
  const before = healthyCheck();
  const aborted = healthyCheck();
  assert.equal(catchAfterThrow(aborted, { alertAnnounced: false, builtUpdate: offlineUpdate(NOW), aborted: true }, NOW).published, null);
  assert.deepEqual(aborted, before, "abandoned without an alert: nothing at all is written");

  const live = healthyCheck();
  const { published } = catchAfterThrow(live, { alertAnnounced: false, builtUpdate: offlineUpdate(NOW), aborted: false }, NOW);
  assert.deepEqual(published, { updatedAt: NOW, nextCheckAt: NOW + 30_000 }, "the schedule move of the internal retry only");
  assert.equal(live.status, "online");
  assert.equal(live.consecutiveFailures, 0);
});

test("announcedExceptionAction: every combination", () => {
  const act = (alertAnnounced: boolean, hasBuiltUpdate: boolean, aborted: boolean) =>
    announcedExceptionAction({ alertAnnounced, hasBuiltUpdate, aborted });
  assert.equal(act(true, true, false), "publish");
  assert.equal(act(true, true, true), "publish_abandoned");
  // Nothing to publish without an update (cannot happen: the update is built
  // before the first alert call), and nothing without an announcement.
  assert.equal(act(true, false, false), "none");
  assert.equal(act(true, false, true), "none");
  assert.equal(act(false, true, false), "none");
  assert.equal(act(false, true, true), "none");
  assert.equal(act(false, false, false), "none");
});
