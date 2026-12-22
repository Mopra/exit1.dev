import type { TierKey } from "./subscription"

/** The one field of Clerk's subscription this rule reads. */
type TrialSubscription = { eligibleForFreeTrial?: boolean }

/**
 * Will Clerk's checkout start this account on the 7-day trial? True only when
 * Clerk itself says so.
 *
 * Clerk grants one card trial per user, and none after a paid subscription. The
 * no-card Nano week a new account starts on lives in Firestore, so Clerk does
 * not count it: running or over, that account still gets the trial at checkout.
 *
 * Every signed-in user has a Clerk subscription, the free plan's when they never
 * bought one, so the answer is there for them too. While it loads, or when the
 * lookup failed, this is false: copy may stay silent about a trial, but it must
 * never promise one the checkout will not give.
 */
export function accountGetsTrial(
  subscription: TrialSubscription | null | undefined,
  realTier: TierKey,
): boolean {
  return realTier === "free" && subscription?.eligibleForFreeTrial === true
}
