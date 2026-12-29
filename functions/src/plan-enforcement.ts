import * as logger from "firebase-functions/logger";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { firestore, normalizeTier } from "./init";
import type { UserTier } from "./init";
import { CONFIG } from "./config";
import { FieldValue } from "firebase-admin/firestore";
import { notifySettingsEdit } from "./check-helpers";
import { assertNotOnHold, PlanHoldError } from "./plan-hold-policy";
import { createGuardedBatcher, PlanChangedError, requireStoredTier, runGuarded, type AccountGuard } from "./plan-batches";
import { PLAN_CUT_TIER_FIELD, recordCut, stripPage, switchedOffByCut, type CutChange } from "./plan-cut-policy";
import { restorePlanCut } from "./plan-restore";

/**
 * Shard a check falls back to when its tier does not include region pinning.
 * Mirrors the `?? "vps-eu-1"` default used across checks.ts / public-api.ts.
 */
const DEFAULT_CHECK_REGION = "vps-eu-1";

/**
 * Read again before every batch of a cut-back to `target`. Stops it with
 * PlanHoldError while the account is on hold, and with PlanChangedError as soon
 * as the stored plan allows more than `target`: the customer bought meanwhile.
 */
const cutBackGuard = (target: UserTier): AccountGuard => {
  const tierAllows = requireStoredTier((stored) => !ceilingTightens(stored, target));
  return (userDoc) => {
    assertNotOnHold(userDoc, Date.now());
    tierAllows(userDoc);
  };
};

/**
 * Every cut-back starts here. Writes down which tier the account is cut to, so
 * a better plan later knows there is something to put back. A lower tier that
 * is already there stays: what it cut is still to be put back.
 */
async function beginCutBack(userId: string, target: UserTier): Promise<AccountGuard> {
  const guard = cutBackGuard(target);
  await runGuarded(userId, guard, (tx, userDoc) => {
    const cutTo = normalizeTier(userDoc?.[PLAN_CUT_TIER_FIELD]);
    if (cutTo && !ceilingTightens(cutTo, target)) return;
    tx.update(firestore.collection('users').doc(userId), { [PLAN_CUT_TIER_FIELD]: target });
  });
  return guard;
}

/** Put back what an earlier cut-back to a lower tier changed, as far as `tier` allows. */
async function restoreIfCutLower(userId: string, tier: UserTier): Promise<void> {
  const snap = await firestore.collection('users').doc(userId).get();
  const cutTo = normalizeTier(snap.data()?.[PLAN_CUT_TIER_FIELD]);
  if (cutTo && ceilingTightens(tier, cutTo)) await restorePlanCut(userId, tier);
}

/**
 * What the plan takes from one check: speed, region, domain monitoring and,
 * when asked, the check itself (`pause`) and its recurring maintenance
 * schedule (`schedule`). `planCut` records the old values for a restore.
 */
function cutCheck(
  data: FirebaseFirestore.DocumentData,
  limits: TierLimits,
  { pause, schedule = false }: { pause: boolean; schedule?: boolean },
): Record<string, unknown> {
  const change: CutChange = {};
  const frequency = Number(data.checkFrequency) || CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
  if (frequency < limits.minCheckIntervalMinutes) {
    change.speed = { from: frequency, to: limits.minCheckIntervalMinutes };
  }
  // Region pinning: reset the EFFECTIVE shard only. `checkRegionOverride`, the
  // user's stored preference, is deliberately left alone.
  if (!limits.regionChoice && data.checkRegion && data.checkRegion !== DEFAULT_CHECK_REGION) {
    change.region = { from: data.checkRegion, to: DEFAULT_CHECK_REGION };
  }
  if (pause) change.pausedAt = Date.now();
  if (schedule && !limits.maintenanceMode && data.maintenanceRecurring) change.recurring = data.maintenanceRecurring;
  if (!limits.domainIntel && data.domainExpiry?.enabled) change.domainIntel = true;
  if (Object.keys(change).length === 0) return {};
  return {
    ...(change.speed ? { checkFrequency: change.speed.to } : {}),
    ...(change.region ? { checkRegion: change.region.to } : {}),
    ...(change.recurring ? { maintenanceRecurring: null, maintenanceRecurringActiveUntil: null } : {}),
    ...(change.domainIntel ? { 'domainExpiry.enabled': false } : {}),
    ...(change.pausedAt ? { disabled: true, disabledAt: change.pausedAt, disabledReason: 'plan_downgrade' } : {}),
    planCut: recordCut(data, change),
  };
}

type TierLimits = ReturnType<typeof CONFIG.getTierLimits>;

type EnforcementResult = {
  elapsed: number;
  checksDisabled: number;
  checksClamped: number;
  apiKeysDisabled: number;
  webhooksDisabled: number;
  statusPagesDisabled: number;
  smsDisabled: boolean;
  totalBatches: number;
};

/**
 * Write `userTier: newTier` onto every check owned by a user. Used after any
 * subscription change so the denormalised cache stays in sync. Skips docs that
 * already hold the right value, and stops when another tier is stored meanwhile.
 *
 * Every upgrade comes through here, so this is also where a cut-back is undone.
 */
export async function backfillCheckUserTier(userId: string, newTier: UserTier): Promise<number> {
  const checksSnap = await firestore.collection('checks').where('userId', '==', userId).get();
  const batcher = createGuardedBatcher(requireStoredTier((stored) => stored === newTier));
  let updated = 0;

  for (const doc of checksSnap.docs) {
    if (doc.data().userTier === newTier) continue;
    batcher.add(doc.ref, { userTier: newTier });
    updated++;
  }

  await batcher.commit('backfillCheckUserTier', userId);
  await restoreIfCutLower(userId, newTier);
  return updated;
}

/**
 * Disable custom status domains (Pro-only). Called when a user lands on a tier
 * whose TIER_LIMITS lack the flag. No-ops for users that don't have one, so it
 * is idempotent.
 *
 * SLA reporting has nothing to strip: it is gated at runtime on the owner's
 * tier (callables, rollup, email job, public API), and its reports stay
 * readable so a re-upgrade picks up where it left off.
 *
 * Custom domains: both the custom_domains/{host} reservation and the page
 * mirror go to `disabled` / `plan_downgrade`. No Cloudflare call here (keeps
 * enforcement fast and retry-safe): the hostname stays registered for the
 * 14-day grace period so Reconnect after a re-upgrade is instant, then the
 * hourly reconciler (runCustomDomainReconcile) deletes it.
 */
async function disableCustomStatusDomain(userId: string, guard: AccountGuard): Promise<{ statusPagesUpdated: number; domainsDisabled: number }> {
  const [statusSnap, domainSnap] = await Promise.all([
    firestore.collection('status_pages').where('userId', '==', userId).get(),
    firestore.collection('custom_domains').where('userId', '==', userId).get(),
  ]);
  const batcher = createGuardedBatcher(guard);
  const now = Date.now();
  let statusPagesUpdated = 0;
  let domainsDisabled = 0;

  for (const doc of domainSnap.docs) {
    if (doc.data().status === 'disabled') continue;
    batcher.add(doc.ref, {
      status: 'disabled',
      disabledReason: 'plan_downgrade',
      failedReason: null,
      movedSince: null,
      statusChangedAt: now,
      updatedAt: now,
    });
    domainsDisabled++;
  }

  for (const doc of statusSnap.docs) {
    const data = doc.data();
    const updates: Record<string, unknown> = {};
    const customDomain = data.customDomain as { status?: unknown } | undefined;
    if (customDomain && customDomain.status && customDomain.status !== 'disabled') {
      updates['customDomain.status'] = 'disabled';
      updates['customDomain.disabledReason'] = 'plan_downgrade';
      updates['customDomain.failedReason'] = null;
      updates['customDomain.statusChangedAt'] = now;
    }
    if (Object.keys(updates).length > 0) {
      batcher.add(doc.ref, updates);
      statusPagesUpdated++;
    }
  }

  await batcher.commit('disableCustomStatusDomain', userId);
  if (domainsDisabled > 0) {
    logger.info(`[plan-enforcement] Disabled ${domainsDisabled} custom domain(s) for ${userId}`);
  }
  return { statusPagesUpdated, domainsDisabled };
}

/**
 * Strip branding and custom layouts from a user's status pages when they land
 * on a tier without `statusPageBuilder`. Each page keeps them for a restore.
 *
 * The builder is gated in the UI at save time, but the saved document outlives
 * the subscription: without this, a downgraded page keeps rendering its custom
 * logo and colours forever. Idempotent: pages with nothing to strip are skipped.
 */
async function stripStatusPageBranding(userId: string, guard: AccountGuard): Promise<number> {
  const snap = await firestore.collection('status_pages').where('userId', '==', userId).get();
  const batcher = createGuardedBatcher(guard);
  let stripped = 0;

  for (const doc of snap.docs) {
    const updates = stripPage(doc.data());
    if (!updates) continue;
    batcher.add(doc.ref, updates);
    stripped++;
  }

  await batcher.commit('stripStatusPageBranding', userId);
  return stripped;
}

/**
 * Prune the oldest checks when a user's cap shrinks. Oldest-first (by
 * createdAt). Disables — does not delete — so history and BigQuery retention
 * behave normally.
 */
async function pruneChecksToLimit(userId: string, newTier: UserTier, guard: AccountGuard): Promise<number> {
  const limits = CONFIG.getTierLimits(newTier);
  const maxAllowed = limits.maxChecks;
  const enabledSnap = await firestore.collection('checks')
    .where('userId', '==', userId)
    .where('disabled', '==', false)
    .get();
  if (enabledSnap.size <= maxAllowed) return 0;

  const sorted = enabledSnap.docs
    .map((d) => ({ ref: d.ref, data: d.data(), createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt); // oldest first

  const excess = sorted.slice(0, sorted.length - maxAllowed);
  const batcher = createGuardedBatcher(guard);
  for (const { ref, data } of excess) {
    batcher.addCheck(ref, { ...cutCheck(data, limits, { pause: true }), userTier: newTier });
  }
  await batcher.commit(`pruneChecksToLimit(${maxAllowed})`, userId);
  return excess.length;
}

/**
 * Disable the oldest enabled webhooks beyond `maxAllowed`. Oldest-first by
 * createdAt.
 */
async function pruneWebhooksToLimit(userId: string, maxAllowed: number, guard: AccountGuard): Promise<number> {
  const snap = await firestore.collection('webhooks')
    .where('userId', '==', userId)
    .where('enabled', '==', true)
    .get();
  if (snap.size <= maxAllowed) return 0;

  const sorted = snap.docs
    .map((d) => ({ ref: d.ref, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);

  const excess = sorted.slice(0, sorted.length - maxAllowed);
  const batcher = createGuardedBatcher(guard);
  for (const { ref } of excess) {
    batcher.add(ref, switchedOffByCut(Date.now()));
  }
  await batcher.commit(`pruneWebhooksToLimit(${maxAllowed})`, userId);
  return excess.length;
}

/**
 * Disable status pages beyond `maxAllowed`. Oldest-first by createdAt.
 */
async function pruneStatusPagesToLimit(userId: string, maxAllowed: number, guard: AccountGuard): Promise<number> {
  const snap = await firestore.collection('status_pages').where('userId', '==', userId).get();
  // Prune oldest enabled pages first.
  const enabled = snap.docs.filter((d) => d.data().enabled !== false);
  if (enabled.length <= maxAllowed) return 0;
  const sorted = enabled
    .map((d) => ({ ref: d.ref, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  const excess = sorted.slice(0, sorted.length - maxAllowed);
  const batcher = createGuardedBatcher(guard);
  for (const { ref } of excess) {
    batcher.add(ref, switchedOffByCut(Date.now()));
  }
  await batcher.commit(`pruneStatusPagesToLimit(${maxAllowed})`, userId);
  return excess.length;
}

async function disableAllApiKeys(userId: string, guard: AccountGuard): Promise<number> {
  const snap = await firestore.collection('apiKeys').where('userId', '==', userId).get();
  const batcher = createGuardedBatcher(guard);
  let n = 0;
  for (const doc of snap.docs) {
    if (doc.data().enabled !== false) {
      batcher.add(doc.ref, switchedOffByCut(Date.now()));
      n++;
    }
  }
  await batcher.commit('disableAllApiKeys', userId);
  return n;
}

async function disableSmsSettings(userId: string, guard: AccountGuard): Promise<boolean> {
  const ref = firestore.collection('smsSettings').doc(userId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  if (snap.data()?.enabled === false) return false;
  await runGuarded(userId, guard, (tx) => { tx.update(ref, switchedOffByCut(Date.now()) as FirebaseFirestore.DocumentData); });
  return true;
}

/**
 * Handle plan downgrade from any paid tier → Free.
 *
 * Brings every resource under the Free ceiling and strips Free-ineligible
 * per-check state. Idempotent — safe to call multiple times (e.g. webhook retry).
 *
 * **Prunes, it does not blank.** This used to disable every check the user
 * owned, which was defensible when Free allowed 5 monitors but is not now that
 * it allows 50: a lapsed card would take a user's entire monitoring offline
 * even though the Free plan covers most of it. Checks, webhooks, API keys and
 * status pages are each pruned oldest-first to the Free cap, matching what
 * `enforceTierCeiling` does for every other tier.
 */
export async function handlePlanDowngrade(userId: string): Promise<EnforcementResult> {
  const guard = await beginCutBack(userId, 'free');
  const startMs = Date.now();
  logger.info(`[plan-enforcement] Starting downgrade enforcement (→ free) for ${userId}`);

  const freeLimits = CONFIG.getTierLimits('free');

  // Collect all queries in parallel
  const [checksSnap, apiKeysSnap, webhooksSnap, statusPagesSnap, smsSettingsSnap] = await Promise.all([
    firestore.collection("checks").where("userId", "==", userId).get(),
    firestore.collection("apiKeys").where("userId", "==", userId).get(),
    firestore.collection("webhooks").where("userId", "==", userId).get(),
    firestore.collection("status_pages").where("userId", "==", userId).get(),
    firestore.collection("smsSettings").doc(userId).get(),
  ]);

  const batcher = createGuardedBatcher(guard);

  // Step 1: Clamp every check to the Free interval floor, strip Free-ineligible
  // state, and disable only the overflow beyond the Free check cap.
  //
  // Overflow is chosen oldest-first among checks that are *currently enabled*,
  // so re-running this after a partial failure can never cascade into disabling
  // more than the cap requires.
  const enabledChecks = checksSnap.docs
    .filter((d) => d.data().disabled !== true)
    .map((d) => ({ doc: d, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt); // oldest first
  const overflowIds = new Set(
    enabledChecks
      .slice(0, Math.max(0, enabledChecks.length - freeLimits.maxChecks))
      .map(({ doc }) => doc.id),
  );

  let checksDisabled = 0;
  let checksClamped = 0;
  for (const doc of checksSnap.docs) {
    const data = doc.data();
    const updates = cutCheck(data, freeLimits, { pause: overflowIds.has(doc.id), schedule: true });

    if (data.userTier !== "free") updates.userTier = "free";
    if (overflowIds.has(doc.id)) checksDisabled++;

    // Clear maintenance mode (Free doesn't allow it)
    if (data.maintenanceMode) {
      updates.maintenanceMode = false;
      updates.maintenanceStartedAt = null;
      updates.maintenanceExpiresAt = null;
      updates.maintenanceDuration = null;
      updates.maintenanceReason = null;
    }
    if (data.maintenanceScheduledStart) {
      updates.maintenanceScheduledStart = null;
      updates.maintenanceScheduledDuration = null;
      updates.maintenanceScheduledReason = null;
    }
    // The recurring schedule and domain monitoring went in cutCheck, with a record.

    if (Object.keys(updates).length > 0) {
      batcher.addCheck(doc.ref, updates);
      if (!overflowIds.has(doc.id)) checksClamped++;
    }
  }

  // Step 2: Prune API keys to the Free cap (Free mints 1), oldest-first.
  let apiKeysDisabled = 0;
  const enabledKeys = apiKeysSnap.docs
    .filter((d) => d.data().enabled !== false)
    .map((d) => ({ doc: d, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const { doc } of enabledKeys.slice(0, Math.max(0, enabledKeys.length - freeLimits.maxApiKeys))) {
    batcher.add(doc.ref, switchedOffByCut(Date.now()));
    apiKeysDisabled++;
  }

  // Step 3: Prune webhooks to the Free cap, oldest-first.
  let webhooksDisabled = 0;
  const enabledWebhooks = webhooksSnap.docs
    .filter((d) => d.data().enabled !== false)
    .map((d) => ({ doc: d, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const { doc } of enabledWebhooks.slice(0, Math.max(0, enabledWebhooks.length - freeLimits.maxWebhooks))) {
    batcher.add(doc.ref, switchedOffByCut(Date.now()));
    webhooksDisabled++;
  }

  // Step 4: Disable all status pages beyond the Free cap.
  // Keep the newest N enabled (by createdAt desc), disable the rest.
  let statusPagesDisabled = 0;
  const freeStatusCap = freeLimits.maxStatusPages;
  const enabledStatus = statusPagesSnap.docs.filter((d) => d.data().enabled !== false);
  const sortedEnabled = enabledStatus
    .map((d) => ({ doc: d, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => b.createdAt - a.createdAt); // newest first
  const toDisable = sortedEnabled.slice(freeStatusCap); // everything beyond the first N
  const alreadyDisabled = statusPagesSnap.docs.filter((d) => d.data().enabled === false);

  for (const { doc } of toDisable) {
    batcher.add(doc.ref, switchedOffByCut(Date.now()));
    statusPagesDisabled++;
  }
  // Also stamp disabledReason on ones that were already disabled without a reason — idempotent no-op otherwise.
  for (const doc of alreadyDisabled) {
    if (!doc.data().disabledReason) {
      batcher.add(doc.ref, { disabledReason: "plan_downgrade" });
    }
  }

  // Step 5: Disable SMS settings
  let smsDisabled = false;
  if (smsSettingsSnap.exists) {
    const smsData = smsSettingsSnap.data();
    if (smsData?.enabled !== false) {
      batcher.add(smsSettingsSnap.ref, switchedOffByCut(Date.now()));
      smsDisabled = true;
    }
  }

  // Write downgradedAt on user doc
  batcher.add(firestore.collection("users").doc(userId), {
    downgradedAt: FieldValue.serverTimestamp(),
  });

  const totalBatches = await batcher.commit('downgrade→free', userId);

  // Free has no custom status domains. Every path into Free comes through
  // here, so they are torn down here too. Own batcher, after the main commit,
  // like the branding strip below. (SLA reporting is runtime-gated.)
  if (!freeLimits.customStatusDomain) {
    await disableCustomStatusDomain(userId, guard);
  }

  // Free has no status page builder — clear persisted branding / custom layouts
  // so a downgraded page stops rendering entitlements the plan no longer covers.
  // Runs on its own batcher, after the main commit, so a failure here cannot
  // roll back the ceiling work above.
  if (!freeLimits.statusPageBuilder) {
    await stripStatusPageBranding(userId, guard);
  }

  const result: EnforcementResult = {
    elapsed: Date.now() - startMs,
    checksDisabled,
    checksClamped,
    apiKeysDisabled,
    webhooksDisabled,
    statusPagesDisabled,
    smsDisabled,
    totalBatches,
  };

  // Webhooks and SMS settings may have just been disabled; tell the VPS
  // runner to drop its cached alert settings for this user.
  if (webhooksDisabled > 0 || smsDisabled) await notifySettingsEdit(userId);

  logger.info(`[plan-enforcement] Downgrade enforcement complete for ${userId}`, result);
  return result;
}

/**
 * Prune enabled API keys down to `maxAllowed`, oldest-first. `maxAllowed === 0`
 * disables every key.
 */
async function pruneApiKeysToLimit(userId: string, maxAllowed: number, guard: AccountGuard): Promise<number> {
  if (maxAllowed <= 0) return disableAllApiKeys(userId, guard);

  const snap = await firestore.collection('apiKeys')
    .where('userId', '==', userId)
    .where('enabled', '==', true)
    .get();
  if (snap.size <= maxAllowed) return 0;

  const sorted = snap.docs
    .map((d) => ({ ref: d.ref, createdAt: Number(d.data().createdAt) || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  const excess = sorted.slice(0, sorted.length - maxAllowed);
  const batcher = createGuardedBatcher(guard);
  for (const { ref } of excess) {
    batcher.add(ref, switchedOffByCut(Date.now()));
  }
  await batcher.commit(`pruneApiKeysToLimit(${maxAllowed})`, userId);
  return excess.length;
}

/**
 * True when moving `from` → `to` tightens ANY limit, so enforcement must run.
 *
 * Comparing the TIER_LIMITS rows dimension-by-dimension rather than trusting
 * tier rank. The ladder is monotonic today, so rank *would* be sufficient — but
 * it was not before the 2026-08-12 restructure (Indie probed at 15s while the
 * more expensive Nano probed at 2min), and a dimension-wise comparison stays
 * correct through any future repricing without anyone having to remember this.
 * It also lets a genuine all-round upgrade skip the enforcement queries.
 */
export function ceilingTightens(from: UserTier, to: UserTier): boolean {
  const a = CONFIG.getTierLimits(from);
  const b = CONFIG.getTierLimits(to);

  // Numeric caps: a smaller allowance on the target tier tightens the ceiling.
  if (b.maxChecks < a.maxChecks) return true;
  if (b.maxWebhooks < a.maxWebhooks) return true;
  if (b.maxStatusPages < a.maxStatusPages) return true;
  if (b.maxApiKeys < a.maxApiKeys) return true;
  // Interval is a floor, so a LARGER minimum is the tighter one.
  if (b.minCheckIntervalMinutes > a.minCheckIntervalMinutes) return true;

  // Feature flags: losing a flag tightens. Every flag listed here must have a
  // corresponding strip/reset step in `enforceTierCeiling` — a flag that leaves
  // persisted state behind but isn't listed means the state survives the
  // downgrade silently.
  if (a.smsAlerts && !b.smsAlerts) return true;
  if (a.maintenanceMode && !b.maintenanceMode) return true;
  if (a.domainIntel && !b.domainIntel) return true;
  // SLA reporting leaves no state to strip (runtime-gated), but losing it is
  // still a tightening worth a pass.
  if (a.slaReporting && !b.slaReporting) return true;
  if (a.customStatusDomain && !b.customStatusDomain) return true;
  if (a.statusPageBuilder && !b.statusPageBuilder) return true;
  if (a.regionChoice && !b.regionChoice) return true;

  return false;
}

export type CeilingResult = {
  checksClamped: number;
  checksPruned: number;
  webhooksPruned: number;
  statusPagesPruned: number;
  apiKeysDisabled: number;
  smsDisabled: boolean;
  brandingStripped: number;
  regionsReset: number;
};

/**
 * Bring every resource a user owns under the ceiling of `newTier`, reading the
 * limits straight from TIER_LIMITS. Idempotent — safe to re-run on webhook retry.
 *
 * Call this on ANY tier change, not just rank downgrades. Driving everything off
 * TIER_LIMITS rather than per-transition handlers is what keeps it correct when
 * the plan lineup is repriced.
 *
 * `newTier === 'free'` is special-cased by the caller — see handlePlanDowngrade,
 * which does the same work plus the Free-only bookkeeping (`downgradedAt`).
 */
export async function enforceTierCeiling(userId: string, newTier: UserTier): Promise<CeilingResult> {
  const guard = await beginCutBack(userId, newTier);
  logger.info(`[plan-enforcement] Enforcing ${newTier} ceiling for ${userId}`);

  const limits = CONFIG.getTierLimits(newTier);

  // 1. Clamp interval + denormalise tier + strip flag-gated per-check state.
  const checksSnap = await firestore.collection('checks').where('userId', '==', userId).get();
  const clampBatcher = createGuardedBatcher(guard);
  let checksClamped = 0;
  let regionsReset = 0;
  for (const doc of checksSnap.docs) {
    const data = doc.data();
    const updates = cutCheck(data, limits, { pause: false });
    if (updates.checkRegion) regionsReset++;

    if (data.userTier !== newTier) updates.userTier = newTier;
    if (!limits.maintenanceMode && data.maintenanceMode) {
      updates.maintenanceMode = false;
      updates.maintenanceStartedAt = null;
      updates.maintenanceExpiresAt = null;
      updates.maintenanceDuration = null;
      updates.maintenanceReason = null;
    }
    if (Object.keys(updates).length > 0) {
      clampBatcher.addCheck(doc.ref, updates);
      checksClamped++;
    }
  }
  await clampBatcher.commit(`${newTier} ceiling clamp`, userId);

  // 2. Prune every countable resource to its cap.
  const checksPruned = await pruneChecksToLimit(userId, newTier, guard);
  const webhooksPruned = await pruneWebhooksToLimit(userId, limits.maxWebhooks, guard);
  const statusPagesPruned = await pruneStatusPagesToLimit(userId, limits.maxStatusPages, guard);
  const apiKeysDisabled = await pruneApiKeysToLimit(userId, limits.maxApiKeys, guard);

  // 3. Flag-gated features.
  const smsDisabled = limits.smsAlerts ? false : await disableSmsSettings(userId, guard);
  if (!limits.customStatusDomain) {
    await disableCustomStatusDomain(userId, guard);
  }
  const brandingStripped = limits.statusPageBuilder ? 0 : await stripStatusPageBranding(userId, guard);

  const result = {
    checksClamped, checksPruned, webhooksPruned, statusPagesPruned,
    apiKeysDisabled, smsDisabled, brandingStripped, regionsReset,
  };
  if (webhooksPruned > 0 || smsDisabled) await notifySettingsEdit(userId);
  logger.info(`[plan-enforcement] ${newTier} ceiling enforcement complete for ${userId}`, result);
  return result;
}

/**
 * Apply the ceiling for whatever tier the user just landed on. Free routes to
 * handlePlanDowngrade, which prunes to the Free caps and stamps `downgradedAt`.
 */
export async function applyTierChange(userId: string, newTier: UserTier): Promise<void> {
  if (newTier === 'free') {
    await handlePlanDowngrade(userId);
    return;
  }
  await enforceTierCeiling(userId, newTier);
  // From Pro, half cut to Free, and then Nano bought: Nano allows some of it again.
  await restoreIfCutLower(userId, newTier);
}

/**
 * @deprecated Use `enforceTierCeiling(userId, 'nano')`. Kept so any tooling
 * pinned to the old name keeps working.
 */
export async function handleProToNanoDowngrade(userId: string): Promise<CeilingResult> {
  return enforceTierCeiling(userId, 'nano');
}

/**
 * Pro → Free. Delegates to handlePlanDowngrade (which zeroes out everything for
 * Free), plus explicitly ensures Pro-only state is cleared.
 */
export async function handleProToFreeDowngrade(userId: string): Promise<EnforcementResult> {
  logger.info(`[plan-enforcement] Starting Pro→Free enforcement for ${userId}`);
  // handlePlanDowngrade already: disables SLA reporting and custom domains,
  // clamps every check to the Free interval floor and prunes checks / API keys / webhooks / status pages to the Free caps,
  // resets pinned regions, disables SMS, and strips status-page branding.
  // That covers Pro→Free.
  const result = await handlePlanDowngrade(userId);
  logger.info(`[plan-enforcement] Pro→Free enforcement complete for ${userId}`, result);
  return result;
}

/**
 * @deprecated Agency and Scale were retired; both plan keys now resolve to Pro.
 * Kept so tooling pinned to the old names keeps working.
 */
export async function handleScaleToNanoDowngrade(userId: string): Promise<{ checksUpdated: number }> {
  logger.info(`[plan-enforcement] Legacy handleScaleToNanoDowngrade for ${userId} — delegating to nano ceiling`);
  await enforceTierCeiling(userId, 'nano');
  // Legacy return shape — not reliable, kept only for API compat.
  return { checksUpdated: 0 };
}

/**
 * Admin-callable function to manually trigger downgrade enforcement for a user.
 * Useful for retroactive enforcement or debugging.
 */
export const enforcePlanDowngrade = onCall({
  cors: true,
  maxInstances: 5,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");

  // Verify caller is admin
  const callerSnap = await firestore.collection("users").doc(uid).get();
  if (!callerSnap.exists || callerSnap.data()?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin access required");
  }

  const { userId } = request.data || {};
  if (!userId || typeof userId !== "string") {
    throw new HttpsError("invalid-argument", "userId is required");
  }

  try {
    const result = await handlePlanDowngrade(userId);
    return { success: true, result };
  } catch (e) {
    if (e instanceof PlanHoldError || e instanceof PlanChangedError) throw new HttpsError("failed-precondition", e.message);
    throw e;
  }
});
