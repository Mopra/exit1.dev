/**
 * What a Clerk subscription event may do to an account.
 *
 * Pure and firestore-free so the rules are unit-tested
 * (__tests__/subscription-tier.test.ts). The safety rules:
 *   1. The event only says WHOSE plan to look at. What the plan is now comes
 *      from a strict Clerk lookup, never from the event.
 *   2. Any running paid item wins. A cancelled plan runs until its period ends.
 *   3. An account is only cut back on a clear answer. A failed lookup, a
 *      checkout still settling, a plan we do not know or a paid item in a
 *      status we do not know changes nothing.
 */
import {
  applyReverseTrial,
  REVERSE_TRIAL_EXPIRY_LOOKBACK_MS,
  type ReverseTrialState,
  type Tier,
} from "./reverse-trial-policy";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A checkout or renewal charge still settling. Older ones are abandoned checkouts. */
export const PENDING_CHECKOUT_MS = HOUR_MS;

/**
 * After a paid item ends, nobody is cut back for this long. When a card trial
 * converts, Clerk closes the trial item first and charges the card a moment
 * later, and for that moment the account looks like Free. Clerk delivers a
 * refused event again after 5 seconds, 5 minutes and 30 minutes, so the third
 * delivery is the first one that may cut. Bounded: the moment an item ended
 * does not move, so the wait always runs out.
 */
export const RECENT_END_MS = 15 * 60 * 1000;

/** A paid item in the event that stopped this recently still tells us which plan was lost. */
export const ENDED_ITEM_HINT_MS = 7 * DAY_MS;

export interface PlanRules {
  /** Clerk plan slug to tier. A slug that is missing here is an unknown plan. */
  planTiers: Record<string, Tier>;
  rank: Record<Tier, number>;
}

const strongest = (rules: PlanRules, ...tiers: Array<Tier | null>): Tier | null =>
  tiers.reduce<Tier | null>((best, t) => (t && (!best || rules.rank[t] > rules.rank[best]) ? t : best), null);

const mappedTier = (rules: PlanRules, slug: string): Tier | null =>
  Object.hasOwn(rules.planTiers, slug) ? rules.planTiers[slug] : null;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

// ----------------------------------------------------------------------------
// The event
// ----------------------------------------------------------------------------

export type EventPayer = { userId: string } | { organizationId: string } | null;

/**
 * Who a `subscription.*` event is about. The payer sits in `data.payer`;
 * `data.id` is the subscription's own id (csub_...), not a user.
 */
export function eventPayer(data: Record<string, unknown>): EventPayer {
  const payer = (data.payer ?? null) as { user_id?: unknown; organization_id?: unknown } | null;
  const userId = text(payer?.user_id);
  if (userId.startsWith("user_")) return { userId };
  const organizationId = text(payer?.organization_id);
  return organizationId ? { organizationId } : null;
}

/**
 * The latest moment an ended item can have stopped. An item that was ended
 * early keeps its old `period_end`, up to a year ahead, but its `updated_at` is
 * the moment it ended.
 */
function endedBy(item: Record<string, unknown>): number {
  const times = [item.period_end, item.updated_at].filter((t): t is number => typeof t === "number" && t > 0);
  return times.length > 0 ? Math.min(...times) : 0;
}

/**
 * The strongest paid plan the event itself lists as just ended. Only used to
 * notice a downgrade when the cached tier was refreshed before the event came.
 */
export function endedPlanHint(data: Record<string, unknown>, rules: PlanRules, now: number): Tier | null {
  return strongest(rules, ...endedPlans(data, rules, (at) => at > now - ENDED_ITEM_HINT_MS));
}

/** The plans of the items the event lists as ended at a moment `when` accepts. Null for a plan we have no tier for. */
function endedPlans(data: Record<string, unknown>, rules: PlanRules, when: (endedAt: number) => boolean): Array<Tier | null> {
  const items = Array.isArray(data.items) ? data.items as Array<Record<string, unknown> | null> : [];
  return items
    .filter((i) => i?.status === "ended" && when(endedBy(i)))
    .map((i) => mappedTier(rules, text((i?.plan as { slug?: unknown } | null | undefined)?.slug)))
    .filter((t) => t !== "free");
}

/**
 * The strongest paid plan the event lists as ended within RECENT_END_MS, null
 * when there is none. Nobody is cut back below it yet (see RECENT_END_MS). A
 * plan we have no tier for counts as the strongest: we cannot rule it out.
 */
export function justEndedPlan(data: Record<string, unknown>, rules: PlanRules, now: number): Tier | null {
  const top = (Object.keys(rules.rank) as Tier[]).reduce((a, b) => (rules.rank[b] > rules.rank[a] ? b : a));
  // A moment far ahead is no end we can count from, and would hold a cut-back off for good.
  const justNow = (at: number) => Math.abs(now - at) < RECENT_END_MS;
  return strongest(rules, ...endedPlans(data, rules, justNow).map((t) => t ?? top));
}

// ----------------------------------------------------------------------------
// The lookup
// ----------------------------------------------------------------------------

export interface KnownEntitlement {
  kind: "known";
  tier: Tier;
  planKey: string | null;
  /**
   * Clerk shows something running (the free plan counts), no charge is still
   * settling, no better plan ended within RECENT_END_MS, and no better plan
   * is in a status we do not know.
   */
  settled: boolean;
}

/**
 * An answer that is not settled never takes a better plan away, and is not
 * written over one either: the last known tier stands until Clerk is clear.
 */
export const losesPlanUnsettled = (
  answer: { tier: Tier; settled: boolean },
  lastKnown: Tier | null,
  rules: PlanRules,
): boolean => !answer.settled && lastKnown !== null && rules.rank[answer.tier] < rules.rank[lastKnown];

export type Entitlement = KnownEntitlement | { kind: "unknown_plan"; slugs: string[] };

/**
 * Nobody loses a plan on one answer. At the end of a trial Clerk closes one
 * item and opens the next, and a purchase can land at any moment, so two
 * lookups a few seconds apart must both be settled and agree.
 */
export const isConfirmed = (first: KnownEntitlement, second: Entitlement | null): boolean =>
  first.settled && second?.kind === "known" && second.settled && second.tier === first.tier;

/** Statuses of an item that ran and stopped. A checkout that was never paid is not one. */
const STOPPED = ["ended", "canceled", "expired"];

/** Statuses of an item that counts as running. A cancelled one runs until its period ends. */
const RUNNING = ["active", "upcoming", "past_due"];

/**
 * Every item status Clerk's SDK lists (BillingSubscriptionItemStatus). The
 * Billing API is experimental: a status that is not here may well mean the
 * plan runs, so on a better plan than the one that runs it is never read as
 * "not running": the answer is then not settled, and nobody is cut on it.
 */
const KNOWN_STATUSES = [...RUNNING, ...STOPPED, "incomplete", "abandoned"];

/**
 * When a stopped item stopped, 0 when Clerk does not say. Like endedBy() above,
 * for the SDK's field names: an item ended early keeps its old `periodEnd`.
 */
function stoppedAt(item: Record<string, unknown>): number {
  const at = (v: unknown): number => (typeof v === "number" && v > 0 ? v : 0);
  if (at(item.endedAt)) return at(item.endedAt);
  const times = [at(item.periodEnd), at(item.updatedAt)].filter((t) => t > 0);
  return times.length > 0 ? Math.min(...times) : 0;
}

/**
 * What Clerk says this user is entitled to now. Throws when the answer cannot
 * be read, so a changed response shape never passes for "no plan".
 */
export function readEntitlement(
  user: { publicMetadata?: Record<string, unknown> | null },
  subscription: unknown,
  rules: PlanRules,
  now: number,
): Entitlement {
  // Grants made in Clerk metadata hold whatever happens to a subscription.
  if (user.publicMetadata?.admin === true) return { kind: "known", tier: "pro", planKey: null, settled: true };
  if (user.publicMetadata?.lifetimeNano === true) return { kind: "known", tier: "pro", planKey: "nano", settled: true };

  const items = (subscription as { subscriptionItems?: unknown } | null | undefined)?.subscriptionItems;
  if (!Array.isArray(items)) throw new Error("Clerk subscription has no item list");

  const read = (items as Array<Record<string, unknown>>).map((item) => ({
    status: text(item.status).toLowerCase(),
    slug: text((item.plan as { slug?: unknown } | null | undefined)?.slug),
    periodEnd: Number(item.periodEnd) || 0,
    createdAt: Number(item.createdAt) || 0,
    stoppedAt: stoppedAt(item),
  }));
  const running = read.filter((i) =>
    RUNNING.includes(i.status) || (i.status === "canceled" && i.periodEnd > now));
  if (running.some((i) => !i.slug)) throw new Error("Running Clerk subscription item has no plan slug");

  const unknown = running.map((i) => i.slug).filter((slug) => mappedTier(rules, slug) === null);
  if (unknown.length > 0) return { kind: "unknown_plan", slugs: unknown };

  const tier = strongest(rules, ...running.map((i) => mappedTier(rules, i.slug))) ?? "free";
  const settling = read.some((i) =>
    i.status === "incomplete" && mappedTier(rules, i.slug) !== "free" && now - i.createdAt < PENDING_CHECKOUT_MS);
  // A plan we have no tier for counts as better: we cannot rule it out.
  const better = (slug: string): boolean => {
    const other = mappedTier(rules, slug);
    return other === null || rules.rank[other] > rules.rank[tier];
  };
  const betterJustEnded = read.some((i) =>
    !running.includes(i) && STOPPED.includes(i.status) && better(i.slug) && Math.abs(now - i.stoppedAt) < RECENT_END_MS);
  // "paused", "trialing" or whatever comes next: we cannot say it does not run.
  const betterUnreadable = read.some((i) => !KNOWN_STATUSES.includes(i.status) && better(i.slug));
  return {
    kind: "known",
    tier,
    planKey: running.find((i) => mappedTier(rules, i.slug) === tier)?.slug ?? null,
    settled: running.length > 0 && !settling && !betterJustEnded && !betterUnreadable,
  };
}

// ----------------------------------------------------------------------------
// The decision
// ----------------------------------------------------------------------------

export interface AccountState {
  /** False when there is no user doc (yet, or any more). */
  exists: boolean;
  /** Tier cached on the user doc, null when there is none. */
  cachedTier: Tier | null;
  cachedPlanKey: string | null;
  /** Tier an unfinished cut-back started from (see subscription-sync.ts). */
  enforceFrom: Tier | null;
  /** Tier the account's resources were last cut to, null when nothing is left to put back (plan-restore.ts). */
  cutTo: Tier | null;
  /** Changes with every stored tier (tier-store.ts). */
  version: number;
  trial: ReverseTrialState;
}

export type SubscriptionDecision =
  | { action: "none"; reason: "free_account" | "unchanged" | "trial_expiry_job" }
  /** Store the tier; nothing exceeds the new limits. */
  | { action: "store"; tier: Tier; source: "reverse_trial" | "clerk"; changed: boolean }
  /** Store the tier and bring the account under its limits. */
  | { action: "enforce"; from: Tier; tier: Tier; source: "reverse_trial" | "clerk" };

export function decideSubscriptionSync(opts: {
  account: AccountState;
  entitlement: KnownEntitlement;
  hint: Tier | null;
  rules: PlanRules;
  /** Does moving between these tiers lower any limit? (ceilingTightens) */
  tightens: (from: Tier, to: Tier) => boolean;
  now: number;
}): SubscriptionDecision {
  const { account, entitlement, hint, rules, tightens, now } = opts;
  const { trial, cachedTier } = account;

  // The no-card week is over but its hourly job has not closed it yet. That
  // job does the same cut-back and then mails what changed; leave it to it.
  const trialToClose = trial.startedAt > 0 && trial.convertedAt === 0 && trial.expiredAt === 0
    && trial.endsAt <= now && trial.endsAt >= now - REVERSE_TRIAL_EXPIRY_LOOKBACK_MS;
  if (entitlement.tier === "free" && trialToClose) return { action: "none", reason: "trial_expiry_job" };

  const { tier, source } = applyReverseTrial(entitlement.tier, trial, now);
  const previous = strongest(rules, cachedTier, account.enforceFrom, hint) ?? "free";
  if (previous !== tier && tightens(previous, tier)) return { action: "enforce", from: previous, tier, source };

  // Every signup fires an event for its free plan: nothing to store.
  if (tier === "free" && previous === "free") return { action: "none", reason: "free_account" };
  // An earlier restore did not finish: go through it again.
  const restoreLeft = account.cutTo !== null && tightens(tier, account.cutTo);
  if (cachedTier === tier && account.cachedPlanKey === entitlement.planKey && account.enforceFrom === null && !restoreLeft) {
    return { action: "none", reason: "unchanged" };
  }
  return { action: "store", tier, source, changed: cachedTier !== tier };
}
