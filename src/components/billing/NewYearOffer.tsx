import { useEffect, useState } from "react"
import { Check, Copy, ExternalLink } from "lucide-react"

import { Button } from "@/components/ui/Button"
import { trackEvent } from "@/lib/analytics"
import { NEW_YEAR_OFFER_CODE, NEW_YEAR_OFFER_URL } from "@/lib/new-year-offer"
import { copyToClipboard } from "@/utils/clipboard"

const EVENT_PARAMS = { offer: NEW_YEAR_OFFER_CODE, surface: "billing" }

/** The New Year offer above the plan cards. Who sees it: `showNewYearOffer`. */
export function NewYearOffer() {
  const [copied, setCopied] = useState(false)

  useEffect(() => trackEvent("offer_shown", EVENT_PARAMS), [])

  const copyCode = async () => {
    if (!(await copyToClipboard(NEW_YEAR_OFFER_CODE))) return
    setCopied(true)
    trackEvent("offer_code_copied", EVENT_PARAMS)
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-tier-nano/30 bg-tier-nano/5 p-3 text-sm sm:p-4 lg:flex-row lg:items-center lg:gap-6">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">New Year offer: Nano for $58.80 the first year, then $84 a year</p>
        <p className="text-muted-foreground">
          For new subscribers who pay yearly. The first 7 days are free, and you need a card. Tax may
          be added. Ends January 3, 23:59 Danish time, while it lasts.
        </p>
        <p className="text-muted-foreground">
          The code only works on your account page, not on the buttons below. There, press Switch
          plans, keep "Billed annually" on, press the button under Nano, enter the code and press
          Apply.
        </p>
      </div>
      <div className="flex shrink-0 flex-col gap-2 sm:flex-row lg:flex-col">
        <Button
          variant="outline"
          size="sm"
          className="cursor-pointer gap-2 font-mono"
          onClick={() => void copyCode()}
          aria-label={`Copy the code ${NEW_YEAR_OFFER_CODE}`}
        >
          {NEW_YEAR_OFFER_CODE}
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          <span className="font-sans" aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </Button>
        <Button asChild size="sm" className="cursor-pointer gap-2">
          <a
            href={NEW_YEAR_OFFER_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => trackEvent("offer_click", EVENT_PARAMS)}
          >
            Open account page
            <ExternalLink className="h-4 w-4" />
          </a>
        </Button>
      </div>
    </div>
  )
}
