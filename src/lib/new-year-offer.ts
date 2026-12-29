import { accountGetsTrial } from "./trial-eligibility.ts"

/**
 * The New Year 2027 offer on the Billing page: 30% off the first year of Nano,
 * paid yearly. The discount itself lives in Clerk (`new_year_2027_nano_yearly`,
 * 10 uses, new subscribers only), so nothing here can see when it runs out.
 *
 * Set NEW_YEAR_OFFER_ON to false when the uses are gone. Delete this file and
 * components/billing/NewYearOffer.tsx and components/layout/NewYearBanner.tsx
 * after the end date.
 */
export const NEW_YEAR_OFFER_ON = true

/** 2027-01-03 23:59 in Denmark, the end date set in Clerk. */
export const NEW_YEAR_OFFER_ENDS_AT = Date.parse("2027-01-03T23:59:00+01:00")

export const NEW_YEAR_OFFER_CODE = "NEWYEAR27"

/** The only checkout with a field for the code. The one in the app has none. */
export const NEW_YEAR_OFFER_URL = "https://accounts.exit1.dev/user/billing"

/** Where the app sends people for the code and the steps. */
export const NEW_YEAR_OFFER_HREF = "/billing?tab=plans&plan=nano&period=annual"

/**
 * Only for people the code works for: on Free, and never subscribed. Clerk
 * gives the trial to exactly those, so its answer decides. While it loads the
 * offer stays hidden.
 */
export function showNewYearOffer(
  input: {
    subscription: Parameters<typeof accountGetsTrial>[0]
    realTier: Parameters<typeof accountGetsTrial>[1]
    /** Working inside somebody else's account. */
    inTeamAccount: boolean
    now: number
  },
  on: boolean = NEW_YEAR_OFFER_ON,
): boolean {
  return (
    on &&
    input.now <= NEW_YEAR_OFFER_ENDS_AT &&
    !input.inTeamAccount &&
    accountGetsTrial(input.subscription, input.realTier)
  )
}
