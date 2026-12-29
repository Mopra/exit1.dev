/**
 * A hold on plan enforcement for one account: `planHoldUntil` on the user doc.
 * Until that moment nothing the account has may be paused, slowed down or
 * switched off because of its plan. Absent on almost every account, and only
 * ever written by hand.
 *
 * It holds back enforcement, not the tier: the account is still billed and
 * shown as the plan it is on.
 */

export const PLAN_HOLD_FIELD = "planHoldUntil";

/** Anything smaller is not a date in milliseconds (this is 1973), but seconds or a typo. */
const MIN_PLAUSIBLE_MS = 1e11;

/**
 * When the hold ends, in milliseconds. 0 means no hold. Takes milliseconds, a
 * Firestore timestamp or an ISO date. A value that is there but can't be read
 * holds for good: somebody meant to protect this account.
 */
export function planHoldUntil(userDoc: unknown): number {
  const raw = (userDoc as Record<string, unknown> | null | undefined)?.[PLAN_HOLD_FIELD];
  if (raw === undefined || raw === null) return 0;
  const toMillis = (raw as { toMillis?: () => number }).toMillis;
  const ms = typeof raw === "number" ? raw
    : typeof raw === "string" ? Date.parse(raw)
      : typeof toMillis === "function" ? toMillis.call(raw)
        : NaN;
  return Number.isFinite(ms) && ms >= MIN_PLAUSIBLE_MS ? ms : Infinity;
}

/**
 * Enforcement was refused because of a hold. An error, so that no caller can
 * take a cut-back that did not happen for one that did.
 */
export class PlanHoldError extends Error {
  constructor(readonly until: number) {
    super(`Plan enforcement is on hold until ${Number.isFinite(until) ? new Date(until).toISOString() : "it is removed"}`);
    this.name = "PlanHoldError";
  }
}

/** Throws while the account is on hold. */
export function assertNotOnHold(userDoc: unknown, now: number): void {
  const until = planHoldUntil(userDoc);
  if (now < until) throw new PlanHoldError(until);
}
