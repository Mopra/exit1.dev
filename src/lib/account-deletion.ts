/** The fields of Clerk's subscription this notice reads. */
type DeletionSubscription = {
  subscriptionItems?: Array<{
    status?: string
    isFreeTrial?: boolean
    plan?: { name?: string; slug?: string; isDefault?: boolean } | null
  }>
}

const RUNNING = ["active", "upcoming", "past_due"]

/**
 * What the delete dialog says about billing, or null for an account that pays
 * for nothing. The no-card trial week is not in Clerk, so it says nothing here.
 * While the answer is missing the line is conditional, never left out.
 *
 * The backend ends the items (functions/src/account-deletion-policy.ts).
 */
export function deletionPlanNotice(subscription: DeletionSubscription | null | undefined): string | null {
  if (!subscription) return "If you have a paid plan or trial, deleting your account also ends it right away."

  const paid = (subscription.subscriptionItems ?? []).filter((item) =>
    RUNNING.includes((item.status ?? "").toLowerCase()) &&
    !item.plan?.isDefault && item.plan?.slug !== "free_user")
  const item = paid.find((i) => i.status !== "upcoming") ?? paid[0]
  if (!item) return null

  const name = item.plan?.name ? `${item.plan.name} ` : ""
  return `Deleting your account also ends your ${name}${item.isFreeTrial ? "trial" : "plan"} right away.`
}
