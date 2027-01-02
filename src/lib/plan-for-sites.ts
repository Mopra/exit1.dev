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
  /** Sent but not added, for example when the connection dropped. */
  failed?: number
}

export const NO_SITES: SiteCount = { added: 0, leftOut: 0 }

/**
 * How many sites they have. The failed ones only count next to sites that were
 * left out: a list of 255 that fails is then not a list of 5. Otherwise the text
 * speaks about the sites that were added, and a failed one is not.
 */
const totalSites = ({ added, leftOut, failed = 0 }: SiteCount) =>
  leftOut > 0 ? added + leftOut + failed : added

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
 * The addresses that are not in, each once. Pasting the list again must not count
 * them twice, and one that got in after all is no longer missing.
 */
export function stillMissing(before: string[], now: string[], added: string[]): string[] {
  const gotIn = new Set(added.map(addressKey))
  return [...new Set([...before, ...now].map(addressKey))].filter((key) => !gotIn.has(key))
}

/** The addresses of the lists so far that are not in, by what stopped them. */
export interface MissingSites {
  noRoom: string[]
  failed: string[]
}

export const NONE_MISSING: MissingSites = { noRoom: [], failed: [] }

/**
 * Adds the outcome of one more list. An address is in one of the two at most, or
 * the plan step counts it twice: one without room that fails later stays there.
 */
export function addMissing(before: MissingSites, now: MissingSites, gotIn: string[]): MissingSites {
  const noRoom = stillMissing(before.noRoom, now.noRoom, gotIn)
  return { noRoom, failed: stillMissing(before.failed, now.failed, [...gotIn, ...noRoom]) }
}

/**
 * The plan step for someone who just added a list. The survey picks the plan, and
 * then its own reason stays. The count is the reason when it moved the plan up, or
 * when the survey picked nothing and Indie is only the default. Above the Free cap
 * the count is always told, because Free pauses the rest: when the free week ends,
 * or already, for someone who comes back after it (`onReverseTrial` is false).
 */
export function recommendForSites(
  survey: PlanRecommendation,
  count: SiteCount,
  onReverseTrial: boolean,
): PlanRecommendation {
  const { added, leftOut, failed = 0 } = count
  const sites = totalSites(count)
  if (sites < 2) return survey

  const fits = smallestPlanFor(sites) ?? "pro"
  const moved = TIER_RANK[fits] > TIER_RANK[survey.recommended]
  const recommended = moved ? fits : survey.recommended
  const { name } = findPlanEntry(recommended)
  const free = getMaxChecksForTier("free")
  const surveyPicked = !moved && survey.recommended !== "indie"

  const theirSites = leftOut === 0
    ? `You added ${number(sites)} sites.`
    : failed > 0
      ? `You have ${number(sites)} sites.`
      : `You have ${number(sites)} sites, and there was room to add ${number(added)}.`

  if (sites <= free) {
    return surveyPicked ? survey : {
      recommended,
      reason: `${theirSites} Free checks them all ${fastestCheck("free")}. ` +
        `${name} can check them ${fastestCheck(recommended)}.`,
    }
  }

  const onFree = added <= free
    ? `Free covers ${free}.`
    : onReverseTrial
      ? `Free keeps ${free} of them running and pauses the rest when your free week ends.`
      : `On Free, ${free} of them run and the rest are paused.`
  const holds = getMaxChecksForTier(recommended)
  const onPlan = holds < sites
    ? `${name} covers ${number(holds)}, the most of any plan.`
    : `${name} can check all ${number(sites)} ${fastestCheck(recommended)}.`
  return {
    recommended,
    reason: surveyPicked && holds >= sites
      ? `${survey.reason} ${theirSites} ${onFree}`
      : `${theirSites} ${onFree} ${onPlan}`,
  }
}

/** When the plan picked on the pricing page is too small: by how much, and which one fits. Else null. */
export function chosenPlanTooSmall(plan: PlanKey, count: SiteCount): string | null {
  const sites = totalSites(count)
  const holds = getMaxChecksForTier(plan)
  if (sites <= holds) return null
  const fits = smallestPlanFor(sites)
  const tooSmall = `You have ${number(sites)} sites, and ${findPlanEntry(plan).name} covers ${number(holds)}`
  if (fits) return `${tooSmall}. ${findPlanEntry(fits).name} covers ${number(getMaxChecksForTier(fits))}.`
  return plan === "pro"
    ? `${tooSmall}, the most of any plan.`
    : `${tooSmall}. Pro covers the most, ${number(getMaxChecksForTier("pro"))}.`
}
