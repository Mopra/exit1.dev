/**
 * How long the runner may keep one tier lookup result.
 *
 * A real answer is kept for the full TTL. An answer we could not confirm is
 * kept only briefly. That covers both kinds: the safe default ('free' after a
 * failed read, `failedOpen`) and a last known tier that Clerk could not
 * refresh (`confirmed` false, `failedOpen` false), which may be hours old.
 *
 * `confirmed` must be exactly false to count. A lookup that does not report
 * the flag at all keeps the full TTL, so an older functions build never turns
 * every probe into a users-doc read.
 *
 * No imports, so it can be unit-tested (same pattern as check-schedule.ts).
 */
export interface TierLookupResult {
  failedOpen?: boolean;
  confirmed?: boolean;
}

export function isUnconfirmedTier(result: TierLookupResult): boolean {
  return result.failedOpen === true || result.confirmed === false;
}

export function tierCacheTtlMs(result: TierLookupResult, fullTtlMs: number, shortTtlMs: number): number {
  return isUnconfirmedTier(result) ? Math.min(fullTtlMs, shortTtlMs) : fullTtlMs;
}

/** What getUserTierDetailed returns (functions/src/init.ts), as far as the runner reads it. */
export interface TierLookup extends TierLookupResult {
  tier: unknown;
}

/**
 * What the runner serves when the tier read did not answer in time. The same
 * shape as a failed read: a safe default that nobody may act on.
 */
export const TIMED_OUT_TIER_LOOKUP: TierLookup = Object.freeze({ tier: 'free', failedOpen: true, confirmed: false });

/**
 * The tier a probe may put on its check.
 *
 * A real answer is used as it is, also a last known tier that Clerk could not
 * refresh. A safe default after a failed or timed out read (`failedOpen`)
 * never replaces what the check already has: the check keeps its stored tier,
 * so nothing is written and nothing the customer pays for is switched off.
 * Only a check with no tier at all takes the default.
 *
 * Same rule as the manual check in functions/src/checks.ts
 * (`failedOpen ? website.userTier ?? tier : tier`).
 */
export function tierToStamp(lookup: TierLookup, storedTier: unknown): unknown {
  return lookup.failedOpen === true ? storedTier ?? lookup.tier : lookup.tier;
}
