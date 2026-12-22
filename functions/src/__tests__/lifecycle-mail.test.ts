import test from "node:test";
import assert from "node:assert/strict";

import {
  accountUptimePercent,
  allSwitchesOff,
  calendarDaysBetween,
  day30UptimeStart,
  decideDay30,
  decideOneCheck,
  decidePostTrial,
  decideWelcome,
  decideZeroCheck,
  dueSweepMail,
  parseMailSwitches,
  recommendPlan,
  toMillis,
  DAY30_AFTER_MS,
  LIFECYCLE_MAIL_LATE_MS,
  LIFECYCLE_MAIL_LOOKBACK_MS,
  LIFECYCLE_MAIL_MIN_GAP_MS,
  ONE_CHECK_AFTER_MS,
  POST_TRIAL_AFTER_EXPIRY_MS,
  WELCOME_MAX_DELAY_MS,
  WELCOME_SWITCH_SLACK_MS,
  ZERO_CHECK_AFTER_MS,
  type MailSwitch,
  type MailSwitches,
  type SweepMailUser,
} from "../lifecycle-mail-policy";
import {
  buildDay30Summary,
  buildOneCheckNudge,
  buildPostTrialFollowUp,
  buildWelcome,
  buildZeroCheckNudge,
  lostLines,
  planUrl,
  ADD_CHECK_URL,
  LIFECYCLE_MAIL_REPLY_TO,
  type PlanFacts,
} from "../lifecycle-mail-copy";
import type { ReverseTrialState } from "../reverse-trial-policy";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** The moment the owner turned the switch on. */
const SWITCHED_ON = 1_800_000_000_000;
const ON: MailSwitch = { on: true, enabledAt: SWITCHED_ON };
const OFF: MailSwitch = { on: false, enabledAt: 0 };

const allOn = (): MailSwitches => ({ welcome: ON, zeroCheck: ON, oneCheck: ON, postTrial: ON, day30: ON });

const trialOf = (signupAt: number, over: Partial<ReverseTrialState> = {}): ReverseTrialState => ({
  startedAt: signupAt,
  endsAt: signupAt + 7 * DAY,
  convertedAt: 0,
  expiredAt: 0,
  outcome: null,
  tierSource: "reverse_trial",
  ...over,
});

/** A trial that ended on Free at `expiredAt`. */
const endedFree = (signupAt: number, expiredAt: number): ReverseTrialState =>
  trialOf(signupAt, { expiredAt, outcome: "free", tierSource: "clerk" });

const userOf = (signupAt: number, over: Partial<SweepMailUser> = {}): SweepMailUser => ({
  signupAt,
  tier: "nano",
  trial: trialOf(signupAt),
  checkCount: 0,
  enabledCheckCount: 0,
  sent: { zeroCheck: 0, oneCheck: 0, postTrial: 0, day30: 0 },
  lastMailAt: 0,
  ...over,
});

const PLAN: PlanFacts = { freeMaxChecks: 50, freeIntervalMinutes: 5, freeRetentionDays: 60, indieMaxChecks: 100 };

// ── switches ────────────────────────────────────────────────────────────────

test("no switch doc: everything is off and nothing is written", () => {
  for (const data of [null, undefined, {}]) {
    const { switches, patch } = parseMailSwitches(data, SWITCHED_ON);
    assert.deepEqual(switches, allSwitchesOff());
    assert.deepEqual(patch, {});
  }
});

test("only an exact `enabled: true` turns a switch on", () => {
  const { switches } = parseMailSwitches(
    { welcome: { enabled: "true" }, zeroCheck: { enabled: 1 }, oneCheck: true, postTrial: { on: true }, day30: { enabled: false } },
    SWITCHED_ON,
  );
  assert.deepEqual(switches, allSwitchesOff());
});

test("a switch seen on for the first time is dated now, and the date is written back", () => {
  const { switches, patch } = parseMailSwitches({ zeroCheck: { enabled: true } }, SWITCHED_ON);
  assert.deepEqual(switches.zeroCheck, { on: true, enabledAt: SWITCHED_ON });
  assert.deepEqual(patch, { zeroCheck: SWITCHED_ON });
  assert.equal(switches.oneCheck.on, false, "the other switches stay off");
});

test("a dated switch keeps its date on later runs", () => {
  const { switches, patch } = parseMailSwitches({ day30: { enabled: true, enabledAt: SWITCHED_ON } }, SWITCHED_ON + 9 * DAY);
  assert.deepEqual(switches.day30, { on: true, enabledAt: SWITCHED_ON });
  assert.deepEqual(patch, {});
});

test("turning a switch off clears its date, so on again later starts fresh", () => {
  const off = parseMailSwitches({ oneCheck: { enabled: false, enabledAt: SWITCHED_ON } }, SWITCHED_ON + DAY);
  assert.equal(off.switches.oneCheck.on, false);
  assert.deepEqual(off.patch, { oneCheck: null });
  const again = parseMailSwitches({ oneCheck: { enabled: true } }, SWITCHED_ON + 20 * DAY);
  assert.equal(again.switches.oneCheck.enabledAt, SWITCHED_ON + 20 * DAY);
});

test("a start date in the future keeps the switch off until then", () => {
  const data = { welcome: { enabled: true, enabledAt: SWITCHED_ON + DAY } };
  assert.equal(parseMailSwitches(data, SWITCHED_ON).switches.welcome.on, false);
  assert.equal(parseMailSwitches(data, SWITCHED_ON + DAY).switches.welcome.on, true);
});

test("the date may be a number, a Firestore Timestamp or a date string", () => {
  assert.equal(toMillis(SWITCHED_ON), SWITCHED_ON);
  assert.equal(toMillis({ toMillis: () => SWITCHED_ON }), SWITCHED_ON);
  assert.equal(toMillis({ seconds: SWITCHED_ON / 1000 }), SWITCHED_ON);
  assert.equal(toMillis("2026-12-05T00:00:00Z"), Date.UTC(2026, 11, 5));
  assert.equal(toMillis("soon"), 0);
  assert.equal(toMillis(-5), 0);
});

// ── the backfill guard ──────────────────────────────────────────────────────

test("turning every switch on mails nobody who was already past the trigger", () => {
  const now = SWITCHED_ON + HOUR;
  // Existing accounts of every age, each in the state its email looks for.
  for (const ageDays of [1.5, 2, 3.5, 5, 10, 14.5, 20, 30.5, 33, 200]) {
    const signup = now - ageDays * DAY;
    const candidates: SweepMailUser[] = [
      userOf(signup),
      userOf(signup, { checkCount: 1, enabledCheckCount: 1 }),
      userOf(signup, { tier: "free", checkCount: 3, enabledCheckCount: 3, trial: endedFree(signup, signup + 7 * DAY) }),
    ];
    for (const u of candidates) {
      const d = dueSweepMail(u, now, allOn());
      assert.ok("skip" in d, `age ${ageDays} days must not be mailed on switch-on, got ${JSON.stringify(d)}`);
    }
  }
});

test("the guard is on the trigger, not on signup: signed up before the switch, crossed 24 h after it", () => {
  const signup = SWITCHED_ON - 20 * HOUR;
  const u = userOf(signup);
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS + HOUR, ON), { send: true });
  // One hour earlier and the trigger falls before the switch.
  const earlier = userOf(SWITCHED_ON - 25 * HOUR);
  assert.deepEqual(decideZeroCheck(earlier, SWITCHED_ON + HOUR, ON), { skip: "before_switch" });
});

test("each email has its own switch", () => {
  const signup = SWITCHED_ON + DAY;
  const u = userOf(signup);
  const now = signup + ZERO_CHECK_AFTER_MS + HOUR;
  const onlyOneCheck: MailSwitches = { ...allSwitchesOff(), oneCheck: ON };
  assert.deepEqual(dueSweepMail(u, now, onlyOneCheck), { skip: "off" });
  assert.deepEqual(dueSweepMail(u, now, { ...allSwitchesOff(), zeroCheck: ON }), { send: "zeroCheck" });
  assert.deepEqual(decideZeroCheck(u, now, OFF), { skip: "off" });
});

// ── zero-check nudge ────────────────────────────────────────────────────────

test("zero checks: not before 24 h, then once, then never after the late window", () => {
  const signup = SWITCHED_ON + DAY;
  const u = userOf(signup);
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS - 1, ON), { skip: "too_new" });
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS, ON), { send: true });
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS + LIFECYCLE_MAIL_LATE_MS, ON), { send: true });
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS + LIFECYCLE_MAIL_LATE_MS + 1, ON), { skip: "too_late" });
  const sent = userOf(signup, { sent: { zeroCheck: signup + DAY, oneCheck: 0, postTrial: 0, day30: 0 } });
  assert.deepEqual(decideZeroCheck(sent, signup + 2 * DAY, ON), { skip: "done" });
});

test("zero checks: an account with a monitor, even a paused one, is not nudged", () => {
  const signup = SWITCHED_ON + DAY;
  const u = userOf(signup, { checkCount: 1, enabledCheckCount: 0 });
  assert.deepEqual(decideZeroCheck(u, signup + ZERO_CHECK_AFTER_MS, ON), { skip: "has_checks" });
});

test("an account with no known signup time gets nothing", () => {
  const u = userOf(0, { trial: trialOf(0, { startedAt: 0, endsAt: 0 }) });
  assert.deepEqual(decideZeroCheck(u, SWITCHED_ON + 5 * DAY, ON), { skip: "unknown_signup" });
  assert.deepEqual(decideDay30(u, SWITCHED_ON + 40 * DAY, ON), { skip: "unknown_signup" });
});

// ── one-check nudge ─────────────────────────────────────────────────────────

test("one check: day 3, exactly one monitor", () => {
  const signup = SWITCHED_ON + DAY;
  const at = signup + ONE_CHECK_AFTER_MS;
  assert.deepEqual(decideOneCheck(userOf(signup, { checkCount: 1, enabledCheckCount: 1 }), at, ON), { send: true });
  assert.deepEqual(decideOneCheck(userOf(signup, { checkCount: 1, enabledCheckCount: 1 }), at - 1, ON), { skip: "too_new" });
  assert.deepEqual(decideOneCheck(userOf(signup, { checkCount: 0 }), at, ON), { skip: "not_one_check" });
  assert.deepEqual(decideOneCheck(userOf(signup, { checkCount: 2, enabledCheckCount: 2 }), at, ON), { skip: "not_one_check" });
});

// ── post-trial follow up ────────────────────────────────────────────────────

test("post trial: a week after the trial ended on Free", () => {
  const signup = SWITCHED_ON + DAY;
  const expired = signup + 7 * DAY + 50 * 60 * 1000;
  const u = userOf(signup, { tier: "free", checkCount: 2, enabledCheckCount: 2, trial: endedFree(signup, expired) });
  assert.deepEqual(decidePostTrial(u, expired + POST_TRIAL_AFTER_EXPIRY_MS - 1, ON), { skip: "too_new" });
  assert.deepEqual(decidePostTrial(u, expired + POST_TRIAL_AFTER_EXPIRY_MS, ON), { send: true });
  assert.deepEqual(
    decidePostTrial(u, expired + POST_TRIAL_AFTER_EXPIRY_MS + LIFECYCLE_MAIL_LATE_MS + 1, ON),
    { skip: "too_late" },
  );
});

test("post trial: not for a running trial, a paid outcome, a payer or an empty account", () => {
  const signup = SWITCHED_ON + DAY;
  const expired = signup + 7 * DAY;
  const at = expired + POST_TRIAL_AFTER_EXPIRY_MS;
  const base = { tier: "free", checkCount: 2, enabledCheckCount: 2 };
  assert.deepEqual(decidePostTrial(userOf(signup, base), at, ON), { skip: "trial_not_ended_free" });
  assert.deepEqual(
    decidePostTrial(userOf(signup, { ...base, trial: trialOf(signup, { expiredAt: expired, outcome: "paid", convertedAt: expired }) }), at, ON),
    { skip: "trial_not_ended_free" },
  );
  assert.deepEqual(
    decidePostTrial(userOf(signup, { ...base, tier: "indie", trial: endedFree(signup, expired) }), at, ON),
    { skip: "not_free" },
  );
  assert.deepEqual(
    decidePostTrial(userOf(signup, { tier: "free", checkCount: 0, trial: endedFree(signup, expired) }), at, ON),
    { skip: "no_checks" },
  );
});

test("post trial: a trial that ended before the switch came on is never followed up late", () => {
  // Ended 8 days before the switch: its day-14 trigger was 1 day before it.
  const expired = SWITCHED_ON - 8 * DAY;
  const signup = expired - 7 * DAY;
  const u = userOf(signup, { tier: "free", checkCount: 1, enabledCheckCount: 1, trial: endedFree(signup, expired) });
  assert.deepEqual(decidePostTrial(u, SWITCHED_ON + HOUR, ON), { skip: "before_switch" });
});

// ── day 30 summary ──────────────────────────────────────────────────────────

test("day 30: free account with a running monitor", () => {
  const signup = SWITCHED_ON + DAY;
  const at = signup + DAY30_AFTER_MS;
  const free = { tier: "free", trial: endedFree(signup, signup + 7 * DAY) };
  assert.deepEqual(decideDay30(userOf(signup, { ...free, checkCount: 3, enabledCheckCount: 2 }), at, ON), { send: true });
  assert.deepEqual(decideDay30(userOf(signup, { ...free, checkCount: 3, enabledCheckCount: 2 }), at - 1, ON), { skip: "too_new" });
  assert.deepEqual(decideDay30(userOf(signup, { ...free, checkCount: 3, enabledCheckCount: 0 }), at, ON), { skip: "no_enabled_checks" });
  assert.deepEqual(decideDay30(userOf(signup, { ...free, checkCount: 0 }), at, ON), { skip: "no_enabled_checks" });
  assert.deepEqual(decideDay30(userOf(signup, { ...free, tier: "nano", checkCount: 3, enabledCheckCount: 3 }), at, ON), { skip: "not_free" });
});

test("the sweep's lookback covers the latest moment any email can go out", () => {
  assert.ok(LIFECYCLE_MAIL_LOOKBACK_MS > DAY30_AFTER_MS + LIFECYCLE_MAIL_LATE_MS);
  assert.ok(LIFECYCLE_MAIL_LOOKBACK_MS > 7 * DAY + POST_TRIAL_AFTER_EXPIRY_MS + LIFECYCLE_MAIL_LATE_MS);
});

// ── one a night, spaced out ─────────────────────────────────────────────────

test("no second lifecycle email within 36 hours of the last one; it goes out the night after", () => {
  const signup = SWITCHED_ON + DAY;
  const at = signup + ONE_CHECK_AFTER_MS + HOUR;
  const u = userOf(signup, { checkCount: 1, enabledCheckCount: 1, lastMailAt: at - 20 * HOUR });
  assert.deepEqual(dueSweepMail(u, at, allOn()), { skip: "too_soon_after_last" });
  assert.deepEqual(dueSweepMail({ ...u }, at - 20 * HOUR + LIFECYCLE_MAIL_MIN_GAP_MS, allOn()), { send: "oneCheck" });
});

test("a full run of one account: each email once, on its day", () => {
  const signup = SWITCHED_ON + DAY;
  const switches = allOn();
  const expired = signup + 7 * DAY;
  let u = userOf(signup);
  const night = (day: number) => signup + day * DAY + 6 * HOUR;
  const mailed: Array<[number, string]> = [];
  for (let day = 0; day <= 40; day++) {
    // Adds one monitor on day 2. The trial ends on Free on day 7.
    if (day === 2) u = { ...u, checkCount: 1, enabledCheckCount: 1 };
    if (day === 7) u = { ...u, tier: "free", trial: endedFree(signup, expired) };
    const d = dueSweepMail(u, night(day), switches);
    if ("send" in d) {
      mailed.push([day, d.send]);
      u = { ...u, sent: { ...u.sent, [d.send]: night(day) }, lastMailAt: night(day) };
    }
  }
  assert.deepEqual(mailed, [[1, "zeroCheck"], [3, "oneCheck"], [14, "postTrial"], [30, "day30"]]);
});

// ── welcome ─────────────────────────────────────────────────────────────────

test("welcome: new signup after the switch, once", () => {
  const signup = SWITCHED_ON + DAY;
  assert.deepEqual(decideWelcome({ createdAt: signup, now: signup + 2000, sw: ON, welcomeAt: 0 }), { send: true });
  assert.deepEqual(decideWelcome({ createdAt: signup, now: signup + 2000, sw: ON, welcomeAt: signup + 1000 }), { skip: "done" });
  assert.deepEqual(decideWelcome({ createdAt: signup, now: signup + 2000, sw: OFF, welcomeAt: 0 }), { skip: "off" });
  assert.deepEqual(decideWelcome({ createdAt: null, now: signup, sw: ON, welcomeAt: 0 }), { skip: "unknown_signup" });
});

test("welcome: an old account or a replayed webhook gets none", () => {
  const before = SWITCHED_ON - WELCOME_SWITCH_SLACK_MS - 1;
  assert.deepEqual(decideWelcome({ createdAt: before, now: SWITCHED_ON + 1000, sw: ON, welcomeAt: 0 }), { skip: "before_switch" });
  assert.deepEqual(
    decideWelcome({ createdAt: SWITCHED_ON - 300 * DAY, now: SWITCHED_ON + 1000, sw: ON, welcomeAt: 0 }),
    { skip: "before_switch" },
  );
  const signup = SWITCHED_ON + DAY;
  assert.deepEqual(
    decideWelcome({ createdAt: signup, now: signup + WELCOME_MAX_DELAY_MS + 1, sw: ON, welcomeAt: 0 }),
    { skip: "stale_signup" },
  );
});

test("welcome: the signup whose webhook first sees the switch on still gets it", () => {
  // The code dates the switch when it first sees it on, a moment after the account was created.
  const signup = SWITCHED_ON - 3000;
  assert.deepEqual(decideWelcome({ createdAt: signup, now: SWITCHED_ON, sw: ON, welcomeAt: 0 }), { send: true });
});

// ── plan and uptime helpers ─────────────────────────────────────────────────

test("the recommended plan is the cheapest that gives back what was used", () => {
  const base = { checkCount: 4, domainIntelOff: 0, regionsReset: 0, indieMaxChecks: 100 };
  assert.equal(recommendPlan(base), "indie");
  assert.equal(recommendPlan({ ...base, domainIntelOff: 1 }), "nano");
  assert.equal(recommendPlan({ ...base, regionsReset: 2 }), "nano");
  assert.equal(recommendPlan({ ...base, checkCount: 101 }), "nano");
});

/** What getTimeWeightedUptime answers for monitors with these [up, down] times. */
const measured = (times: Array<[number, number]>, incomplete: string[] = []) => ({
  uptime: new Map(times.map(([upMs, downMs], i) => [`check${i}`, { upMs, downMs }])),
  incomplete: new Set(incomplete),
});

test("day 30 uptime starts at signup, for a mail on time and for a late one", () => {
  const signup = SWITCHED_ON + 7 * HOUR;
  const onTime = signup + DAY30_AFTER_MS;
  const latest = onTime + LIFECYCLE_MAIL_LATE_MS;
  assert.deepEqual(decideDay30(userOf(signup, { tier: "free", trial: endedFree(signup, signup + 7 * DAY), checkCount: 1, enabledCheckCount: 1 }), latest, ON), { send: true });
  assert.equal(day30UptimeStart(signup, onTime), signup);
  assert.equal(day30UptimeStart(signup, latest), signup, "the first days are not lost");
});

test("day 30 uptime never reads further back than the sweep looks", () => {
  const now = SWITCHED_ON + 400 * DAY;
  for (const signup of [0, SWITCHED_ON, Number.NaN, -Infinity]) {
    assert.equal(day30UptimeStart(signup, now), now - LIFECYCLE_MAIL_LOOKBACK_MS);
  }
});

test("account uptime is time up over measured time, summed over the monitors", () => {
  assert.equal(accountUptimePercent(measured([[30 * DAY, 0], [29 * DAY, DAY]])), "98.33");
  // A monitor added yesterday weighs by its time, not as half the account.
  assert.equal(accountUptimePercent(measured([[30 * DAY, 0], [0, HOUR]])), "99.86");
  // Nothing measured on one monitor does not pull the others down.
  assert.equal(accountUptimePercent(measured([[30 * DAY, 0], [0, 0]])), "100");
  assert.equal(accountUptimePercent(measured([[0, DAY]])), "0.00", "measured and always down is a real 0");
});

test("account uptime never rounds an outage up to 100", () => {
  assert.equal(accountUptimePercent(measured([[30 * DAY, 0]])), "100");
  assert.equal(accountUptimePercent(measured(Array.from({ length: 500 }, (_, i) => [31 * DAY, i === 0 ? 1 : 0]))), "99.99");
  assert.equal(accountUptimePercent(measured([[99_999, 1]])), "99.99");
});

test("account uptime is unknown, not 0, when nothing was measured or a monitor could not be read", () => {
  assert.equal(accountUptimePercent(measured([[0, 0], [0, 0]])), null);
  assert.equal(accountUptimePercent(measured([])), null);
  assert.equal(accountUptimePercent(measured([[30 * DAY, 0], [0, 0]], ["check1"])), null);
});

// ── copy ────────────────────────────────────────────────────────────────────

const ALL_COPY = () => [
  buildWelcome({ firstName: "Ada", trialEndsAt: Date.UTC(2026, 11, 12), checkCount: 0, hostnames: [], plan: PLAN }),
  buildWelcome({ firstName: null, trialEndsAt: null, checkCount: 1, hostnames: ["shop.example.com"], plan: PLAN }),
  buildZeroCheckNudge({ firstName: "Ada", daysSinceSignup: 1, trialDaysLeft: 6 }),
  buildZeroCheckNudge({ firstName: null, daysSinceSignup: 3, trialDaysLeft: 0 }),
  buildOneCheckNudge({ firstName: "Ada", host: "shop.example.com", domainExpiryIncluded: true, inTrial: true }),
  buildOneCheckNudge({ firstName: null, host: null, domainExpiryIncluded: false, inTrial: false }),
  buildPostTrialFollowUp({
    firstName: "Ada", enabledCheckCount: 4, hostnames: ["shop.example.com", "api.example.com"],
    changes: { slowedChecks: 3, pausedChecks: 0, domainIntelOff: 2, regionsReset: 1 }, recommended: "nano", plan: PLAN,
  }),
  buildPostTrialFollowUp({
    firstName: null, enabledCheckCount: 1, hostnames: ["shop.example.com"],
    changes: { slowedChecks: 0, pausedChecks: 0, domainIntelOff: 0, regionsReset: 0 }, recommended: "indie", plan: PLAN,
  }),
  buildDay30Summary({
    firstName: "Ada", enabledCheckCount: 3, hostnames: ["shop.example.com", "api.example.com"],
    incidents: 2, lastIncidentHost: "api.example.com", uptimePercent: "99.95", plan: PLAN,
  }),
  buildDay30Summary({
    firstName: null, enabledCheckCount: 1, hostnames: ["shop.example.com"],
    incidents: 0, lastIncidentHost: null, uptimePercent: null, plan: PLAN,
  }),
];

test("no em dash, en dash or double hyphen anywhere in the copy", () => {
  for (const mail of ALL_COPY()) {
    for (const part of [mail.subject, mail.text]) {
      const dashes = [String.fromCharCode(0x2014), String.fromCharCode(0x2013), "-".repeat(2)];
      assert.ok(!dashes.some((d) => part.includes(d)), `dash punctuation in: ${mail.subject}`);
      assert.ok(!/undefined|null|NaN/.test(part), `unfilled value in: ${mail.subject}`);
    }
  }
});

test("replies go to connect@exit1.dev", () => {
  assert.equal(LIFECYCLE_MAIL_REPLY_TO, "connect@exit1.dev");
});

test("welcome names the trial end date and the one next step", () => {
  const mail = buildWelcome({ firstName: "Ada", trialEndsAt: Date.UTC(2026, 11, 12), checkCount: 0, hostnames: [], plan: PLAN });
  assert.equal(mail.subject, "Welcome to exit1");
  assert.ok(mail.text.startsWith("Hi Ada,"));
  assert.ok(mail.text.includes("12 December"));
  assert.ok(mail.text.includes("add your first monitor"));
  assert.ok(mail.text.includes(ADD_CHECK_URL));
  assert.ok(mail.text.includes("up to 50 monitors, checked every 5 minutes"));
});

test("welcome for an account that already has a monitor asks for two more", () => {
  const mail = buildWelcome({ firstName: null, trialEndsAt: null, checkCount: 1, hostnames: ["shop.example.com"], plan: PLAN });
  assert.ok(mail.text.startsWith("Hi,"));
  assert.ok(mail.text.includes("a monitor on shop.example.com"));
  assert.ok(mail.text.includes("add two more"));
  assert.ok(!mail.text.includes("Nano plan for the first 7 days"));
});

test("zero-check nudge links to adding a monitor and mentions the trial only while it runs", () => {
  const during = buildZeroCheckNudge({ firstName: "Ada", daysSinceSignup: 1, trialDaysLeft: 6 });
  assert.ok(during.text.includes("yesterday"));
  assert.ok(during.text.includes(ADD_CHECK_URL));
  assert.ok(during.text.includes("6 days left"));
  const after = buildZeroCheckNudge({ firstName: null, daysSinceSignup: 3, trialDaysLeft: 0 });
  assert.ok(after.text.includes("3 days ago"));
  assert.ok(!after.text.includes("trial"));
});

test("days since signup are calendar days, so the day before yesterday is never called yesterday", () => {
  // Signed up Monday 08:00 UTC, swept Wednesday 07:00 UTC: 47 hours, two days ago.
  assert.equal(calendarDaysBetween(Date.UTC(2026, 11, 7, 8), Date.UTC(2026, 11, 9, 7)), 2);
  // Signed up Tuesday 06:00 UTC, swept Wednesday 07:00 UTC: yesterday.
  assert.equal(calendarDaysBetween(Date.UTC(2026, 11, 8, 6), Date.UTC(2026, 11, 9, 7)), 1);
  assert.equal(calendarDaysBetween(Date.UTC(2026, 11, 9, 1), Date.UTC(2026, 11, 9, 7)), 0);
  assert.equal(calendarDaysBetween(Date.UTC(2026, 11, 9, 7), Date.UTC(2026, 11, 8, 7)), 0);
});

test("one-check nudge does not promise a one-minute setup for what is already on", () => {
  const mail = buildOneCheckNudge({ firstName: "Ada", host: "shop.example.com", domainExpiryIncluded: true, inTrial: true });
  assert.ok(!mail.text.includes("takes about a minute"));
  assert.ok(mail.text.includes("Add an API or heartbeat monitor here:"));
});

test("one-check nudge gives four things to monitor, each with its own link", () => {
  const mail = buildOneCheckNudge({ firstName: "Ada", host: "shop.example.com", domainExpiryIncluded: true, inTrial: true });
  assert.equal(mail.subject, "What else to monitor besides shop.example.com");
  for (const url of [
    "https://docs.exit1.dev/monitoring/ssl-monitoring",
    "https://app.exit1.dev/domain-intelligence",
    "https://docs.exit1.dev/monitoring/api-checks",
    "https://docs.exit1.dev/monitoring/heartbeats",
    ADD_CHECK_URL,
  ]) {
    assert.ok(mail.text.includes(url), url);
  }
  assert.ok(mail.text.includes("your trial includes it"));
  const free = buildOneCheckNudge({ firstName: null, host: null, domainExpiryIncluded: false, inTrial: false });
  assert.ok(free.text.includes("It is a Nano feature."));
  assert.equal(free.subject, "What else to monitor on exit1");
});

test("post-trial follow up states their own numbers and preselects the plan", () => {
  const mail = buildPostTrialFollowUp({
    firstName: "Ada", enabledCheckCount: 4, hostnames: ["shop.example.com", "api.example.com"],
    changes: { slowedChecks: 3, pausedChecks: 0, domainIntelOff: 2, regionsReset: 1 }, recommended: "nano", plan: PLAN,
  });
  assert.ok(mail.text.includes("4 monitors, including shop.example.com and api.example.com, still running"));
  assert.ok(mail.text.includes("3 monitors were checking faster than every 5 minutes, and now check every 5 minutes"));
  assert.ok(mail.text.includes("domain expiry tracking is off on 2 monitors"));
  assert.ok(mail.text.includes("1 monitor went back to the default region"));
  assert.ok(mail.text.includes("https://app.exit1.dev/billing?tab=plans&plan=nano&period=annual"));
  assert.ok(!mail.text.includes("plan=indie"));
});

test("post-trial follow up for an account that used nothing beyond Free leads with Indie", () => {
  const mail = buildPostTrialFollowUp({
    firstName: null, enabledCheckCount: 1, hostnames: ["shop.example.com"],
    changes: { slowedChecks: 0, pausedChecks: 0, domainIntelOff: 0, regionsReset: 0 }, recommended: "indie", plan: PLAN,
  });
  assert.ok(mail.text.includes("1 monitor on shop.example.com still running"));
  assert.ok(mail.text.includes("What Free does not have:"));
  assert.ok(mail.text.indexOf(planUrl("indie")) < mail.text.indexOf(planUrl("nano")));
});

test("lost lines use singular and plural correctly", () => {
  assert.deepEqual(lostLines({ slowedChecks: 1, pausedChecks: 1, domainIntelOff: 1, regionsReset: 2 }, PLAN), [
    "- 1 monitor was checking faster than every 5 minutes, and now checks every 5 minutes",
    "- 1 monitor is paused, because Free covers 50",
    "- domain expiry tracking is off on 1 monitor",
    "- 2 monitors went back to the default region",
  ]);
  assert.deepEqual(lostLines({ slowedChecks: 0, pausedChecks: 0, domainIntelOff: 0, regionsReset: 0 }, PLAN), []);
});

test("day 30 summary reports monitors, outages and uptime, and leaves uptime out when unknown", () => {
  const mail = buildDay30Summary({
    firstName: "Ada", enabledCheckCount: 3, hostnames: ["shop.example.com", "api.example.com"],
    incidents: 2, lastIncidentHost: "api.example.com", uptimePercent: "99.95", plan: PLAN,
  });
  assert.equal(mail.subject, "Your first 30 days on exit1");
  assert.ok(mail.text.includes("3 monitors, including shop.example.com and api.example.com, checked around the clock"));
  assert.ok(mail.text.includes("2 outages caught, the latest on api.example.com"));
  assert.ok(mail.text.includes("99.95% uptime across your monitors"));
  const quiet = buildDay30Summary({
    firstName: null, enabledCheckCount: 1, hostnames: ["shop.example.com"],
    incidents: 0, lastIncidentHost: null, uptimePercent: null, plan: PLAN,
  });
  assert.ok(quiet.text.includes("no outages"));
  assert.ok(!quiet.text.includes("% uptime"));
  assert.ok(quiet.text.includes(ADD_CHECK_URL), "a one-monitor account is pointed at adding more");
});

test("every email carries the reply-stop opt-out", () => {
  for (const mail of ALL_COPY()) assert.ok(mail.text.includes("reply \"stop\""), mail.subject);
});
