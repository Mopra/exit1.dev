import {
  formatRetentionForTier,
  getMaxChecksForTier,
  getMinCheckIntervalSecondsForTier,
  type TierKey,
} from "./subscription.ts"

/**
 * What the Billing page says about cancelling, resubscribing and the Founders
 * price. Kept out of React so every status can be tested.
 *
 * The rules behind the words:
 * - Clerk ends an active plan at the end of the paid period, and a past_due
 *   plan at once. The unpaid amount is asked for again on the next subscription.
 * - A lifetime deal (`publicMetadata.lifetimeNano`) gives Pro with or without a
 *   subscription, so nothing that happens in Clerk can move it to Free.
 * - A cancelled Founder can come back at the Founders price while the plan is
 *   still running. Once it has ended, that price is gone.
 */
export type BillingSituation = {
  /** Pro through the free lifetime deal. */
  lifetime: boolean
  /** On the legacy Founders plan. */
  founders: boolean
  /** Status of the paid Clerk item, or null when there is none. */
  status: string | null
  /** The paid item is still in its free trial. */
  trial: boolean
  planName: string
  period: "month" | "annual"
  /** Formatted end of the current period, or null when Clerk gives none. */
  endsAt: string | null
  /** The plan is cancelled and runs out at `endsAt`. */
  cancelled: boolean
  /** The paid plan that takes over at `endsAt`, or null when that is Free. */
  nextPlan: string | null
}

export const FOUNDERS_PRICE = { month: 4, annual: 36 } as const

export const SUPPORT_EMAIL = "connect@exit1.dev"

function foundersPrice(period: BillingSituation["period"]): string {
  return period === "annual"
    ? `$${FOUNDERS_PRICE.annual} a year`
    : `$${FOUNDERS_PRICE.month} a month`
}

/** "30-second" / "1-minute" for a tier's interval floor. */
export function formatIntervalForTier(tier: TierKey): string {
  const seconds = getMinCheckIntervalSecondsForTier(tier)
  return seconds < 60 ? `${seconds}-second` : `${Math.round(seconds / 60)}-minute`
}

const freeLimits = () =>
  `${getMaxChecksForTier("free")} monitors, ${formatIntervalForTier("free")} intervals ` +
  `and ${formatRetentionForTier("free")} of history`

export type CancelledPlanCopy = {
  title: string
  body: string
  /** False for a lifetime deal: there is nothing left to buy. */
  offerResubscribe: boolean
}

/** The banner shown while a cancelled plan runs out. */
export function cancelledPlanCopy(s: BillingSituation): CancelledPlanCopy {
  const title = s.endsAt
    ? `Your ${s.planName} plan ends on ${s.endsAt}`
    : `Your ${s.planName} plan is cancelled`
  if (s.lifetime) {
    return {
      title,
      body: "Nothing changes for you. Your lifetime deal keeps you on Pro, with nothing to pay.",
      offerResubscribe: false,
    }
  }
  const until = s.endsAt ? "until then" : "until it ends"
  const founders = s.founders
    ? ` Resubscribe before it ends to keep your Founders price of ${foundersPrice(s.period)}. Once the plan has ended, that price is gone.`
    : ""
  const next = s.nextPlan
    ? `${s.nextPlan}.`
    : `Free: ${getMaxChecksForTier("free")} monitors and ${formatIntervalForTier("free")} intervals.`
  return {
    title,
    body:
      `You keep everything ${until}. After that your account moves to ${next} ` +
      `Monitors over the cap are paused, never deleted.${founders}`,
    offerResubscribe: true,
  }
}

/** What the Overview tab shows under "Plan ends". */
export function planEndsLabel(s: BillingSituation): string {
  const next = s.lifetime ? "then your lifetime deal" : `then ${s.nextPlan ?? "Free"}`
  return s.endsAt ? `${s.endsAt}, ${next}` : `Cancelled, ${next}`
}

/**
 * Help under the Resubscribe button. Clerk's checkout shows its own error text
 * and tells us only that it closed, so the way out has to be on our page. A
 * Founder sees it from the start: nobody has proven that Clerk sells a hidden
 * plan again.
 */
export function resubscribeHelp(
  s: BillingSituation,
  closedUnfinished: boolean,
): string | null {
  if (s.lifetime) return null
  if (closedUnfinished) {
    return s.founders
      ? "Did the checkout show an error? Write to us before your plan ends and we will help you keep your Founders price:"
      : "Did the checkout show an error? Write to us and we will help:"
  }
  return s.founders ? "If the checkout does not work, write to us before your plan ends:" : null
}

export type CancelDialogCopy = { title: string; body: string }

/** The dialog before Clerk's own cancel screen. */
export function cancelDialogCopy(s: BillingSituation): CancelDialogCopy {
  const title = s.founders ? "Cancel Founders subscription?" : "Cancel your subscription?"
  if (s.lifetime) {
    return {
      title,
      body: "Your lifetime deal keeps you on Pro either way. Cancelling only stops the payments for this subscription.",
    }
  }

  const overCap =
    "Monitors beyond the Free cap are disabled, never deleted, and extra webhooks, API keys and status pages are switched off."
  const onFree = `Free: ${freeLimits()}. ${overCap}`
  const comesBack = "Your monitors and settings come back if you resubscribe."

  if (s.status === "past_due") {
    return {
      title,
      body:
        `Your last payment failed, so your plan ends right away if you cancel. Your account then moves to ${onFree} ` +
        (s.founders
          ? `Your Founders price of ${foundersPrice(s.period)} is gone at the same moment.`
          : comesBack) +
        " If you subscribe again later, you will be asked to pay the unpaid amount.",
    }
  }
  if (s.status === "upcoming") {
    return {
      title,
      body: "This plan has not started yet. If you cancel it, you will not be charged for it. The plan you are on now runs to the end of its period.",
    }
  }

  const end = s.endsAt ? ` (${s.endsAt})` : ""
  if (s.trial) {
    return {
      title,
      body:
        `Your trial keeps running until its last day${end} and you will not be charged. Your account then moves to ${onFree} ${comesBack}`,
    }
  }
  return {
    title,
    body:
      `You keep your current plan until the end of the billing period${end}. Your account then moves to ${onFree} ` +
      (s.founders
        ? `You can come back at your Founders price of ${foundersPrice(s.period)} as long as the plan is still running. Once it has ended, that price is gone.`
        : comesBack),
  }
}

/** The Founders price note on Overview and on the Founders card. */
export function foundersPriceNote(s: BillingSituation): string | null {
  if (!s.founders || s.lifetime) return null
  if (s.status === "past_due") {
    return `Your last payment failed. If you cancel now, the plan ends right away and your Founders price of ${foundersPrice(s.period)} is gone.`
  }
  if (s.cancelled) {
    return `Your plan is cancelled. You can come back at ${foundersPrice(s.period)} as long as it is still running. Once it has ended, your Founders price is gone.`
  }
  return `If you cancel, you can come back at ${foundersPrice(s.period)} as long as the plan is still running. Once it has ended, your Founders price is gone.`
}

/** The answer to "How do I cancel?" in the help box. */
export function cancelHelp(s: BillingSituation): string {
  if (s.lifetime) {
    return s.status
      ? "Cancel any time here. That stops the payments, and your lifetime deal keeps you on Pro."
      : "There is nothing to cancel. Your lifetime deal gives you Pro with nothing to pay."
  }
  if (!s.status) return "There is nothing to cancel. You have no paid plan."
  if (s.cancelled) {
    const until = s.endsAt ? `until ${s.endsAt}` : "until it ends"
    return `Your plan is already cancelled. You keep it ${until}, then move to ${s.nextPlan ?? "Free"}. Your monitors are never deleted.`
  }
  if (s.status === "past_due") {
    return "Cancel any time here. Your last payment failed, so the plan ends right away and you move to Free. Your monitors are never deleted."
  }
  if (s.trial) {
    return "Cancel any time here. Your trial runs to its last day, you are not charged, and you then move to Free. Your monitors are never deleted."
  }
  return "Cancel any time here. You keep your plan until the end of the period you paid for, then move to Free. Your monitors are never deleted."
}

/** The dialog before switching to another paid plan that costs something. */
export function switchPlanCopy(
  s: BillingSituation,
  target: { name: string; tier: TierKey; price: string },
): string {
  if (s.lifetime) {
    return `Your lifetime deal already gives you Pro with nothing to pay. ${target.name} costs ${target.price} and adds nothing to it.`
  }
  if (s.founders) {
    return (
      `Switching to ${target.name} ends your Founders plan. Once it has ended, your price of ${foundersPrice(s.period)} is gone, ` +
      `even if you want to switch back. ${target.name} costs ${target.price}.`
    )
  }
  return (
    `You'll keep your current plan until the end of the billing period, then move to ${target.name}: ` +
    `${getMaxChecksForTier(target.tier)} monitors, ${formatIntervalForTier(target.tier)} intervals ` +
    `and ${formatRetentionForTier(target.tier)} of history. Monitors beyond the new cap are disabled, never deleted, ` +
    "and extra webhooks, API keys and status pages are switched off. Your monitors and settings come back if you move up again."
  )
}
