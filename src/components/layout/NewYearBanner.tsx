import { useEffect, useState } from "react"
import { Link, useLocation } from "react-router-dom"
import { Sparkles, X } from "lucide-react"

import { useOptionalAccount } from "@/AccountProvider"
import { Button } from "@/components/ui/Button"
import { usePlan } from "@/hooks/usePlan"
import { trackEvent } from "@/lib/analytics"
import { NEW_YEAR_OFFER_CODE, NEW_YEAR_OFFER_HREF, showNewYearOffer } from "@/lib/new-year-offer"

const DISMISSED_KEY = "exit1:new-year-2027-dismissed"
const EVENT_PARAMS = { offer: NEW_YEAR_OFFER_CODE, surface: "app_banner" }

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1"
  } catch {
    return false
  }
}

/**
 * One line that points Free accounts to the New Year offer on Billing, where
 * the code and the steps are. Accounts still on their no-card Nano week have
 * ReverseTrialBanner in this place and do not get a second line.
 */
export function NewYearBanner() {
  const { subscription, realTier, onReverseTrial } = usePlan()
  const inTeamAccount = !!useOptionalAccount()?.isMember
  const { pathname } = useLocation()
  const [dismissed, setDismissed] = useState(wasDismissed)

  const visible =
    !dismissed &&
    !onReverseTrial &&
    pathname !== "/billing" &&
    showNewYearOffer({ subscription, realTier, inTeamAccount, now: Date.now() })

  useEffect(() => {
    if (visible) trackEvent("offer_shown", EVENT_PARAMS)
  }, [visible])

  if (!visible) return null

  const dismiss = () => {
    setDismissed(true)
    try {
      localStorage.setItem(DISMISSED_KEY, "1")
    } catch {
      // Private mode: hidden for this visit only.
    }
  }

  return (
    <div className="mb-3 flex items-center gap-3 rounded-lg border border-tier-nano/30 bg-tier-nano/5 px-3 py-1.5 text-sm">
      <Sparkles className="h-4 w-4 text-tier-nano shrink-0" />
      <p className="flex-1 min-w-0">
        <span className="font-medium">New Year: Nano for $58.80 the first year</span>
        <span className="hidden sm:inline text-muted-foreground"> · </span>
        <span className="block sm:inline text-xs sm:text-sm text-muted-foreground">
          Then $84 a year. First 7 days free, card needed. Ends January 3.
        </span>
      </p>
      <Button asChild size="sm" variant="outline" className="h-7 shrink-0 cursor-pointer">
        <Link to={NEW_YEAR_OFFER_HREF} onClick={() => trackEvent("offer_click", EVENT_PARAMS)}>
          See the offer
        </Link>
      </Button>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Hide the New Year offer"
        className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
