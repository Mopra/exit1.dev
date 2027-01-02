import type { Tier } from "@/hooks/usePlan"

// ---- Data ----
//
// Mirrors `TIER_LIMITS` in functions/src/config.ts. Keep numbers in sync with
// the backend — these values are display-only copy, but they describe what the
// backend actually enforces. Prices mirror the Clerk billing configuration.

export type PlanKey = "free" | "indie" | "nano" | "pro"

export type BillingPeriod = "month" | "annual"

export interface PlanFeatureRow {
  label: string
  /** Rendered as a muted "Coming soon" badge next to the label. */
  comingSoon?: boolean
}

export interface PlanMatrixEntry {
  key: PlanKey
  /** Tier value used for the TierBadge color. */
  tier: Tier
  name: string
  tagline: string
  /** Numeric dollars charged per month on the monthly plan. */
  priceMonthly: number
  /** Numeric dollars charged per year on the annual plan. */
  priceAnnual: number
  /** Clerk plan slug candidates (first match wins). Empty for the Free row. */
  clerkSlugs: string[]
  features: PlanFeatureRow[]
}

export const PLAN_MATRIX: PlanMatrixEntry[] = [
  {
    key: "free",
    tier: "free",
    name: "Free",
    tagline: "Genuinely usable",
    priceMonthly: 0,
    priceAnnual: 0,
    clerkSlugs: [],
    features: [
      { label: "50 monitors" },
      { label: "5-minute check intervals" },
      { label: "Live probe stream" },
      { label: "1 API key + MCP access" },
      { label: "1 webhook integration" },
      { label: "300 emails / month" },
      { label: "1 public status page" },
      { label: "60-day data retention" },
    ],
  },
  {
    key: "indie",
    tier: "indie",
    name: "Indie",
    tagline: "Watch it closely",
    priceMonthly: 4,
    priceAnnual: 36, // $3/mo billed annually
    clerkSlugs: ["indie"],
    features: [
      { label: "100 monitors" },
      { label: "1-minute check intervals" },
      { label: "Live probe stream" },
      { label: "3 API keys + MCP access" },
      { label: "3 webhook integrations" },
      { label: "800 emails / month" },
      { label: "1 custom-branded status page" },
      { label: "90-day data retention" },
    ],
  },
  {
    key: "nano",
    tier: "nano",
    name: "Nano",
    tagline: "Run something real",
    priceMonthly: 9,
    priceAnnual: 84,
    clerkSlugs: ["nanov2", "starter"],
    features: [
      { label: "250 monitors" },
      { label: "30-second check intervals" },
      { label: "Live probe stream" },
      { label: "10 API keys + MCP access" },
      { label: "10 webhook integrations" },
      { label: "2,500 emails / month" },
      { label: "5 custom-branded status pages" },
      { label: "Domain intelligence & expiry alerts" },
      { label: "Maintenance mode" },
      { label: "Region choice (US / EU)" },
      { label: "1-year data retention" },
    ],
  },
  {
    key: "pro",
    tier: "pro",
    name: "Pro",
    tagline: "Everything, for a team",
    priceMonthly: 24,
    priceAnnual: 240,
    clerkSlugs: ["pro", "agency"],
    features: [
      { label: "1,000 monitors" },
      { label: "15-second check intervals" },
      { label: "Live probe stream" },
      { label: "100 API keys + MCP access" },
      { label: "100 webhook integrations" },
      { label: "SMS alerts (50 / month)" },
      { label: "10,000 emails / month" },
      { label: "50 custom-branded status pages" },
      { label: "CSV export" },
      { label: "Log comments" },
      { label: "Extra email recipients (per-check & per-folder)" },
      { label: "Region choice (US / EU)" },
      { label: "3-year data retention" },
      { label: "Up to 10 team members, editor or viewer" },
      { label: "Custom status page domain" },
      { label: "Client and SLA reports" },
    ],
  },
]

export const TIER_RANK: Record<Tier, number> = { free: 0, indie: 1, nano: 2, pro: 3 }

// ---- Free trial ----
//
// Every paid plan starts with a free trial. The trial itself is configured per
// plan in the Clerk Dashboard (Subscription plans -> free trial); the constant
// below is display-only copy and changing it does not change what Clerk
// charges. Keep the two in step, and keep this in step with TRIAL_DAYS in the
// website repo (src/components/PricingCards.tsx).
//
// Clerk only grants a trial to users who have never paid and never had a card
// trial, so trial wording is for those accounts only (see accountGetsTrial in
// src/lib/trial-eligibility.ts). The no-card Nano week does not count: those
// users still get the trial. Plan switches for existing subscribers are charged
// (prorated) straight away.
export const TRIAL_DAYS = 7

/**
 * Which plans have the trial switched on in Clerk. A hand-kept copy of the
 * dashboard setting: nothing here checks it against Clerk. If a plan's trial is
 * switched off there, remove its key here too, or its card promises free days
 * and the user is charged at once.
 *
 * This is only the plan half of the rule. The account half is Clerk's own answer
 * per user (`trialEligible` from usePlan()), and `offersTrial` needs both.
 * Without a key here the card says "Get X" and makes no trial claim.
 */
export const TRIAL_PLAN_KEYS: PlanKey[] = ["indie", "nano", "pro"]

export function planHasTrial(key: PlanKey): boolean {
  return TRIAL_PLAN_KEYS.includes(key)
}

export const TRIAL_CTA_LABEL = `Start ${TRIAL_DAYS}-day trial`

/**
 * Does this card start with a trial for this account? `accountEligible` is
 * `trialEligible` from usePlan().
 */
export function offersTrial(entry: PlanMatrixEntry, accountEligible: boolean): boolean {
  return accountEligible && entry.priceMonthly > 0 && planHasTrial(entry.key)
}

/** First-checkout CTA label for a paid card, trial wording only when it gives one. */
export function paidCtaLabel(entry: PlanMatrixEntry, accountEligible: boolean): string {
  return offersTrial(entry, accountEligible) ? TRIAL_CTA_LABEL : `Get ${entry.name}`
}

/** What starting a trial takes. The plan cards say it shorter, see `checkoutNote`. */
export const TRIAL_TERMS = "Card needed, nothing charged today."

/**
 * The line under a checkout button. With a trial it names the amount of the first
 * charge, so a yearly plan never reads as monthly. Without one the card's price is
 * charged at once, and only the tax is left to say. Null on Free.
 *
 * Keep the trial line this short: PlanCard reserves two lines for it, three in its
 * narrowest cards, and one more pushes the feature list below Free's.
 */
export function checkoutNote(
  entry: PlanMatrixEntry,
  period: BillingPeriod,
  accountEligible: boolean,
): string | null {
  if (entry.priceMonthly === 0) return null
  if (!offersTrial(entry, accountEligible)) return "Tax may be added."
  const firstCharge = period === "annual" ? `$${entry.priceAnnual} a year` : `$${entry.priceMonthly} a month`
  return `${TRIAL_DAYS} days free, then ${firstCharge} plus any tax. Card needed, $0 today.`
}

/**
 * Trial wording for an upgrade prompt outside Billing, or null when this account
 * gets no trial on the plan it promotes. On null the prompt keeps its own text.
 */
export function trialPrompt(
  target: PlanKey | null,
  accountEligible: boolean,
): { label: string; terms: string } | null {
  if (!target) return null
  const entry = findPlanEntry(target)
  if (!offersTrial(entry, accountEligible)) return null
  return { label: `Try ${entry.name} free for ${TRIAL_DAYS} days`, terms: TRIAL_TERMS }
}

/** What a purchase is worth over twelve months. Used as the GA4 `value`. */
export function annualisedPrice(entry: PlanMatrixEntry, period: BillingPeriod): number {
  return period === "annual" ? entry.priceAnnual : entry.priceMonthly * 12
}

// ---- Plan recommendation ----
//
// The onboarding survey asks team size and use case on the two screens directly
// before the plan picker. Measured against the first 259 users through the flow,
// those answers are the strongest conversion predictors available: teams of 6 to
// 20 converted at 45% and 2 to 5 at 22%, against 6% for solo; client-sites and
// SaaS use cases at 18% each, against 2% for personal or side projects.
//
// The picker always shows all four plans. The answers only decide which card
// carries the "Recommended" badge. An earlier version showed just two cards and
// hid the rest behind a "compare all plans" toggle, which read as an upsell when
// the guess landed on Pro and left new users wondering what was being kept back.

export interface PlanRecommendation {
  /** The card that gets the "Recommended" badge. */
  recommended: PlanKey
  /** One line under the heading explaining the pick. */
  reason: string
}

const TEAM_ANSWERS_MEANING_TEAM = new Set(["2_5", "6_20", "21_100", "100_plus"])
const USE_CASES_MEANING_BUSINESS = new Set(["client_sites", "saas", "agency", "ecommerce"])

/**
 * Pick the plan to badge as recommended. Anyone without a team or customer-facing
 * work, including people who skipped the survey, gets Indie: it is the smallest
 * paid step, and pitching Pro to hobbyists converted 2% of 95 people.
 */
export function recommendPlan(answers: {
  useCases: string[]
  teamSize: string | null
}): PlanRecommendation {
  const isTeam = answers.teamSize !== null && TEAM_ANSWERS_MEANING_TEAM.has(answers.teamSize)
  const isBusiness = answers.useCases.some((u) => USE_CASES_MEANING_BUSINESS.has(u))

  // Teams are the segment that actually buys Pro, and the one that needs what only
  // Pro has: extra recipients, SMS.
  if (isTeam) {
    return {
      recommended: "pro",
      reason: isBusiness
        ? "Pro is built for teams watching customer-facing services."
        : "Pro adds shared alerting and faster checks for a team.",
    }
  }
  // Solo, but running something real for someone else. Nano has the pieces that
  // matter there: 30-second checks, domain expiry alerts, region choice.
  if (isBusiness) {
    return {
      recommended: "nano",
      reason: "Nano adds faster checks and domain alerts for work that has customers.",
    }
  }
  return {
    recommended: "indie",
    reason: "Free covers side projects. Indie checks every minute instead of every five.",
  }
}

export function findPlanEntry(key: PlanKey): PlanMatrixEntry {
  const found = PLAN_MATRIX.find((p) => p.key === key)
  if (!found) throw new Error(`Unknown plan key: ${key}`)
  return found
}

// Per-tier styling for the plan cards. Colors flow from the --tier-* CSS
// tokens (see src/style.css) so the entire tier palette can be re-skinned in
// one place. The shared `tier-visual.tsx` palette is tuned for small badges
// (very subtle opacity); here we use higher opacity so the color reads at
// card scale.
export const TIER_CARD_BORDER: Record<Tier, string> = {
  free: "border-border",
  indie: "border-tier-indie/40",
  nano: "border-tier-nano/40",
  pro: "border-tier-pro/50",
}

export const TIER_CARD_BG: Record<Tier, string> = {
  free: "bg-background/40",
  indie: "bg-tier-indie/[0.04]",
  nano: "bg-tier-nano/[0.04]",
  pro: "bg-tier-pro/[0.05]",
}

export const TIER_CARD_GLOW: Record<Tier, string> = {
  free: "",
  indie: "shadow-lg shadow-tier-indie/10",
  nano: "shadow-lg shadow-tier-nano/10",
  pro: "shadow-lg shadow-tier-pro/15",
}

export const TIER_BUTTON_PRIMARY: Record<Tier, string> = {
  free: "",
  indie: "bg-tier-indie text-tier-indie-foreground hover:bg-tier-indie/90 border-transparent",
  nano: "bg-tier-nano text-tier-nano-foreground hover:bg-tier-nano/90 border-transparent",
  pro: "bg-tier-pro text-tier-pro-foreground hover:bg-tier-pro/90 border-transparent",
}

export const TIER_BUTTON_OUTLINE: Record<Tier, string> = {
  free: "",
  indie: "border-tier-indie/50 text-tier-indie hover:bg-tier-indie/10 hover:text-tier-indie",
  nano: "border-tier-nano/50 text-tier-nano hover:bg-tier-nano/10 hover:text-tier-nano",
  pro: "border-tier-pro/50 text-tier-pro hover:bg-tier-pro/10 hover:text-tier-pro",
}

// ---- Clerk plan lookup ----

export type ClerkPlan = { id: string; slug?: string | null }

export function findClerkPlan(
  plans: ClerkPlan[] | null | undefined,
  slugs: string[],
): ClerkPlan | null {
  if (!plans || slugs.length === 0) return null
  const lowered = slugs.map((s) => s.toLowerCase())
  return plans.find((p) => lowered.includes((p.slug ?? "").toLowerCase())) ?? null
}
