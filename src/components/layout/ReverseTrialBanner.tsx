import { Link, useLocation } from "react-router-dom"
import { Sparkles } from "lucide-react"

import { Button } from "@/components/ui/Button"
import { usePlan } from "@/hooks/usePlan"
import { trackEvent } from "@/lib/analytics"
import { NEW_YEAR_OFFER_CODE, NEW_YEAR_OFFER_HREF, showNewYearOffer } from "@/lib/new-year-offer"
import { TRIAL_CTA_LABEL, TRIAL_DAYS, TRIAL_TERMS } from "@/components/billing/plan-matrix-data"

/**
 * Slim app-wide line while a new account runs on the no-card Nano trial.
 * The button goes to the Nano card on Billing, annual selected, where the
 * normal Clerk checkout keeps the plan, with the 7-day card trial when the
 * account still gets one. Hidden on /billing itself.
 */
export function ReverseTrialBanner() {
  const { onReverseTrial, reverseTrial, trialEligible, subscription, realTier } = usePlan()
  const { pathname } = useLocation()

  if (!onReverseTrial || pathname === "/billing") return null

  const days = reverseTrial.daysLeft
  // onReverseTrial is never true inside a team account.
  const offer = showNewYearOffer({ subscription, realTier, inTeamAccount: false, now: Date.now() })
  return (
    <div className="mb-3 flex items-center gap-3 rounded-lg border border-tier-nano/30 bg-tier-nano/5 px-3 py-1.5 text-sm">
      <Sparkles className="h-4 w-4 text-tier-nano shrink-0" />
      <p className="flex-1 min-w-0">
        <span className="font-medium">Nano trial: {days} day{days === 1 ? "" : "s"} left</span>
        {trialEligible ? (
          <>
            <span className="hidden sm:inline text-muted-foreground"> · </span>
            <span className="block sm:inline text-xs sm:text-sm text-muted-foreground">
              {offer
                ? `Keep it for $58.80 the first year, then $84 a year. ${TRIAL_DAYS} more free days, card needed. Offer ends January 3.`
                : `Keep it with a new ${TRIAL_DAYS}-day trial from the day you start. ${TRIAL_TERMS}`}
            </span>
          </>
        ) : (
          <span className="hidden sm:inline text-muted-foreground"> · then your account moves to Free</span>
        )}
      </p>
      <Button asChild size="sm" variant="outline" className="h-7 shrink-0 cursor-pointer">
        <Link
          to={NEW_YEAR_OFFER_HREF}
          onClick={() => {
            if (offer) trackEvent("offer_click", { offer: NEW_YEAR_OFFER_CODE, surface: "trial_banner" })
          }}
        >
          {offer ? (
            "See the offer"
          ) : trialEligible ? (
            <>
              <span className="sm:hidden">Start trial</span>
              <span className="hidden sm:inline">{TRIAL_CTA_LABEL}</span>
            </>
          ) : (
            "Keep Nano"
          )}
        </Link>
      </Button>
    </div>
  )
}
