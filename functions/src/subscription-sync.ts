/**
 * Command: bring an account in line with its Clerk subscription after a
 * `subscription.*` event. The rules live in subscription-tier-policy.ts.
 *
 * Unfinished work survives a retry: the tier the account is being cut back
 * from is stored as `planEnforcementFrom` until the cut-back is done. Without
 * it a retry would find the new tier already cached and see nothing to do.
 */
import {
  decideSubscriptionSync,
  isConfirmed,
  type AccountState,
  type Entitlement,
  type PlanRules,
} from "./subscription-tier-policy";
import { PlanHoldError } from "./plan-hold-policy";
import { applyReverseTrial, shouldStampConversion, type Tier } from "./reverse-trial-policy";

/**
 * Wait before the second lookup of a cut-back: a purchase can land at any
 * moment. Short enough to answer inside the webhook timeout. This is not what
 * covers the end of a card trial, where Clerk closes the trial item and charges
 * the card a moment later: an answer is not settled for RECENT_END_MS after a
 * better plan ended (subscription-tier-policy.ts), and nothing is cut on it.
 */
export const CONFIRM_DELAY_MS = 4000;

export interface TierWrite {
  tier: Tier;
  subscribedPlanKey: string | null;
  tierSource: "reverse_trial" | "clerk";
  stampConversion: boolean;
  /** Only when the account had no doc. Otherwise a missing doc means it was deleted meanwhile, and must stay so. */
  createDoc: boolean;
  /** AccountState.version of the account this was decided on. */
  version: number;
}

export interface SubscriptionSyncDeps {
  rules: PlanRules;
  tightens: (from: Tier, to: Tier) => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  readAccount: (uid: string) => Promise<AccountState>;
  /** Strict: throws when Clerk did not answer, null when the user is gone. */
  fetchEntitlement: (uid: string) => Promise<Entitlement | null>;
  /**
   * Must fail on a missing doc unless `createDoc` is set, and when the account
   * no longer has `version`: another event stored a newer answer.
   */
  storeTier: (uid: string, write: TierWrite) => Promise<unknown>;
  /** Must fail on a missing doc. */
  setEnforceFrom: (uid: string, from: Tier | null) => Promise<unknown>;
  /** Bring every resource under the tier's limits (applyTierChange). Throws PlanHoldError when the account is on hold, PlanChangedError when a better plan was stored meanwhile. */
  enforce: (uid: string, tier: Tier) => Promise<unknown>;
  /** Re-stamp the tier on the user's checks and put back what an earlier cut-back changed. */
  backfill: (uid: string, tier: Tier) => Promise<unknown>;
}

export type SubscriptionSyncResult =
  | { status: "done"; outcome: string; tier: Tier | null; previousTier: Tier | null; changed: boolean }
  /**
   * Nothing was cut back; the caller must have the event delivered again.
   * `waiting`: nothing went wrong, Clerk is just not settled yet.
   */
  | { status: "retry"; reason: string; waiting?: boolean };

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * `hint`: the plan the event says was lost (endedPlanHint). `justEnded`: the
 * plan the event says ended a moment ago (justEndedPlan); nothing is cut back
 * below it until a later delivery.
 */
export async function syncSubscription(
  uid: string,
  hint: Tier | null,
  deps: SubscriptionSyncDeps,
  justEnded: Tier | null = null,
): Promise<SubscriptionSyncResult> {
  let account: AccountState;
  try {
    account = await deps.readAccount(uid);
  } catch (e) {
    return { status: "retry", reason: `account read failed: ${messageOf(e)}` };
  }
  const previousTier = account.cachedTier;
  const done = (outcome: string, tier: Tier | null, changed = false): SubscriptionSyncResult =>
    ({ status: "done", outcome, tier, previousTier, changed });

  // Remember what the account had, so the redelivery still sees the change
  // when something else refreshes the cached tier in the meantime.
  const retry = async (reason: string, from: Tier | null, waiting = false): Promise<SubscriptionSyncResult> => {
    if (from && from !== "free" && from !== account.enforceFrom) {
      await Promise.resolve(deps.setEnforceFrom(uid, from)).catch(() => undefined);
    }
    return { status: "retry", reason, ...(waiting ? { waiting } : {}) };
  };

  const lookup = async (): Promise<Entitlement | null | { failed: string }> => {
    try {
      return await deps.fetchEntitlement(uid);
    } catch (e) {
      return { failed: messageOf(e) };
    }
  };

  // Sibling events of one purchase race for the same write, and the loser
  // finds another version. When what is stored is already what this event
  // wanted to store, the work is done. Anything else is a real conflict.
  const storeTier = async (write: TierWrite): Promise<void> => {
    try {
      await deps.storeTier(uid, write);
    } catch (e) {
      const now = await deps.readAccount(uid);
      const same = now.exists && now.cachedTier === write.tier && now.cachedPlanKey === write.subscribedPlanKey
        && now.version !== write.version;
      if (!same) throw e;
    }
  };

  const first = await lookup();
  if (first && "failed" in first) {
    return retry(`Clerk lookup failed: ${first.failed}`, account.enforceFrom ?? account.cachedTier);
  }
  if (!first) return done("user_gone", null);
  if (first.kind === "unknown_plan") return done("unknown_plan", null);

  const decision = decideSubscriptionSync({
    account, entitlement: first, hint, rules: deps.rules, tightens: deps.tightens, now: deps.now(),
  });
  const { tier, source } = applyReverseTrial(first.tier, account.trial, deps.now());
  const write: TierWrite = {
    tier,
    tierSource: source,
    subscribedPlanKey: first.planKey,
    stampConversion: shouldStampConversion(first.tier, account.trial),
    createDoc: !account.exists,
    version: account.version,
  };

  if (decision.action === "none") {
    // Store a paid plan even when nothing changed. The new version stops an
    // older event that is still waiting to store its "Free".
    if (decision.reason === "unchanged" && first.tier !== "free") {
      try {
        await storeTier(write);
      } catch (e) {
        return { status: "retry", reason: `tier write failed: ${messageOf(e)}` };
      }
    }
    return done(decision.reason, account.cachedTier);
  }

  if (decision.action === "store") {
    try {
      await storeTier(write);
      await deps.backfill(uid, decision.tier);
      if (account.enforceFrom) await deps.setEnforceFrom(uid, null);
    } catch (e) {
      return { status: "retry", reason: `tier write failed: ${messageOf(e)}` };
    }
    return done("stored", decision.tier, decision.changed);
  }

  // Before anything is cut: the charge that follows the end of a card trial
  // may not have gone through yet. The same event comes again and cuts then.
  const endedJustNow = justEnded !== null && deps.rules.rank[justEnded] > deps.rules.rank[decision.tier];
  if (!first.settled || endedJustNow) return retry("subscription is still settling", decision.from, true);
  await deps.sleep(CONFIRM_DELAY_MS);
  const second = await lookup();
  // Deleted while we waited, as when the account is deleted in the app.
  if (second === null) return done("user_gone", null);
  if ("failed" in second) return retry("the second Clerk lookup failed", decision.from);
  if (!isConfirmed(first, second)) return retry("the second Clerk lookup did not confirm the first", decision.from, true);

  try {
    // Tier and marker first: whatever fails after them is picked up by the retry.
    if (account.exists) await deps.setEnforceFrom(uid, decision.from);
    await deps.storeTier(uid, write);
    if (!account.exists) await deps.setEnforceFrom(uid, decision.from);
    await deps.enforce(uid, decision.tier);
    await deps.setEnforceFrom(uid, null);
  } catch (e) {
    // The marker stays, so the first event after the hold does the cut-back.
    if (e instanceof PlanHoldError) return done("on_hold", decision.tier, account.cachedTier !== decision.tier);
    return { status: "retry", reason: `enforcement failed: ${messageOf(e)}` };
  }
  return done("enforced", decision.tier, true);
}
