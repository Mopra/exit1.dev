/**
 * Copy for the five new-user emails (see lifecycle-mail-policy.ts for who gets
 * which, and when). Plain text from Morten, like the trial emails, so a reply
 * reaches a person.
 *
 * Pure and firestore-free so the copy is unit-tested
 * (__tests__/lifecycle-mail.test.ts). Plan numbers (monitor caps, intervals)
 * are passed in by the caller from TIER_LIMITS, so a plan change cannot leave
 * a stale number in an email.
 */
import { describeMonitors } from "./trial-invite-email";
import type { UpgradePlan } from "./lifecycle-mail-policy";

const APP = "https://app.exit1.dev";
const DOCS = "https://docs.exit1.dev";

/** Replies go to the shared inbox. */
export const LIFECYCLE_MAIL_REPLY_TO = "connect@exit1.dev";

/**
 * The Checks page. `add=1` asks the page to open the "add monitor" form; until
 * the page reads it, the link lands on the Checks page with the add button.
 */
export const ADD_CHECK_URL = `${APP}/checks?add=1`;
export const CHECKS_URL = `${APP}/checks`;
export const DOMAIN_EXPIRY_URL = `${APP}/domain-intelligence`;
export const SSL_DOCS_URL = `${DOCS}/monitoring/ssl-monitoring`;
export const API_CHECK_DOCS_URL = `${DOCS}/monitoring/api-checks`;
export const HEARTBEAT_DOCS_URL = `${DOCS}/monitoring/heartbeats`;

/** The plan grid on the Billing page with one plan preselected, billed yearly. */
export function planUrl(plan: UpgradePlan): string {
  return `${APP}/billing?tab=plans&plan=${plan}&period=annual`;
}

/** Prices as shown on the Billing page. Mirrors src/components/billing/plan-matrix-data.ts. */
const PLAN_PRICE: Record<UpgradePlan, string> = {
  indie: "$3/mo billed yearly, or $4 monthly",
  nano: "$7/mo billed yearly, or $9 monthly",
};

export interface LifecycleMail {
  subject: string;
  text: string;
}

/** Free and paid plan numbers the copy quotes. */
export interface PlanFacts {
  freeMaxChecks: number;
  freeIntervalMinutes: number;
  freeRetentionDays: number;
  indieMaxChecks: number;
}

const greeting = (firstName: string | null) => {
  const name = firstName?.trim();
  return name ? `Hi ${name},` : "Hi,";
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "every minute" / "every 5 minutes". */
const everyN = (n: number) => (n === 1 ? "every minute" : `every ${n} minutes`);
/** "1 minute" / "5 minutes". */
const span = (n: number) => plural(n, "minute", "minutes");

/** "1 monitor on a.com" / "3 monitors, including a.com and b.com,". Ends ready for a verb. */
const monitorsSubject = (count: number, hostnames: string[]) => {
  const d = describeMonitors(count, hostnames).replace(/^a monitor/, "1 monitor");
  return d.includes(",") ? `${d},` : d;
};

const SIGN_OFF = ["Morten", "exit1.dev"];
const OPT_OUT = "PS: If you would rather not get emails like this, reply \"stop\" and I will not send more.";

/** "12 December", in UTC. */
export function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
}

// ----------------------------------------------------------------------------
// 1. Welcome
// ----------------------------------------------------------------------------

export function buildWelcome(opts: {
  firstName: string | null;
  /** When the 7-day Nano trial ends, or null when the account has no trial. */
  trialEndsAt: number | null;
  /** Monitors already on the account. Usually 0 at signup. */
  checkCount: number;
  hostnames: string[];
  plan: PlanFacts;
}): LifecycleMail {
  const { plan } = opts;
  const free = `up to ${plan.freeMaxChecks} monitors, checked ${everyN(plan.freeIntervalMinutes)}`;
  const setup = opts.trialEndsAt
    ? [
      `Your account is on the Nano plan for the first 7 days. It is free and needs no card. Nano gives you 30-second checks, domain expiry tracking and a choice of region for where your checks run from.`,
      "",
      `On ${formatDay(opts.trialEndsAt)} the account moves to the Free plan (${free}) unless you choose to keep Nano. Nothing is deleted either way.`,
    ]
    : [`Your account is on the Free plan: ${free}.`];
  const next = opts.checkCount > 0
    ? [
      `You already have ${describeMonitors(opts.checkCount, opts.hostnames)} running, so the first step is done. The one thing I would do next is add two more: the page your customers pay on, and one API endpoint or cron job. Those are the outages people miss.`,
      ADD_CHECK_URL,
    ]
    : [
      "The one thing to do now is add your first monitor. Paste a URL and we start checking it right away:",
      ADD_CHECK_URL,
    ];
  const text = [
    greeting(opts.firstName),
    "",
    "Morten here, I build exit1. Thanks for signing up.",
    "",
    ...setup,
    "",
    ...next,
    "",
    "If something is unclear or broken, just reply. I read every answer.",
    "",
    ...SIGN_OFF,
    "",
    OPT_OUT,
  ].join("\n");
  return { subject: "Welcome to exit1", text };
}

// ----------------------------------------------------------------------------
// 2. Zero-check nudge
// ----------------------------------------------------------------------------

export function buildZeroCheckNudge(opts: {
  firstName: string | null;
  /** Whole days since signup, for the opening line. */
  daysSinceSignup: number;
  /** Whole days left of the Nano trial, 0 when it is over or there was none. */
  trialDaysLeft: number;
}): LifecycleMail {
  const d = Math.max(1, Math.floor(opts.daysSinceSignup));
  const when = d === 1 ? "yesterday" : `${d} days ago`;
  const trial = opts.trialDaysLeft > 0
    ? [`Your Nano trial has ${plural(opts.trialDaysLeft, "day", "days")} left, so you can try 30-second checks while it lasts.`, ""]
    : [];
  const text = [
    greeting(opts.firstName),
    "",
    `You signed up for exit1 ${when}, but there is no monitor on the account yet. So right now we are not watching anything for you.`,
    "",
    "Adding one takes about a minute. Paste the URL of your site and we start checking it right away:",
    ADD_CHECK_URL,
    "",
    ...trial,
    "If you got stuck or something did not work, reply and tell me. I read every answer.",
    "",
    ...SIGN_OFF,
    "",
    OPT_OUT,
  ].join("\n");
  return { subject: "Your exit1 account has no monitors yet", text };
}

// ----------------------------------------------------------------------------
// 3. One-check nudge
// ----------------------------------------------------------------------------

export function buildOneCheckNudge(opts: {
  firstName: string | null;
  /** Host of the one monitor, when it has one. */
  host: string | null;
  /** True while the account can use domain expiry tracking (Nano trial or a Nano plan). */
  domainExpiryIncluded: boolean;
  /** True while the Nano trial is running. */
  inTrial: boolean;
}): LifecycleMail {
  const domainNote = opts.inTrial
    ? "It is a Nano feature, and your trial includes it."
    : opts.domainExpiryIncluded
      ? "Your plan includes it."
      : "It is a Nano feature.";
  const text = [
    greeting(opts.firstName),
    "",
    `You have ${describeMonitors(1, opts.host ? [opts.host] : [])} running on exit1. Most outages people miss are not on the homepage, so here are four more things worth watching. Each takes about a minute to set up.`,
    "",
    "1. SSL certificate expiry. It is already on for every https monitor, and we warn you before the certificate runs out:",
    SSL_DOCS_URL,
    "",
    `2. Domain expiry. We track the registration date and warn you before the domain lapses. ${domainNote}`,
    DOMAIN_EXPIRY_URL,
    "",
    "3. An API endpoint. Check the status code and a value in the response, not only that the server answers:",
    API_CHECK_DOCS_URL,
    "",
    "4. A cron job or backup. A heartbeat monitor tells you when a job stops reporting in:",
    HEARTBEAT_DOCS_URL,
    "",
    "Add any of them here:",
    ADD_CHECK_URL,
    "",
    "If something is missing or in your way, reply and tell me.",
    "",
    ...SIGN_OFF,
    "",
    OPT_OUT,
  ].join("\n");
  const subject = opts.host ? `What else to monitor besides ${opts.host}` : "What else to monitor on exit1";
  return { subject, text };
}

// ----------------------------------------------------------------------------
// 4. Post-trial follow up
// ----------------------------------------------------------------------------

/** What the drop to Free changed, as recorded when the trial ended (reverseTrialChanges on the user doc). */
export interface PostTrialChanges {
  slowedChecks: number;
  pausedChecks: number;
  domainIntelOff: number;
  regionsReset: number;
}

/** Lines for what the account no longer has. Empty when it used nothing beyond Free. */
export function lostLines(c: PostTrialChanges, plan: PlanFacts): string[] {
  const every = everyN(plan.freeIntervalMinutes);
  const lines: string[] = [];
  if (c.slowedChecks > 0) {
    lines.push(`- ${plural(c.slowedChecks, "monitor was", "monitors were")} checking faster than ${every}, and now ${c.slowedChecks === 1 ? "checks" : "check"} ${every}`);
  }
  if (c.pausedChecks > 0) {
    lines.push(`- ${plural(c.pausedChecks, "monitor is", "monitors are")} paused, because Free covers ${plan.freeMaxChecks}`);
  }
  if (c.domainIntelOff > 0) {
    lines.push(`- domain expiry tracking is off on ${plural(c.domainIntelOff, "monitor", "monitors")}`);
  }
  if (c.regionsReset > 0) {
    lines.push(`- ${plural(c.regionsReset, "monitor", "monitors")} went back to the default region`);
  }
  return lines;
}

export function buildPostTrialFollowUp(opts: {
  firstName: string | null;
  /** Monitors running now. */
  enabledCheckCount: number;
  hostnames: string[];
  changes: PostTrialChanges;
  /** The plan the link preselects. */
  recommended: UpgradePlan;
  plan: PlanFacts;
}): LifecycleMail {
  const { plan, recommended } = opts;
  const kept = opts.enabledCheckCount > 0
    ? `- ${monitorsSubject(opts.enabledCheckCount, opts.hostnames)} still running`
    : "- your monitors and their settings, though none is running right now";
  const lost = lostLines(opts.changes, plan);
  const pitch = recommended === "indie"
    ? [
      `On Free an outage can run for up to ${span(plan.freeIntervalMinutes)} before we see it. Indie checks every minute and covers ${plan.indieMaxChecks} monitors (${PLAN_PRICE.indie}):`,
      planUrl("indie"),
      "",
      `If you want the 30-second checks and domain expiry tracking back, that is Nano (${PLAN_PRICE.nano}):`,
      planUrl("nano"),
    ]
    : [
      `To get all of it back, that is Nano (${PLAN_PRICE.nano}):`,
      planUrl("nano"),
    ];
  const text = [
    greeting(opts.firstName),
    "",
    "Your Nano trial on exit1 ended a week ago and the account has been on Free since. Here is where that leaves you.",
    "",
    "What you kept:",
    kept,
    `- alerts, ${plan.freeRetentionDays} days of history and a status page`,
    "",
    ...(lost.length > 0
      ? ["What changed when the trial ended:", ...lost]
      : ["What Free does not have:", "- 30-second checks, domain expiry tracking and a choice of region"]),
    "",
    ...pitch,
    "",
    "If the trial did not show you what you needed, reply and tell me what was missing.",
    "",
    ...SIGN_OFF,
    "",
    OPT_OUT,
  ].join("\n");
  return { subject: "Your exit1 account, a week after the trial", text };
}

// ----------------------------------------------------------------------------
// 5. Day 30 value summary
// ----------------------------------------------------------------------------

export function buildDay30Summary(opts: {
  firstName: string | null;
  /** Monitors running now. Always 1 or more: the email is skipped otherwise. */
  enabledCheckCount: number;
  hostnames: string[];
  /** Times a monitor went down since it was added. */
  incidents: number;
  /** Host of the monitor that went down most recently, if any did. */
  lastIncidentHost: string | null;
  /** "99.95" style, or null when there is no history to report yet. */
  uptimePercent: string | null;
  plan: PlanFacts;
}): LifecycleMail {
  const { plan } = opts;
  const n = opts.enabledCheckCount;
  const watched = `- ${monitorsSubject(n, opts.hostnames)} checked around the clock`;
  const caught = opts.incidents > 0
    ? `- ${plural(opts.incidents, "outage", "outages")} caught${opts.lastIncidentHost ? `, the latest on ${opts.lastIncidentHost}` : ""}`
    : "- no outages: nothing went down while we were watching";
  const uptime = opts.uptimePercent ? [`- ${opts.uptimePercent}% uptime across your ${n === 1 ? "monitor" : "monitors"}`] : [];
  const next = n === 1
    ? [
      `You have one monitor. The outages people miss are usually on the second or third thing: a checkout page, an API endpoint, a cron job. Free covers ${plan.freeMaxChecks} monitors, so adding them costs nothing:`,
      ADD_CHECK_URL,
    ]
    : [
      "The full history and response times are here:",
      CHECKS_URL,
    ];
  const text = [
    greeting(opts.firstName),
    "",
    "You have been on exit1 for 30 days. Here is what we watched for you in that time:",
    "",
    watched,
    caught,
    ...uptime,
    "",
    ...next,
    "",
    `On Free we check ${everyN(plan.freeIntervalMinutes)} at most. If you ever need to hear about an outage sooner, Indie checks every minute (${PLAN_PRICE.indie}):`,
    planUrl("indie"),
    "",
    "If something is missing or in your way, reply and tell me.",
    "",
    ...SIGN_OFF,
    "",
    OPT_OUT,
  ].join("\n");
  return { subject: "Your first 30 days on exit1", text };
}
