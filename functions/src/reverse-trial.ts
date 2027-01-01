/**
 * Reverse trial, the Firestore side: start it on signup, end it after 7 days.
 * The rules live in reverse-trial-policy.ts; tier resolution (init.ts) lays the
 * trial over Clerk's answer, so while it runs every tier check sees Nano.
 *
 * Expiry runs hourly from the VPS cron host (vps/src/cron.ts). It drops a
 * trial account to Free through the same enforcement a lapsed subscription
 * takes (handlePlanDowngrade: clamp intervals, prune to the Free caps, never
 * delete), then sends one short email through the transactional seam. The day-5 reminder is sent by the
 * nightly lifecycle sweep (lifecycle.ts).
 */
import * as logger from "firebase-functions/logger";
import { firestore, normalizeTier, PLAN_RULES } from "./init";
import { applyTierChange, backfillCheckUserTier, ceilingTightens, handlePlanDowngrade } from "./plan-enforcement";
import { requireStoredTier, runGuarded } from "./plan-batches";
import { fetchEntitlement } from "./clerk-entitlement";
import { CONFIRM_DELAY_MS } from "./subscription-sync";
import { isConfirmed, type KnownEntitlement } from "./subscription-tier-policy";
import { storeTierIfUnchanged, tierVersion } from "./tier-store";
import { TIER_LIMITS } from "./config";
import {
  decideReverseTrialExpiry,
  decideReverseTrialStart,
  readReverseTrial,
  shouldSendEndedEmail,
  REVERSE_TRIAL_EXPIRY_LOOKBACK_MS,
  type ReverseTrialStartDecision,
} from "./reverse-trial-policy";
import { buildReverseTrialEnded, type DowngradeChanges, type TrialUsage } from "./reverse-trial-email";
import { hostnameOf, TRIAL_INVITE_FROM, TRIAL_INVITE_REPLY_TO } from "./trial-invite-email";
import { sendTransactionalEmail, isTransactionalEmailConfigured } from "./email-send";
import { getClerkSecretKey, getDay3ApiKey } from "./env";
import { getDay3Contact } from "./day3-sync";
import { fetchClerkUserFacts, isEligibleForCardTrial } from "./clerk-users";
import { getActiveSuppressions } from "./email-suppression";
import { listCheckFieldsForAccount } from "./checks-repo";
import { getUserById, listUsersWithTrialEndingBetween, updateUserFields, userRef } from "./users-repo";

// ----------------------------------------------------------------------------
// Start
// ----------------------------------------------------------------------------

/**
 * Start the trial for a new account. Idempotent: a webhook retry finds the
 * stamp and does nothing. Throws on a Firestore failure so the webhook can
 * answer 500 and let Clerk retry.
 */
export async function startReverseTrial(opts: {
  uid: string;
  createdAt: number | null;
  agentUnclaimed: boolean;
}): Promise<ReverseTrialStartDecision> {
  const ref = userRef(opts.uid);
  const decision = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = decideReverseTrialStart({
      createdAt: opts.createdAt,
      now: Date.now(),
      existing: readReverseTrial(snap.exists ? snap.data() : null),
      agentUnclaimed: opts.agentUnclaimed,
    });
    if ("start" in d) {
      tx.set(ref, {
        reverseTrialStartedAt: d.start.startedAt,
        reverseTrialEndsAt: d.start.endsAt,
        // Any tier cached before this write said Free; make the next lookup
        // resolve again so it picks the trial up and syncs it onto the checks.
        tierUpdatedAt: 0,
      }, { merge: true });
    }
    return d;
  });
  if ("start" in decision) {
    logger.info("[reverse-trial] started", { uid: opts.uid, endsAt: decision.start.endsAt });
  } else {
    logger.info("[reverse-trial] not started", { uid: opts.uid, reason: decision.skip });
  }
  return decision;
}

// ----------------------------------------------------------------------------
// What the account used
// ----------------------------------------------------------------------------

export interface TrialCheck {
  host: string | null;
  frequencyMinutes: number;
  domainIntel: boolean;
  pinnedRegion: boolean;
  disabled: boolean;
}

export async function loadTrialChecks(uid: string): Promise<TrialCheck[]> {
  const rows = await listCheckFieldsForAccount(
    uid,
    ["url", "name", "checkFrequency", "domainExpiry", "checkRegionOverride", "disabled"],
    { limit: 500 },
  );
  return rows.map((row) => {
    const d = row.data;
    const name = ((d.name as string | undefined) ?? "").trim();
    const freq = Number(d.checkFrequency);
    return {
      host: hostnameOf(d.url as string | undefined) ?? (name || null),
      frequencyMinutes: Number.isFinite(freq) && freq > 0 ? freq : TIER_LIMITS.free.minCheckIntervalMinutes,
      domainIntel: (d.domainExpiry as { enabled?: unknown } | undefined)?.enabled === true,
      pinnedRegion: typeof d.checkRegionOverride === "string" && Boolean(d.checkRegionOverride),
      disabled: d.disabled === true,
    };
  });
}

export function summarizeUsage(checks: TrialCheck[]): TrialUsage {
  const live = checks.filter((c) => !c.disabled);
  const freeFloor = TIER_LIMITS.free.minCheckIntervalMinutes;
  return {
    checkCount: checks.length,
    hostnames: live.map((c) => c.host).filter((h): h is string => Boolean(h)),
    fastChecks: live.filter((c) => c.frequencyMinutes < freeFloor).length,
    domainIntel: live.filter((c) => c.domainIntel).length,
    pinnedRegions: live.filter((c) => c.pinnedRegion).length,
  };
}

// ----------------------------------------------------------------------------
// Expiry
// ----------------------------------------------------------------------------

export interface ReverseTrialExpiryResult {
  examined: number;
  downgraded: number;
  keptPaid: number;
  retried: number;
  failed: number;
  endedEmails: number;
  endedEmailsFailed: number;
}

/**
 * Did this person ask for no sales mail? A "stop" is stored as unsubscribed on
 * the Day3 contact. No clear answer counts as yes: they then miss an offer, not
 * the notice. One Day3 request per trial that ends, about 1.5 a day.
 */
async function hasOptedOut(email: string): Promise<boolean> {
  const day3Key = getDay3ApiKey();
  if (!day3Key) return false;
  const { ok, contact, error } = await getDay3Contact(day3Key, email);
  if (ok) return contact?.status === "unsubscribed";
  const code = String(error ?? "").toLowerCase();
  return !code.includes("not_found") && code !== "http_404";
}

async function sendEndedEmail(uid: string, changes: DowngradeChanges): Promise<"sent" | "skipped" | "failed"> {
  const secretKey = getClerkSecretKey();
  if (!secretKey || !isTransactionalEmailConfigured()) {
    logger.warn("[reverse-trial] ended email not sent: Clerk key or email provider missing", { uid });
    return "failed";
  }
  const facts = (await fetchClerkUserFacts([uid], secretKey, "reverse-trial")).get(uid);
  if (!facts) return "failed";
  if (!facts.email) return "skipped";
  // A hard-bounced or complained address gets nothing. This is an account
  // notice (the plan changed), so a marketing opt-out does not stop it. It only
  // takes the offer out.
  const suppressed = await getActiveSuppressions([facts.email]);
  if (suppressed.length > 0) return "skipped";

  const cardTrial = await isEligibleForCardTrial(uid, secretKey, "reverse-trial");
  const body = buildReverseTrialEnded({ firstName: facts.firstName, changes, cardTrial, optedOut: await hasOptedOut(facts.email) });
  // Through the seam, so the provider flag decides (Day3 normally, Resend as
  // the fallback). Only a successful return counts as sent.
  try {
    await sendTransactionalEmail({
      from: TRIAL_INVITE_FROM,
      to: facts.email,
      subject: body.subject,
      text: body.text,
      replyTo: TRIAL_INVITE_REPLY_TO,
      idempotencyKey: `reverse-trial-ended:${uid}`,
      category: "account",
      meta: { kind: "reverse_trial_ended", userId: uid },
    });
  } catch (e) {
    logger.warn("[reverse-trial] ended email failed", { uid, error: (e as Error)?.message ?? String(e) });
    return "failed";
  }
  return "sent";
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the account pays for, as sure as we can be. A paid plan counts at once.
 * Free only counts when a second look says the same and no charge is settling:
 * somebody may be paying right now. Throws on any doubt.
 */
async function lookUpPaidPlan(uid: string): Promise<KnownEntitlement> {
  const look = () => fetchEntitlement(uid, PLAN_RULES, Date.now());
  const first = await look();
  if (!first) throw new Error("Clerk does not know this user");
  if (first.kind !== "known") throw new Error(`no tier for running Clerk plan ${first.slugs.join(", ")}`);
  if (first.tier !== "free") return first;
  await wait(CONFIRM_DELAY_MS);
  if (!isConfirmed(first, await look())) throw new Error("a second Clerk lookup did not confirm Free");
  return first;
}

/**
 * Close out every trial whose week is over. For each:
 *   - a STRICT Clerk lookup, twice when it says Free (any doubt is retried next hour, never read as Free)
 *   - paid: the trial is marked converted and the account stays on its plan
 *   - free: the same enforcement a lapsed subscription gets, then the email
 * The tier is only stored when nobody stored another one since we read the
 * account, and the enforcement stops when the customer buys meanwhile. Both
 * leave the trial open, so the next run sees the new plan.
 */
export async function runReverseTrialExpiry(): Promise<ReverseTrialExpiryResult> {
  const now = Date.now();
  const result: ReverseTrialExpiryResult = {
    examined: 0, downgraded: 0, keptPaid: 0, retried: 0, failed: 0, endedEmails: 0, endedEmailsFailed: 0,
  };

  // Single-field range, so no composite index. The lookback bounds the scan to
  // recent trials; the email window inside it is shorter still.
  const users = await listUsersWithTrialEndingBetween(now - REVERSE_TRIAL_EXPIRY_LOOKBACK_MS, now);

  for (const user of users) {
    const uid = user.id;
    let data = user.data || {};
    let s = readReverseTrial(data);
    result.examined++;

    if (s.expiredAt === 0) {
      let paid: KnownEntitlement | null = null;
      if (s.convertedAt === 0) {
        try {
          // The query may be minutes old by now, and the version below must be current.
          const current = await getUserById(uid);
          if (!current) continue; // deleted meanwhile
          data = current;
          s = readReverseTrial(data);
          paid = await lookUpPaidPlan(uid);
        } catch (e) {
          logger.warn("[reverse-trial] no sure answer from Clerk; will retry", { uid, error: (e as Error)?.message ?? String(e) });
        }
      }
      const decision = decideReverseTrialExpiry({ s, now, paid });

      if (decision.action === "retry") {
        result.retried++;
        logger.warn("[reverse-trial] expiry deferred", { uid, reason: decision.reason, planKey: paid?.planKey ?? null });
        continue;
      }
      if (decision.action === "not_due") continue;

      const previousTier = normalizeTier(data.tier) ?? "nano";
      try {
        if (decision.action === "close_converted") {
          await updateUserFields(uid, { reverseTrialExpiredAt: Date.now(), reverseTrialOutcome: "paid" });
          result.keptPaid++;
          continue;
        }
        if (decision.action === "keep_paid") {
          // Paying: never downgraded by this code. Only the ceiling for the plan
          // they actually bought applies (Nano trial, then Indie bought: Indie),
          // and only when the cached tier still came from the trial, i.e. the
          // subscription webhook that normally does this never landed.
          const overLimits = s.tierSource === "reverse_trial"
            && previousTier !== decision.tier
            && ceilingTightens(previousTier, decision.tier);
          await storeTierIfUnchanged(firestore, uid, {
            tier: decision.tier,
            subscribedPlanKey: paid?.planKey ?? null,
            tierSource: "clerk",
            ...(s.convertedAt === 0 ? { reverseTrialConvertedAt: Date.now() } : {}),
            // Finished by the next subscription event if we fail below.
            ...(overLimits ? { planEnforcementFrom: previousTier } : {}),
          }, { version: tierVersion(data), createDoc: false });
          if (overLimits) await applyTierChange(uid, decision.tier);
          else await backfillCheckUserTier(uid, decision.tier);
          await updateUserFields(uid, {
            reverseTrialExpiredAt: Date.now(),
            reverseTrialOutcome: "paid",
            ...(overLimits ? { planEnforcementFrom: null } : {}),
          });
          result.keptPaid++;
          logger.info("[reverse-trial] ended on a paid plan", { uid, tier: decision.tier });
          continue;
        }

        // Free. Record what the account had before enforcement changes it, so
        // the email can say what moved.
        const before = await loadTrialChecks(uid);
        await storeTierIfUnchanged(firestore, uid, {
          tier: "free",
          subscribedPlanKey: paid?.planKey ?? null,
          tierSource: "clerk",
        }, { version: tierVersion(data), createDoc: false });
        // The lapsed-subscription path: clamp to the Free floor, prune to the
        // Free caps oldest-first, reset pinned regions. Disables, never deletes.
        const enforced = await handlePlanDowngrade(uid);
        const usage = summarizeUsage(before);
        const changes: DowngradeChanges = {
          slowedChecks: usage.fastChecks,
          pausedChecks: enforced.checksDisabled,
          domainIntelOff: usage.domainIntel,
          regionsReset: usage.pinnedRegions,
          freeMaxChecks: TIER_LIMITS.free.maxChecks,
        };
        const expiredAt = Date.now();
        // Not when they bought a plan while we were busy: no "trial ended" mail then.
        await runGuarded(uid, requireStoredTier((stored) => stored === "free"), (tx) => {
          tx.update(userRef(uid), {
            reverseTrialExpiredAt: expiredAt,
            reverseTrialOutcome: "free",
            reverseTrialChanges: changes,
          });
        });
        s = { ...s, expiredAt, outcome: "free" };
        result.downgraded++;
        logger.info("[reverse-trial] dropped to free", { uid, previousTier, ...changes });
      } catch (e) {
        result.failed++;
        logger.error("[reverse-trial] expiry failed; will retry", { uid, error: (e as Error)?.message ?? String(e) });
        continue;
      }
    }

    const lc = (data.lifecycle as Record<string, unknown> | undefined) ?? {};
    const endedEmailAt = Number(lc.reverseTrialEndedEmailAt) || 0;
    if (!shouldSendEndedEmail({ s, now: Date.now(), endedEmailAt })) continue;

    // Re-read: when the downgrade ran in this same pass, `data` predates it.
    const stored = (await getUserById(uid))?.reverseTrialChanges as Partial<DowngradeChanges> | undefined;
    const changes: DowngradeChanges = {
      slowedChecks: Number(stored?.slowedChecks) || 0,
      pausedChecks: Number(stored?.pausedChecks) || 0,
      domainIntelOff: Number(stored?.domainIntelOff) || 0,
      regionsReset: Number(stored?.regionsReset) || 0,
      freeMaxChecks: TIER_LIMITS.free.maxChecks,
    };

    try {
      const outcome = await sendEndedEmail(uid, changes);
      if (outcome === "failed") {
        result.endedEmailsFailed++;
        continue;
      }
      // Stamp skipped sends too, so a missing address is not retried hourly.
      // update(), where the dotted key is a path. Never a merge: that would store a field with a dot in its name.
      await updateUserFields(uid, { "lifecycle.reverseTrialEndedEmailAt": Date.now() });
      if (outcome === "sent") result.endedEmails++;
    } catch (e) {
      result.endedEmailsFailed++;
      logger.warn("[reverse-trial] ended email error", { uid, error: (e as Error)?.message ?? String(e) });
    }
  }

  logger.info("[reverse-trial] expiry run complete", result as unknown as Record<string, unknown>);
  return result;
}
