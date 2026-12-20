/**
 * The five new-user emails, the Firestore and provider side. The rules are in
 * lifecycle-mail-policy.ts and the copy in lifecycle-mail-copy.ts.
 *
 *   sendWelcomeEmail     called by the Clerk user.created webhook
 *   sendLifecycleMails   called once per run by the nightly lifecycle sweep
 *
 * Every email is OFF until its switch in system_settings/lifecycle_emails is
 * turned on, and a switch only covers users who cross the trigger after it was
 * turned on (the backfill guard, see the policy file). Deploying this sends
 * nothing.
 *
 * Each email is sent once per user (a `lifecycle.*At` stamp on the user doc),
 * skips addresses in emailSuppressions (hard bounces and complaints) and skips
 * contacts marked unsubscribed in Day3. Sent from Morten's address through
 * the transactional seam (email-send.ts, category "lifecycle"), so the
 * provider flag decides: Day3 normally, Resend as the fallback.
 *
 * Cost, per nightly run with all switches on (about 10 signups a week):
 *   1 read of the switch doc
 *   about 55 user docs: one range query on reverseTrialStartedAt, 36 days back
 *   per email sent (about 5 a night, capped at 25): 1 suppression read, the
 *   user's check docs (1 to 3 reads for most accounts), 1 stamp write
 *   zero-check only: 1 teamMembers read (a query with limit 1) per due user
 *   day 30 only: one BigQuery query on check_daily_summaries bounded to the
 *   last 31 days, 8.8 MB scanned (dry run), billed as 10 MB, about 1.5 a day
 * With every switch off the run costs the 1 switch read and nothing else.
 * The welcome costs 4 reads and 1 write per signup, about 1.5 signups a day.
 * With its switch off it costs 1 read per signup.
 */
import * as logger from "firebase-functions/logger";
import { FieldValue } from "firebase-admin/firestore";
import { firestore, fetchTierFromClerkStrict } from "./init";
import { TIER_LIMITS } from "./config";
import { getClerkSecretKey, getDay3ApiKey } from "./env";
import { createBigQuery } from "./bigquery-client";
import { sendTransactionalEmail } from "./email-send";
import { getDay3Contact } from "./day3-sync";
import { getActiveSuppressions } from "./email-suppression";
import { fetchClerkUserFacts, type ClerkUserFacts } from "./clerk-users";
import { RESEND_RATE_LIMIT_MS } from "./resend-sync";
import { sleep } from "./contact-model";
import { hostnameOf, TRIAL_INVITE_FROM } from "./trial-invite-email";
import { pastSoftDeadline } from "./lifecycle-policy";
import { TEAM_MEMBERS_COLLECTION } from "./team-access";
import { isReverseTrialActive, readReverseTrial, reverseTrialDaysLeft } from "./reverse-trial-policy";
import {
  allSwitchesOff,
  calendarDaysBetween,
  decideWelcome,
  dueSweepMail,
  formatUptime,
  parseMailSwitches,
  recommendPlan,
  LIFECYCLE_MAIL_LOOKBACK_MS,
  LIFECYCLE_MAIL_STAMP,
  LIFECYCLE_MAIL_SWITCH_DOC,
  SWEEP_MAIL_KINDS,
  DAY30_AFTER_MS,
  type LifecycleMailKind,
  type MailSwitches,
  type SweepMailKind,
  type SweepMailUser,
} from "./lifecycle-mail-policy";
import {
  buildDay30Summary,
  buildOneCheckNudge,
  buildPostTrialFollowUp,
  buildWelcome,
  buildZeroCheckNudge,
  LIFECYCLE_MAIL_REPLY_TO,
  type LifecycleMail,
  type PlanFacts,
} from "./lifecycle-mail-copy";

const DAY_MS = 24 * 60 * 60 * 1000;

const planFacts = (): PlanFacts => ({
  freeMaxChecks: TIER_LIMITS.free.maxChecks,
  freeIntervalMinutes: TIER_LIMITS.free.minCheckIntervalMinutes,
  freeRetentionDays: TIER_LIMITS.free.retentionDays,
  indieMaxChecks: TIER_LIMITS.indie.maxChecks,
});

// ----------------------------------------------------------------------------
// Switches
// ----------------------------------------------------------------------------

/**
 * Read the switches. Any failure reads as everything OFF: a Firestore problem
 * must never be able to start a send.
 *
 * Also keeps `enabledAt` honest: stamps it the first time a switch is seen on,
 * removes it when the switch is off. A failed write-back is only logged. The
 * in-memory value is "now", so the worst case is that the next run stamps a
 * slightly later moment, which only makes the guard stricter.
 *
 * `persist: false` (a dry run) reads only and never writes the doc.
 */
export async function loadMailSwitches(now: number = Date.now(), persist = true): Promise<MailSwitches> {
  let parsed: ReturnType<typeof parseMailSwitches>;
  const ref = firestore.doc(LIFECYCLE_MAIL_SWITCH_DOC);
  try {
    const snap = await ref.get();
    parsed = parseMailSwitches(snap.exists ? (snap.data() as Record<string, unknown>) : null, now);
  } catch (e) {
    logger.warn("[lifecycle-mail] switch doc unreadable; treating every email as off", {
      error: (e as Error)?.message ?? String(e),
    });
    return allSwitchesOff();
  }

  const kinds = Object.keys(parsed.patch) as LifecycleMailKind[];
  if (persist && kinds.length > 0) {
    const write: Record<string, { enabledAt: number | FieldValue }> = {};
    for (const kind of kinds) {
      const v = parsed.patch[kind];
      write[kind] = { enabledAt: typeof v === "number" ? v : FieldValue.delete() };
    }
    try {
      await ref.set(write, { merge: true });
      logger.info("[lifecycle-mail] switch dates updated", { patch: parsed.patch });
    } catch (e) {
      logger.warn("[lifecycle-mail] could not write switch dates back", {
        error: (e as Error)?.message ?? String(e),
      });
    }
  }
  return parsed.switches;
}

// ----------------------------------------------------------------------------
// Shared pieces
// ----------------------------------------------------------------------------

type Gate = "ok" | "suppressed" | "unsubscribed" | "lookup_failed";

/**
 * May this address get lifecycle mail? No for a hard-bounced or complained
 * address (emailSuppressions), no for a contact that unsubscribed in Day3.
 * A contact Day3 does not know is fine. Any other lookup failure means "not
 * this run".
 */
async function mailGate(day3Key: string, email: string): Promise<Gate> {
  try {
    if ((await getActiveSuppressions([email])).length > 0) return "suppressed";
  } catch (e) {
    logger.warn("[lifecycle-mail] suppression lookup failed", { error: (e as Error)?.message ?? String(e) });
    return "lookup_failed";
  }
  const contact = await getDay3Contact(day3Key, email);
  if (contact.ok) return contact.contact?.status === "unsubscribed" ? "unsubscribed" : "ok";
  const code = String(contact.error ?? "").toLowerCase();
  return code.includes("not_found") || code === "http_404" ? "ok" : "lookup_failed";
}

interface MailCheck {
  host: string | null;
  disabled: boolean;
  downtimeCount: number;
  lastDowntime: number;
}

/** The user's monitors with the few fields the copy needs. Only read for users about to be mailed. */
async function loadMailChecks(uid: string): Promise<MailCheck[]> {
  const snap = await firestore
    .collection("checks")
    .where("userId", "==", uid)
    .select("url", "name", "disabled", "downtimeCount", "lastDowntime")
    .limit(500)
    .get();
  return snap.docs.map((d) => {
    const name = ((d.get("name") as string | undefined) ?? "").trim();
    return {
      host: hostnameOf(d.get("url") as string | undefined) ?? (name || null),
      disabled: d.get("disabled") === true,
      downtimeCount: Math.max(0, Number(d.get("downtimeCount")) || 0),
      lastDowntime: Math.max(0, Number(d.get("lastDowntime")) || 0),
    };
  });
}

/**
 * True when this user is a team member on someone else's account. Their own
 * account is empty on purpose: the monitors they work with live on the owner's
 * account, so "we are not watching anything for you" would be wrong.
 */
async function isTeamMember(uid: string): Promise<boolean> {
  const snap = await firestore.collection(TEAM_MEMBERS_COLLECTION).where("memberUid", "==", uid).limit(1).get();
  return !snap.empty;
}

const hostsOf = (checks: MailCheck[]) => checks.map((c) => c.host).filter((h): h is string => Boolean(h));

let bq: ReturnType<typeof createBigQuery> | null = null;

/**
 * Online and total samples for one user from the pre-aggregated daily table.
 * Bounded below by `startMs`, as every query here must be: 8.8 MB scanned for
 * a 31-day window (dry run 2026-12-05). Null on any failure, and the email
 * then leaves the uptime line out.
 */
async function loadUptime(uid: string, startMs: number, endMs: number): Promise<{ online: number; total: number } | null> {
  try {
    bq = bq ?? createBigQuery();
    const [rows] = await bq.query({
      query: `
        SELECT SUM(online_checks) AS online_checks, SUM(total_checks) AS total_checks
        FROM \`${bq.projectId}.checks.check_daily_summaries\`
        WHERE user_id = @userId
          AND day >= DATE(@startDate)
          AND day <= DATE(@endDate)
      `,
      params: { userId: uid, startDate: new Date(startMs), endDate: new Date(endMs) },
    });
    const row = (rows as Array<Record<string, unknown>>)[0];
    if (!row) return null;
    return { online: Number(row.online_checks) || 0, total: Number(row.total_checks) || 0 };
  } catch (e) {
    logger.warn("[lifecycle-mail] uptime lookup failed; sending without it", {
      userId: uid,
      error: (e as Error)?.message ?? String(e),
    });
    return null;
  }
}

/**
 * Send one email through the transactional seam and stamp it. The idempotency
 * key makes a replay a no-op at the provider. Stamps only after the provider
 * accepted the message.
 */
async function deliver(
  opts: { uid: string; kind: LifecycleMailKind; to: string; body: LifecycleMail },
): Promise<"sent" | "failed" | "stamp_failed"> {
  try {
    await sendTransactionalEmail({
      from: TRIAL_INVITE_FROM,
      to: opts.to,
      subject: opts.body.subject,
      text: opts.body.text,
      replyTo: LIFECYCLE_MAIL_REPLY_TO,
      idempotencyKey: `lifecycle-${opts.kind}:${opts.uid}`,
      category: "lifecycle",
      meta: { kind: `lifecycle_${opts.kind}`, userId: opts.uid },
    });
  } catch (e) {
    logger.warn("[lifecycle-mail] send failed", {
      userId: opts.uid,
      kind: opts.kind,
      error: (e as Error)?.message ?? String(e),
    });
    return "failed";
  }
  try {
    await firestore.collection("users").doc(opts.uid).set(
      { lifecycle: { [LIFECYCLE_MAIL_STAMP[opts.kind]]: Date.now() } },
      { merge: true },
    );
    return "sent";
  } catch (e) {
    logger.error("[lifecycle-mail] STAMP FAILED after a successful send; this user may be contacted again", {
      userId: opts.uid,
      kind: opts.kind,
      error: (e as Error)?.message ?? String(e),
    });
    return "stamp_failed";
  }
}

// ----------------------------------------------------------------------------
// 1. Welcome, from the signup webhook
// ----------------------------------------------------------------------------

export type WelcomeOutcome =
  | "sent"
  | "failed"
  | "stamp_failed"
  | "not_configured"
  | "suppressed"
  | "unsubscribed"
  | "lookup_failed"
  | "off"
  | "done"
  | "before_switch"
  | "stale_signup"
  | "unknown_signup";

/**
 * Send the welcome email to a new signup. Never throws: the webhook's answer
 * to Clerk must not depend on an email.
 */
export async function sendWelcomeEmail(opts: {
  uid: string;
  email: string;
  firstName: string | null;
  createdAt: number | null;
}): Promise<WelcomeOutcome> {
  try {
    const now = Date.now();
    const switches = await loadMailSwitches(now);
    if (!switches.welcome.on) return "off";

    const snap = await firestore.collection("users").doc(opts.uid).get();
    const data = snap.exists ? (snap.data() as Record<string, unknown>) : {};
    const lc = (data.lifecycle as Record<string, unknown> | undefined) ?? {};
    const decision = decideWelcome({
      createdAt: opts.createdAt,
      now,
      sw: switches.welcome,
      welcomeAt: Number(lc[LIFECYCLE_MAIL_STAMP.welcome]) || 0,
    });
    if ("skip" in decision) return decision.skip as WelcomeOutcome;

    const day3Key = getDay3ApiKey();
    if (!day3Key) return "not_configured";
    const gate = await mailGate(day3Key, opts.email);
    if (gate !== "ok") return gate;

    const trial = readReverseTrial(data);
    const checks = await loadMailChecks(opts.uid);
    const body = buildWelcome({
      firstName: opts.firstName,
      trialEndsAt: isReverseTrialActive(trial, now) ? trial.endsAt : null,
      checkCount: checks.length,
      hostnames: hostsOf(checks.filter((c) => !c.disabled)),
      plan: planFacts(),
    });
    return await deliver({ uid: opts.uid, kind: "welcome", to: opts.email, body });
  } catch (e) {
    logger.warn("[lifecycle-mail] welcome email error", { userId: opts.uid, error: (e as Error)?.message ?? String(e) });
    return "failed";
  }
}

// ----------------------------------------------------------------------------
// 2 to 5. The nightly emails
// ----------------------------------------------------------------------------

export interface LifecycleMailResult {
  dryRun: boolean;
  /** Which switches were on for this run. */
  on: Record<SweepMailKind, boolean>;
  /** Recent signups read from Firestore. */
  examined: number;
  /** Users the rules made due tonight, before the address and billing checks. */
  due: number;
  /** Emails sent (or, on a dry run, that would be), per kind. */
  sent: Record<SweepMailKind, number>;
  skippedNoEmail: number;
  skippedSuppressed: number;
  skippedUnsubscribed: number;
  /** Subscribed since the cached tier was written. */
  skippedSubscribed: number;
  /** Zero-check only: the user is a team member on another account. */
  skippedTeamMember: number;
  /** The account changed since the counts were loaded (for example its last monitor was paused). */
  skippedChanged: number;
  failed: number;
  stampFailed: number;
  truncated: boolean;
  sampleUserIds: string[];
}

const zeroCounts = (): Record<SweepMailKind, number> => ({ zeroCheck: 0, oneCheck: 0, postTrial: 0, day30: 0 });

/** Stamps of every lifecycle email, old and new, except the welcome: used to space emails out. */
const SPACING_STAMPS = [
  "noChannelNotifiedAt",
  "trialInvite1At",
  "trialInvite2At",
  "reverseTrialReminderAt",
  "reverseTrialEndedEmailAt",
  ...SWEEP_MAIL_KINDS.map((k) => LIFECYCLE_MAIL_STAMP[k]),
];

/**
 * Send tonight's zero-check, one-check, post-trial and day-30 emails.
 *
 * Reads only recent signups: one range query on `reverseTrialStartedAt`, which
 * the signup webhook writes for every account, bounded to the last 36 days.
 * It never scans the user base, and an account from before the reverse trial
 * (2026-10-15) cannot even be read by it.
 *
 * `counts` is the sweep's already-loaded monitor count per user, so deciding
 * who is due costs no extra reads. On a dry run `sent` is what a real run
 * would send; the read-only lookups still run so the numbers are honest.
 */
export async function sendLifecycleMails(opts: {
  dryRun: boolean;
  limit: number;
  counts: Map<string, { checkCount: number; enabledCheckCount: number }>;
  facts: Map<string, ClerkUserFacts>;
  startedAt: number;
}): Promise<LifecycleMailResult> {
  const { dryRun, limit, counts, startedAt } = opts;
  const now = Date.now();
  const switches = await loadMailSwitches(now, !dryRun);
  const result: LifecycleMailResult = {
    dryRun,
    on: {
      zeroCheck: switches.zeroCheck.on,
      oneCheck: switches.oneCheck.on,
      postTrial: switches.postTrial.on,
      day30: switches.day30.on,
    },
    examined: 0,
    due: 0,
    sent: zeroCounts(),
    skippedNoEmail: 0,
    skippedSuppressed: 0,
    skippedUnsubscribed: 0,
    skippedSubscribed: 0,
    skippedTeamMember: 0,
    skippedChanged: 0,
    failed: 0,
    stampFailed: 0,
    truncated: false,
    sampleUserIds: [],
  };
  if (!SWEEP_MAIL_KINDS.some((k) => switches[k].on)) return result;

  const snap = await firestore
    .collection("users")
    .where("reverseTrialStartedAt", ">=", now - LIFECYCLE_MAIL_LOOKBACK_MS)
    .select(
      "tier", "lifecycle", "agentSignup", "tierSource", "reverseTrialChanges",
      "reverseTrialStartedAt", "reverseTrialEndsAt", "reverseTrialConvertedAt",
      "reverseTrialExpiredAt", "reverseTrialOutcome",
    )
    .get();
  result.examined = snap.size;

  interface Due {
    uid: string;
    kind: SweepMailKind;
    user: SweepMailUser;
    changes: Record<string, unknown>;
  }
  const due: Due[] = [];
  for (const doc of snap.docs) {
    if ((doc.get("agentSignup") as { status?: string } | undefined)?.status === "unclaimed") continue;
    // No count row means the sweep did not see this account. Unknown is not zero.
    const c = counts.get(doc.id);
    if (!c) continue;
    const lc = (doc.get("lifecycle") as Record<string, unknown> | undefined) ?? {};
    const trial = readReverseTrial(doc.data());
    const stamp = (k: SweepMailKind) => Number(lc[LIFECYCLE_MAIL_STAMP[k]]) || 0;
    const user: SweepMailUser = {
      signupAt: trial.startedAt,
      tier: typeof doc.get("tier") === "string" ? (doc.get("tier") as string) : "free",
      trial,
      checkCount: c.checkCount,
      enabledCheckCount: c.enabledCheckCount,
      sent: { zeroCheck: stamp("zeroCheck"), oneCheck: stamp("oneCheck"), postTrial: stamp("postTrial"), day30: stamp("day30") },
      lastMailAt: Math.max(0, ...SPACING_STAMPS.map((k) => Number(lc[k]) || 0)),
    };
    const d = dueSweepMail(user, now, switches);
    if ("send" in d) {
      due.push({ uid: doc.id, kind: d.send, user, changes: (doc.get("reverseTrialChanges") as Record<string, unknown> | undefined) ?? {} });
    }
  }
  result.due = due.length;
  if (due.length === 0) {
    logger.info("[lifecycle-mail] run complete", result as unknown as Record<string, unknown>);
    return result;
  }

  const day3Key = getDay3ApiKey();
  const secretKey = getClerkSecretKey();
  if (!day3Key || !secretKey) {
    throw new Error("Day3 or Clerk key is not configured");
  }

  // The sweep only looked up accounts with a monitor. Fetch the rest (the
  // zero-check accounts) in one batched Clerk call.
  const facts = new Map(opts.facts);
  const missing = due.map((d) => d.uid).filter((uid) => !facts.has(uid));
  if (missing.length > 0) {
    for (const [uid, f] of await fetchClerkUserFacts(missing, secretKey, "lifecycle-mail")) facts.set(uid, f);
  }

  const plan = planFacts();
  let budget = limit;

  for (const { uid, kind, user, changes } of due) {
    if (budget <= 0) break;
    if (pastSoftDeadline(startedAt, Date.now())) {
      result.truncated = true;
      break;
    }
    const f = facts.get(uid);
    // No Clerk record this run means unknown, not "no email": try again tomorrow.
    if (!f) {
      result.failed++;
      continue;
    }
    if (!f.email) {
      result.skippedNoEmail++;
      continue;
    }
    const gate = await mailGate(day3Key, f.email);
    if (gate === "suppressed") {
      result.skippedSuppressed++;
      continue;
    }
    if (gate === "unsubscribed") {
      result.skippedUnsubscribed++;
      continue;
    }
    if (gate === "lookup_failed") {
      result.failed++;
      continue;
    }

    // The two emails that point at a paid plan: never to someone who already
    // pays. The cached tier can be stale, so ask Clerk. Unknown means retry.
    if (kind === "postTrial" || kind === "day30") {
      try {
        if ((await fetchTierFromClerkStrict(uid)).tier !== "free") {
          result.skippedSubscribed++;
          continue;
        }
      } catch (e) {
        result.failed++;
        logger.warn("[lifecycle-mail] billing lookup failed; skipping this run", {
          userId: uid,
          error: (e as Error)?.message ?? String(e),
        });
        continue;
      }
    }

    // An invited team member has no monitors of their own and does not need
    // any. Unknown means retry tomorrow.
    if (kind === "zeroCheck") {
      try {
        if (await isTeamMember(uid)) {
          result.skippedTeamMember++;
          continue;
        }
      } catch (e) {
        result.failed++;
        logger.warn("[lifecycle-mail] team lookup failed; skipping this run", {
          userId: uid,
          error: (e as Error)?.message ?? String(e),
        });
        continue;
      }
    }

    if (dryRun) {
      result.sent[kind]++;
      if (result.sampleUserIds.length < 10) result.sampleUserIds.push(uid);
      budget--;
      continue;
    }

    let body: LifecycleMail | null;
    try {
      body = await buildSweepMail({ uid, kind, user, changes, firstName: f.firstName, plan, now });
    } catch (e) {
      result.failed++;
      logger.warn("[lifecycle-mail] email could not be built", { userId: uid, kind, error: (e as Error)?.message ?? String(e) });
      continue;
    }
    if (!body) {
      result.skippedChanged++;
      continue;
    }

    const sendStarted = Date.now();
    const outcome = await deliver({ uid, kind, to: f.email, body });
    if (outcome === "failed") {
      result.failed++;
      continue;
    }
    if (outcome === "stamp_failed") result.stampFailed++;
    else {
      result.sent[kind]++;
      if (result.sampleUserIds.length < 10) result.sampleUserIds.push(uid);
    }
    budget--;

    const remaining = RESEND_RATE_LIMIT_MS - (Date.now() - sendStarted);
    if (remaining > 0) await sleep(remaining);
  }

  logger.info("[lifecycle-mail] run complete", result as unknown as Record<string, unknown>);
  return result;
}

/**
 * Build one nightly email from fresh data. Returns null when the account no
 * longer matches the email (the counts the decision used were loaded a few
 * minutes earlier), in which case nothing is sent and nothing is stamped.
 */
async function buildSweepMail(opts: {
  uid: string;
  kind: SweepMailKind;
  user: SweepMailUser;
  changes: Record<string, unknown>;
  firstName: string | null;
  plan: PlanFacts;
  now: number;
}): Promise<LifecycleMail | null> {
  const { uid, kind, user, firstName, plan, now } = opts;
  const checks = await loadMailChecks(uid);
  const live = checks.filter((c) => !c.disabled);
  const inTrial = isReverseTrialActive(user.trial, now);

  if (kind === "zeroCheck") {
    if (checks.length > 0) return null;
    return buildZeroCheckNudge({
      firstName,
      daysSinceSignup: calendarDaysBetween(user.signupAt, now),
      trialDaysLeft: inTrial ? reverseTrialDaysLeft(user.trial.endsAt, now) : 0,
    });
  }

  if (kind === "oneCheck") {
    if (checks.length !== 1) return null;
    const limits = (TIER_LIMITS as Record<string, { domainIntel?: boolean } | undefined>)[user.tier];
    return buildOneCheckNudge({
      firstName,
      host: checks[0].host,
      // A tier cached from the trial is stale once the trial is over.
      domainExpiryIncluded: limits?.domainIntel === true && (inTrial || user.trial.tierSource !== "reverse_trial"),
      inTrial,
    });
  }

  if (kind === "postTrial") {
    if (checks.length < 1) return null;
    const changes = {
      slowedChecks: Number(opts.changes.slowedChecks) || 0,
      pausedChecks: Number(opts.changes.pausedChecks) || 0,
      domainIntelOff: Number(opts.changes.domainIntelOff) || 0,
      regionsReset: Number(opts.changes.regionsReset) || 0,
    };
    return buildPostTrialFollowUp({
      firstName,
      enabledCheckCount: live.length,
      hostnames: hostsOf(live),
      changes,
      recommended: recommendPlan({
        checkCount: checks.length,
        domainIntelOff: changes.domainIntelOff,
        regionsReset: changes.regionsReset,
        indieMaxChecks: plan.indieMaxChecks,
      }),
      plan,
    });
  }

  // day30
  if (live.length < 1) return null;
  const latest = [...checks].sort((a, b) => b.lastDowntime - a.lastDowntime)[0];
  const uptime = await loadUptime(uid, now - DAY30_AFTER_MS - DAY_MS, now);
  return buildDay30Summary({
    firstName,
    enabledCheckCount: live.length,
    hostnames: hostsOf(live),
    incidents: checks.reduce((n, c) => n + c.downtimeCount, 0),
    lastIncidentHost: latest && latest.lastDowntime > 0 ? latest.host : null,
    uptimePercent: uptime ? formatUptime(uptime.online, uptime.total) : null,
    plan,
  });
}
