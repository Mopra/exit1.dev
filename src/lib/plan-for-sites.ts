import {
  findPlanEntry,
  TIER_RANK,
  type PlanKey,
  type PlanRecommendation,
} from "../components/billing/plan-matrix-data.ts"
import { getMaxChecksForTier, getMinCheckIntervalSecondsForTier } from "./subscription.ts"
import { addressKey } from "./uptimerobot-import.ts"

/** The sites someone brought to onboarding. */
export interface SiteCount {
  added: number
  /** Not added because there was no more room. */
  leftOut: number
}

export const NO_SITES: SiteCount = { added: 0, leftOut: 0 }

const PAID_PLANS = ["indie", "nano", "pro"] as const satisfies readonly PlanKey[]

const number = (n: number) => n.toLocaleString("en-US")

/** "every minute", "every 5 minutes", "every 30 seconds": the fastest a plan checks. */
function fastestCheck(plan: PlanKey): string {
  const seconds = getMinCheckIntervalSecondsForTier(plan)
  if (seconds < 60) return `every ${seconds} seconds`
  return seconds === 60 ? "every minute" : `every ${Math.round(seconds / 60)} minutes`
}

/** The cheapest paid plan that holds this many sites, or null when none does. */
function smallestPlanFor(sites: number): PlanKey | null {
  return PAID_PLANS.find((plan) => getMaxChecksForTier(plan) >= sites) ?? null
}

/**
 * The addresses that found no room, each once. Pasting the list again must not
 * count them twice, and one that got in after all is not left out.
 */
export function noRoomFor(before: string[], now: string[], added: string[]): string[] {
  const gotIn = new Set(added.map(addressKey))
  return [...new Set([...before, ...now].map(addressKey))].filter((key) => !gotIn.has(key))
}

/**
 * The plan step for someone who just added a list. The survey picks the plan, and
 * then its own reason stays. The count is the reason when it moved the plan up, or
 * when the survey picked nothing and Indie is only the default. Above the Free cap
 * the count is always told, because Free pauses the rest.
 */
export function recommendForSites(
  survey: PlanRecommendation,
  { added, leftOut }: SiteCount,
): PlanRecommendation {
  const sites = added + leftOut
  if (sites < 2) return survey

  const fits = smallestPlanFor(sites) ?? "pro"
  const moved = TIER_RANK[fits] > TIER_RANK[survey.recommended]
  const recommended = moved ? fits : survey.recommended
  const { name } = findPlanEntry(recommended)
  const free = getMaxChecksForTier("free")
  const surveyPicked = !moved && survey.recommended !== "indie"

  if (sites <= free) {
    return surveyPicked ? survey : {
      recommended,
      reason: `You added ${sites} sites. Free checks them all ${fastestCheck("free")}. ` +
        `${name} can check them ${fastestCheck(recommended)}.`,
    }
  }

  const count = leftOut > 0
    ? `You have ${number(sites)} sites, and there was room to add ${number(added)}.`
    : `You added ${number(added)} sites.`
  const onFree = added > free
    ? `Free keeps ${free} of them running and pauses the rest when your free week ends.`
    : `Free covers ${free}.`
  const holds = getMaxChecksForTier(recommended)
  const onPlan = holds < sites
    ? `${name} covers ${number(holds)}, the most of any plan.`
    : `${name} can check all ${number(sites)} ${fastestCheck(recommended)}.`
  return {
    recommended,
    reason: surveyPicked && holds >= sites
      ? `${survey.reason} ${count} ${onFree}`
      : `${count} ${onFree} ${onPlan}`,
  }
}

/** When the plan picked on the pricing page is too small: by how much, and which one fits. Else null. */
export function chosenPlanTooSmall(plan: PlanKey, { added, leftOut }: SiteCount): string | null {
  const sites = added + leftOut
  const holds = getMaxChecksForTier(plan)
  if (sites <= holds) return null
  const fits = smallestPlanFor(sites)
  const tooSmall = `You have ${number(sites)} sites, and ${findPlanEntry(plan).name} covers ${number(holds)}`
  if (fits) return `${tooSmall}. ${findPlanEntry(fits).name} covers ${number(getMaxChecksForTier(fits))}.`
  return plan === "pro"
    ? `${tooSmall}, the most of any plan.`
    : `${tooSmall}. Pro covers the most, ${number(getMaxChecksForTier("pro"))}.`
}
