/**
 * Who gets which new-user email, and when. Pure and firestore-free so the
 * rules are unit-tested (__tests__/lifecycle-mail.test.ts).
 *
 * Five emails, each behind its own switch:
 *   welcome    on signup, from the Clerk user.created webhook
 *   zeroCheck  about 24 h after signup, the account has no monitor
 *   oneCheck   about day 3, the account has exactly one monitor
 *   postTrial  7 days after the reverse trial ended on Free (about day 14)
 *   day30      30 days after signup, Free account with a live monitor
 *
 * THE BACKFILL GUARD. Every switch is OFF until the owner turns it on, and
 * each one remembers the moment it was turned on (`enabledAt`). A user only
 * qualifies when they cross the trigger AFTER that moment: the trigger time
 * (signup + 24 h, signup + 3 days, trial end + 7 days, signup + 30 days) must
 * be at or after `enabledAt`. So turning a switch on mails nobody that night.
 * It only arms the email for people who reach that point from then on, which
 * is a handful a day and never the existing base.
 *
 * Each email goes once per user, ever, recorded as a `lifecycle.*At` stamp on
 * the user doc.
 */
import { floorUptime } from "./badge-svg";
import { isReverseTrialActive, type ReverseTrialState } from "./reverse-trial-policy";
import { uptimePercentage } from "./time-weighted-uptime-sql";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type LifecycleMailKind = "welcome" | "zeroCheck" | "oneCheck" | "postTrial" | "day30";

/** The four the nightly sweep sends. The welcome is sent by the signup webhook. */
export type SweepMailKind = Exclude<LifecycleMailKind, "welcome">;

export const LIFECYCLE_MAIL_KINDS: LifecycleMailKind[] = ["welcome", "zeroCheck", "oneCheck", "postTrial", "day30"];
export const SWEEP_MAIL_KINDS: SweepMailKind[] = ["zeroCheck", "oneCheck", "postTrial", "day30"];

/** Field under `lifecycle` on the user doc that records each email as sent. */
export const LIFECYCLE_MAIL_STAMP: Record<LifecycleMailKind, string> = {
  welcome: "welcomeAt",
  zeroCheck: "zeroCheckNudgeAt",
  oneCheck: "oneCheckNudgeAt",
  postTrial: "postTrialFollowUpAt",
  day30: "day30SummaryAt",
};

// ----------------------------------------------------------------------------
// Switches (Firestore: system_settings/lifecycle_emails)
// ----------------------------------------------------------------------------

/**
 * The switch document. One map per email:
 *
 *   welcome:   { enabled: true, enabledAt: 1765000000000 }
 *   zeroCheck: { enabled: false }
 *
 * The owner only sets `enabled`. The code writes `enabledAt` the first time it
 * sees a switch on, and removes it again when the switch is off, so turning a
 * switch off and on later starts from the new moment instead of the old one.
 * A dry run never writes to this document.
 */
export const LIFECYCLE_MAIL_SWITCH_DOC = "system_settings/lifecycle_emails";

export interface MailSwitch {
  on: boolean;
  /** When the switch was turned on, in ms. 0 while it is off. */
  enabledAt: number;
}

export type MailSwitches = Record<LifecycleMailKind, MailSwitch>;

export function allSwitchesOff(): MailSwitches {
  return {
    welcome: { on: false, enabledAt: 0 },
    zeroCheck: { on: false, enabledAt: 0 },
    oneCheck: { on: false, enabledAt: 0 },
    postTrial: { on: false, enabledAt: 0 },
    day30: { on: false, enabledAt: 0 },
  };
}

/** Milliseconds from a number, a Firestore Timestamp or a date string. 0 when it is none of those. */
export function toMillis(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) && t > 0 ? t : 0;
  }
  if (v && typeof v === "object") {
    const o = v as { toMillis?: unknown; seconds?: unknown };
    if (typeof o.toMillis === "function") return toMillis((o.toMillis as () => unknown).call(v));
    if (typeof o.seconds === "number") return toMillis(o.seconds * 1000);
  }
  return 0;
}

/**
 * What to write back to the switch doc: a number sets `<kind>.enabledAt`, null
 * removes it. Empty when the doc needs no change.
 */
export type SwitchPatch = Partial<Record<LifecycleMailKind, number | null>>;

/**
 * Read the switch doc. Anything that is not exactly `enabled: true` is OFF, so
 * a missing doc, a typo or a string "true" sends nothing.
 *
 * A switch that is on but has no `enabledAt` yet counts as turned on right
 * now, and the patch records that. A switch with an `enabledAt` in the future
 * stays off until then, which lets the owner schedule a start.
 */
export function parseMailSwitches(
  data: Record<string, unknown> | null | undefined,
  now: number,
): { switches: MailSwitches; patch: SwitchPatch } {
  const switches = allSwitchesOff();
  const patch: SwitchPatch = {};
  for (const kind of LIFECYCLE_MAIL_KINDS) {
    const raw = data?.[kind];
    const entry = (raw && typeof raw === "object" ? raw : {}) as { enabled?: unknown; enabledAt?: unknown };
    const hasStamp = entry.enabledAt !== undefined && entry.enabledAt !== null;
    if (entry.enabled !== true) {
      if (hasStamp) patch[kind] = null;
      continue;
    }
    const at = toMillis(entry.enabledAt);
    if (at === 0) {
      patch[kind] = now;
      switches[kind] = { on: true, enabledAt: now };
    } else if (at <= now) {
      switches[kind] = { on: true, enabledAt: at };
    }
  }
  return { switches, patch };
}

// ----------------------------------------------------------------------------
// Timing
// ----------------------------------------------------------------------------

/** Zero-check nudge: this long after signup. */
export const ZERO_CHECK_AFTER_MS = 1 * DAY_MS;
/** One-check nudge: this long after signup. */
export const ONE_CHECK_AFTER_MS = 3 * DAY_MS;
/** Post-trial follow up: this long after the trial ended on Free. Trial is 7 days, so about day 14. */
export const POST_TRIAL_AFTER_EXPIRY_MS = 7 * DAY_MS;
/** Value summary: this long after signup. */
export const DAY30_AFTER_MS = 30 * DAY_MS;

/**
 * How long after its trigger an email may still go out. A missed night (the
 * cap, a provider error, a failed lookup) is retried, but a "day 3" email is
 * never sent on day 20.
 */
export const LIFECYCLE_MAIL_LATE_MS = 4 * DAY_MS;

/**
 * Never two lifecycle emails to one person on consecutive nights. Counts the
 * emails here and the older ones (no-channel notice, trial reminder, trial
 * ended). A blocked email is retried on later nights inside its late window.
 */
export const LIFECYCLE_MAIL_MIN_GAP_MS = 36 * HOUR_MS;

/** All four sweep emails together, per nightly run. Expected volume is under ten. */
export const NIGHTLY_LIFECYCLE_MAIL_CAP = 25;

/**
 * How far back the sweep looks for signups. The latest any email can go out is
 * day 30 plus the late window; two days of slack on top.
 */
export const LIFECYCLE_MAIL_LOOKBACK_MS = DAY30_AFTER_MS + LIFECYCLE_MAIL_LATE_MS + 2 * DAY_MS;

/**
 * The welcome is sent from the webhook, seconds after the account is created,
 * and the first signup after a switch is turned on is also the moment the code
 * stamps `enabledAt`. This slack lets that signup through. It reaches back at
 * most one hour before the switch, never further.
 */
export const WELCOME_SWITCH_SLACK_MS = 1 * HOUR_MS;

/** A user.created event older than this is a replay, not a signup. No welcome. */
export const WELCOME_MAX_DELAY_MS = 1 * DAY_MS;

// ----------------------------------------------------------------------------
// Decisions
// ----------------------------------------------------------------------------

export type MailSkip =
  | "off"
  | "done"
  | "unknown_signup"
  | "before_switch"
  | "too_new"
  | "too_late"
  | "stale_signup"
  | "has_checks"
  | "not_one_check"
  | "no_checks"
  | "no_enabled_checks"
  | "trial_not_ended_free"
  | "not_free"
  | "in_trial"
  | "too_soon_after_last";

export type MailDecision = { send: true } | { skip: MailSkip };

const SEND: MailDecision = { send: true };
const skip = (reason: MailSkip): MailDecision => ({ skip: reason });

/**
 * The shared timing rule: the switch is on, the user crossed the trigger after
 * it was turned on, and the trigger is neither in the future nor too long ago.
 */
export function decideTiming(opts: { triggerAt: number; now: number; sw: MailSwitch; sentAt: number }): MailDecision {
  const { triggerAt, now, sw, sentAt } = opts;
  if (!sw.on) return skip("off");
  if (sentAt > 0) return skip("done");
  if (!Number.isFinite(triggerAt) || triggerAt <= 0) return skip("unknown_signup");
  // The backfill guard. See the file header.
  if (triggerAt < sw.enabledAt) return skip("before_switch");
  if (now < triggerAt) return skip("too_new");
  if (now > triggerAt + LIFECYCLE_MAIL_LATE_MS) return skip("too_late");
  return SEND;
}

/** Welcome email, decided inside the user.created webhook. */
export function decideWelcome(opts: {
  createdAt: number | null;
  now: number;
  sw: MailSwitch;
  welcomeAt: number;
}): MailDecision {
  const { createdAt, now, sw, welcomeAt } = opts;
  if (!sw.on) return skip("off");
  if (welcomeAt > 0) return skip("done");
  if (createdAt === null || !Number.isFinite(createdAt) || createdAt <= 0) return skip("unknown_signup");
  if (createdAt < sw.enabledAt - WELCOME_SWITCH_SLACK_MS) return skip("before_switch");
  if (now - createdAt > WELCOME_MAX_DELAY_MS) return skip("stale_signup");
  return SEND;
}

/** One account as the nightly sweep sees it. Everything comes from the user doc and the check counts. */
export interface SweepMailUser {
  /** When the account signed up. The reverse trial starts in the signup webhook, so its start is the signup. */
  signupAt: number;
  /** Cached tier on the user doc. */
  tier: string;
  trial: ReverseTrialState;
  /** Every monitor on the account, paused ones included. */
  checkCount: number;
  /** Monitors that are running. */
  enabledCheckCount: number;
  /** When each of these emails was sent, 0 when it was not. */
  sent: Record<SweepMailKind, number>;
  /** The latest lifecycle email of any kind sent to this user, 0 when none. */
  lastMailAt: number;
}

export function decideZeroCheck(u: SweepMailUser, now: number, sw: MailSwitch): MailDecision {
  const t = decideTiming({ triggerAt: u.signupAt > 0 ? u.signupAt + ZERO_CHECK_AFTER_MS : 0, now, sw, sentAt: u.sent.zeroCheck });
  if ("skip" in t) return t;
  if (u.checkCount > 0) return skip("has_checks");
  return SEND;
}

export function decideOneCheck(u: SweepMailUser, now: number, sw: MailSwitch): MailDecision {
  const t = decideTiming({ triggerAt: u.signupAt > 0 ? u.signupAt + ONE_CHECK_AFTER_MS : 0, now, sw, sentAt: u.sent.oneCheck });
  if ("skip" in t) return t;
  if (u.checkCount !== 1) return skip("not_one_check");
  return SEND;
}

/**
 * The trial ended and the account dropped to Free a week ago. Anyone who
 * subscribed since is skipped here on the cached tier, and again by a live
 * Clerk lookup right before the send.
 */
export function decidePostTrial(u: SweepMailUser, now: number, sw: MailSwitch): MailDecision {
  if (!sw.on) return skip("off");
  if (u.sent.postTrial > 0) return skip("done");
  if (u.trial.outcome !== "free" || u.trial.expiredAt === 0) return skip("trial_not_ended_free");
  const t = decideTiming({ triggerAt: u.trial.expiredAt + POST_TRIAL_AFTER_EXPIRY_MS, now, sw, sentAt: u.sent.postTrial });
  if ("skip" in t) return t;
  if (u.tier !== "free") return skip("not_free");
  // "What you kept" has nothing to say to an account with no monitors.
  if (u.checkCount < 1) return skip("no_checks");
  return SEND;
}

/** 30 days in, on Free, with at least one monitor running. */
export function decideDay30(u: SweepMailUser, now: number, sw: MailSwitch): MailDecision {
  const t = decideTiming({ triggerAt: u.signupAt > 0 ? u.signupAt + DAY30_AFTER_MS : 0, now, sw, sentAt: u.sent.day30 });
  if ("skip" in t) return t;
  if (u.tier !== "free") return skip("not_free");
  if (isReverseTrialActive(u.trial, now)) return skip("in_trial");
  if (u.enabledCheckCount < 1) return skip("no_enabled_checks");
  return SEND;
}

const DECIDERS: Record<SweepMailKind, (u: SweepMailUser, now: number, sw: MailSwitch) => MailDecision> = {
  zeroCheck: decideZeroCheck,
  oneCheck: decideOneCheck,
  postTrial: decidePostTrial,
  day30: decideDay30,
};

/**
 * The one email, if any, this user is due tonight. At most one per night, and
 * none within LIFECYCLE_MAIL_MIN_GAP_MS of the last lifecycle email they got.
 */
export function dueSweepMail(
  u: SweepMailUser,
  now: number,
  switches: MailSwitches,
): { send: SweepMailKind } | { skip: MailSkip } {
  for (const kind of SWEEP_MAIL_KINDS) {
    const d = DECIDERS[kind](u, now, switches[kind]);
    if ("send" in d) {
      if (u.lastMailAt > 0 && now - u.lastMailAt < LIFECYCLE_MAIL_MIN_GAP_MS) return { skip: "too_soon_after_last" };
      return { send: kind };
    }
  }
  return { skip: "off" };
}

// ----------------------------------------------------------------------------
// Which plan the post-trial email points at
// ----------------------------------------------------------------------------

export type UpgradePlan = "indie" | "nano";

/**
 * The cheapest plan that gives back what the account used during the trial.
 * Domain expiry tracking and region choice are Nano features; so is anything
 * past Indie's monitor cap. Everything else fits Indie.
 */
export function recommendPlan(opts: {
  checkCount: number;
  domainIntelOff: number;
  regionsReset: number;
  indieMaxChecks: number;
}): UpgradePlan {
  if (opts.domainIntelOff > 0 || opts.regionsReset > 0) return "nano";
  if (opts.checkCount > opts.indieMaxChecks) return "nano";
  return "indie";
}

/**
 * Calendar days from one moment to a later one, in UTC. Signed up Monday,
 * mailed Wednesday morning is 2, even when fewer than 48 hours passed, so the
 * zero-check email never says "yesterday" about the day before. Never below 0.
 */
export function calendarDaysBetween(fromMs: number, toMs: number): number {
  const day = (ms: number) => Math.floor(ms / DAY_MS);
  return Math.max(0, day(toMs) - day(fromMs));
}

/**
 * Where the day 30 email's uptime starts: at signup, so a mail that goes out a
 * few days late still covers the same time as its outage count. Never further
 * back than the sweep looks for signups, which bounds the BigQuery read even
 * when the signup time is missing or wrong.
 */
export function day30UptimeStart(signupAt: number, now: number): number {
  const earliest = now - LIFECYCLE_MAIL_LOOKBACK_MS;
  return Number.isFinite(signupAt) ? Math.max(signupAt, earliest) : earliest;
}

/**
 * Uptime over all monitors of an account, "99.95" style: time up / (time up +
 * confirmed downtime), summed over the monitors. Rounded down, so only a true
 * 100 reads "100". Null when nothing was measured, or when a monitor could not
 * be looked up: a figure without it would not be the account's.
 */
export function accountUptimePercent(result: {
  uptime: ReadonlyMap<string, { upMs: number; downMs: number }>;
  incomplete: ReadonlySet<string>;
}): string | null {
  if (result.incomplete.size > 0) return null;
  let upMs = 0;
  let downMs = 0;
  for (const u of result.uptime.values()) {
    upMs += u.upMs;
    downMs += u.downMs;
  }
  const pct = floorUptime(uptimePercentage(upMs, downMs));
  if (pct === null) return null;
  return pct === 100 ? "100" : pct.toFixed(2);
}
