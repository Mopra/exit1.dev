import {
  PLAN_MATRIX,
  type BillingPeriod,
  type PlanKey,
} from "../components/billing/plan-matrix-data.ts"

export type PaidPlanKey = Exclude<PlanKey, "free">

export interface PlanLink {
  /** The paid plan the link names, or null when it names none we sell. */
  plan: PaidPlanKey | null
  /** The billing period the link names, or null when it names none we know. */
  period: BillingPeriod | null
}

/**
 * Read `plan` and `period` from a link to the plan grid, such as
 * `/billing?tab=plans&plan=indie&period=annual` from the pricing page. The
 * website writes `monthly` where the app says `month`.
 */
export function parsePlanLink(params: URLSearchParams): PlanLink {
  const plan = params.get("plan")
  const entry = PLAN_MATRIX.find((p) => p.priceMonthly > 0 && p.key === plan)
  const period = params.get("period")
  return {
    plan: entry ? (entry.key as PaidPlanKey) : null,
    period:
      period === "monthly" || period === "month"
        ? "month"
        : period === "annual"
          ? "annual"
          : null,
  }
}

/**
 * The plan a new account already chose before signing up, taken from the page
 * onboarding will send them on to (`?next`, already passed through
 * safeRedirectPath). Null when that page is not a link to a plan we sell, and
 * onboarding then recommends one from the survey answers.
 */
export function chosenPlanFromNext(
  next: string,
): { plan: PaidPlanKey; period: BillingPeriod | null } | null {
  const [path, search = ""] = next.split("#", 1)[0].split("?", 2)
  if (path !== "/billing") return null
  const { plan, period } = parsePlanLink(new URLSearchParams(search))
  return plan ? { plan, period } : null
}
