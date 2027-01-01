import {
  findPlanEntry,
  TIER_RANK,
  type PlanKey,
  type PlanRecommendation,
} from "../components/billing/plan-matrix-data.ts"
import { getMaxChecksForTier, getMinCheckIntervalSecondsForTier } from "./subscription.ts"

const PAID_PLANS = ["indie", "nano", "pro"] as const satisfies readonly PlanKey[]

/** "every minute", "every 5 minutes", "every 30 seconds": the fastest a plan checks. */
function fastestCheck(plan: PlanKey): string {
  const seconds = getMinCheckIntervalSecondsForTier(plan)
  if (seconds < 60) return `every ${seconds} seconds`
  return seconds === 60 ? "every minute" : `every ${Math.round(seconds / 60)} minutes`
}

/** The cheapest paid plan that holds this many sites, or Pro when none does. */
function smallestPlanFor(sites: number): PlanKey {
  return PAID_PLANS.find((plan) => getMaxChecksForTier(plan) >= sites) ?? "pro"
}

/**
 * The plan step for someone who just added a list: what Free and the recommended
 * plan do with those sites. The survey still picks the plan. The count only moves
 * it up when that plan is too small. One site, or none, says nothing about a plan.
 */
export function recommendForSites(
  survey: PlanRecommendation,
  sites: number,
): PlanRecommendation {
  if (sites < 2) return survey

  const fits = smallestPlanFor(sites)
  const recommended = TIER_RANK[fits] > TIER_RANK[survey.recommended] ? fits : survey.recommended
  const { name } = findPlanEntry(recommended)
  const free = getMaxChecksForTier("free")
  const reason = sites > free
    ? `You added ${sites} sites. Free keeps ${free} of them running and pauses the rest when your free week ends. ` +
      `${name} can check all ${sites} ${fastestCheck(recommended)}.`
    : `You added ${sites} sites. Free checks them all ${fastestCheck("free")}. ` +
      `${name} can check them ${fastestCheck(recommended)}.`
  return { recommended, reason }
}

/** A warning when the plan picked on the pricing page is too small, or null. */
export function chosenPlanTooSmall(plan: PlanKey, sites: number): string | null {
  const holds = getMaxChecksForTier(plan)
  return sites > holds
    ? `You added ${sites} sites, and ${findPlanEntry(plan).name} covers ${holds}.`
    : null
}
