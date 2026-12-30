import test from "node:test";
import assert from "node:assert/strict";

import {
  OLD_NEWS_AFTER_MS, ResumeTracker, attemptsForDown, isOldRecovery, lastSeenFrom, pingMayBeLost, restartedStreak,
  type ResumeRun,
} from "../server-resume";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;
const WINDOW = 5 * MIN;

const run = (over: Partial<ResumeRun> = {}): ResumeRun => ({ first: true, awayMs: 2 * MIN, resumedAt: T0, ...over });

test("tracker: a restart starts a new count, and only a finished run ends 'first'", () => {
  const t = new ResumeTracker();
  t.noteLastSeen(T0 - 90_000);
  assert.deepEqual(t.begin("a", 7, T0), { first: true, awayMs: 90_000, resumedAt: T0 });
  for (const reason of ["dns_grace", "probe_blocked", "aborted", "superseded", "internal-error"]) t.finish("a", { reason });
  assert.equal(t.begin("a", 7, T0 + 1).first, true, "nothing settled yet");
  t.finish("a", { reason: "no-changes" });
  assert.equal(t.begin("a", 7, T0 + 2).first, false);
  assert.equal(t.begin("b", 7, T0 + 3).first, true, "another check still has its first run");
});

test("tracker: a deploy pause without a restart counts too (Frankfurt while Boston restarts)", () => {
  const t = new ResumeTracker();
  t.noteLastSeen(T0 - MIN);
  t.begin("a", T0 - 5_000, T0);
  t.finish("a", {});
  const liftedAt = T0 + 3 * MIN - 5_000;
  assert.deepEqual(t.begin("a", liftedAt, T0 + 3 * MIN), { first: true, awayMs: 3 * MIN, resumedAt: T0 + 3 * MIN });
});

test("tracker: reading an old pause late does not make a long absence look short", () => {
  // The deploy_mode read failed at boot, so the first runs carried 0.
  const t = new ResumeTracker();
  t.noteLastSeen(T0 - 20 * HOUR);
  t.begin("a", 0, T0);
  t.finish("a", {});
  assert.deepEqual(t.begin("b", T0 - 3 * 24 * HOUR, T0 + 30_000), { first: true, awayMs: 20 * HOUR, resumedAt: T0 });
  assert.equal(t.begin("a", T0 - 3 * 24 * HOUR, T0 + 31_000).first, false, "its first run is behind it");
});

test("tracker: with nothing known about an absence no rule applies", () => {
  const r = new ResumeTracker().begin("a", 0, T0);
  assert.deepEqual([r.first, r.awayMs], [false, null]);
});

test("lastSeenFrom: the newest docs of the region decide, a few check-now writes do not", () => {
  const docs = Array.from({ length: 200 }, (_, i) => ({ lastChecked: T0 - 6 * HOUR - i * MIN }));
  const manual = [1, 2, 3, 4].map((i) => ({ lastChecked: T0 - i * MIN }));
  const seen = lastSeenFrom([...docs, ...manual, { lastChecked: 0 }, {}, { lastChecked: T0 + HOUR }], T0);
  assert.equal(seen, T0 - 6 * HOUR);
  assert.equal(lastSeenFrom([{ lastChecked: 5 }], T0), 5);
  assert.equal(lastSeenFrom([{ lastChecked: 0 }], T0), null);
});

test("old recovery: only an UP, only on the first run, only after the limit", () => {
  const up = { from: "offline", to: "online", checkFrequencyMinutes: 5, now: T0 + MIN };
  assert.equal(isOldRecovery(run(), up), false);
  assert.equal(isOldRecovery(run({ awayMs: OLD_NEWS_AFTER_MS }), up), false);
  assert.equal(isOldRecovery(run({ awayMs: 2 * HOUR + MIN }), up), false, "the longest pause deploy mode allows");
  const long = run({ awayMs: OLD_NEWS_AFTER_MS + 1 });
  assert.equal(isOldRecovery(long, up), true);
  assert.equal(isOldRecovery({ ...long, first: false }, up), false);
  assert.equal(isOldRecovery({ ...long, awayMs: null }, up), false);
  assert.equal(isOldRecovery(long, { ...up, from: "online", to: "offline" }), false, "a DOWN is true now");
  assert.equal(isOldRecovery(long, { ...up, from: "unknown" }), false);
  assert.equal(isOldRecovery(long, { ...up, checkFrequencyMinutes: 1440 }), false, "a daily check is never more punctual");
  assert.equal(isOldRecovery(long, { ...up, now: T0 + HOUR }), false, "a check that moved here later was not waiting for us");
});

test("restartedStreak: failures from another confirmation do not count, the rest stay", () => {
  const now = T0;
  const fresh = { consecutiveFailures: 0, lastFailureTime: null };
  assert.deepEqual(restartedStreak(run(), { status: "online", consecutiveFailures: 2, lastFailureTime: now - 6 * MIN }, now, WINDOW), fresh);
  assert.deepEqual(restartedStreak(run(), { status: "online", consecutiveFailures: 2 }, now, WINDOW), fresh);
  assert.equal(restartedStreak(run(), { status: "online", consecutiveFailures: 2, lastFailureTime: now - 2 * MIN }, now, WINDOW), null);
  assert.equal(restartedStreak(run(), { status: "offline", consecutiveFailures: 9, lastFailureTime: now - HOUR }, now, WINDOW), null);
  assert.equal(restartedStreak(run({ first: false }), { status: "online", consecutiveFailures: 2, lastFailureTime: now - HOUR }, now, WINDOW), null);
  assert.equal(restartedStreak(run(), { status: "online", consecutiveFailures: 0 }, now, WINDOW), null);
});

test("attemptsForDown: one failure is enough only when the other region saw it too", () => {
  const alone = { peerConfirmedDown: false, immediateRecheck: true };
  assert.equal(attemptsForDown(run(), 1, alone), 2);
  assert.equal(attemptsForDown(run(), 4, alone), 4);
  assert.equal(attemptsForDown(run(), 1, { ...alone, peerConfirmedDown: true }), 1);
  assert.equal(attemptsForDown(run(), 1, { ...alone, immediateRecheck: false }), 1);
  assert.equal(attemptsForDown(run({ first: false }), 1, alone), 1);
});

test("pingMayBeLost: only a ping that was due while we were away", () => {
  const away = run({ awayMs: 10 * MIN });
  const ping = (dueAt: number, status = "online") => ({ status, intervalMs: HOUR, graceMs: 0, lastPingAt: dueAt - HOUR });
  assert.equal(pingMayBeLost(away, ping(T0 - 5 * MIN)), true);
  assert.equal(pingMayBeLost(away, ping(T0 - 11 * MIN)), false, "overdue before we left");
  assert.equal(pingMayBeLost(away, ping(T0 + MIN)), false, "due after we were back");
  assert.equal(pingMayBeLost(away, ping(T0 - 5 * MIN, "offline")), false);
  assert.equal(pingMayBeLost({ ...away, first: false }, ping(T0 - 5 * MIN)), false);
  const slack = (dueAt: number) => ({ ...ping(dueAt), graceMs: 12 * MIN });
  assert.equal(pingMayBeLost(away, slack(T0 - 15 * MIN)), true, "still in its grace period when we left");
  assert.equal(pingMayBeLost(away, slack(T0 - 23 * MIN)), false, "late before we left");
  assert.equal(pingMayBeLost(away, slack(T0 + 11 * MIN)), true, "came a little early, into the pause");
  assert.equal(pingMayBeLost(away, slack(T0 + 13 * MIN)), false);
});

test("pingMayBeLost: a daily job that stopped gets no extra day from a deploy hours later", () => {
  const daily = (dueAt: number) => ({ status: "online", lastPingAt: dueAt - 24 * HOUR, intervalMs: 24 * HOUR, graceMs: 4.8 * HOUR });
  const deploy = run({ awayMs: 2 * MIN });
  assert.equal(pingMayBeLost(deploy, daily(T0 - 2 * HOUR)), false);
  assert.equal(pingMayBeLost(deploy, daily(T0 - 10 * MIN)), true);
  assert.equal(pingMayBeLost(deploy, daily(T0 + 20 * MIN)), false);
});
