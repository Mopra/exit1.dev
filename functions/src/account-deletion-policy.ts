/**
 * The rules and the order of deleting an account: which subscription items
 * have to be ended first, and what may happen once they are. No Firebase and
 * no Clerk in here; users.ts passes both in.
 */

/** The fields of Clerk's BillingSubscriptionItem these rules read. */
export interface BillingItem {
  id: string;
  status: string;
  canceledAt?: number | null;
  isFreeTrial?: boolean;
  amount?: { amount: number } | null;
  nextPayment?: { amount: number } | null;
  plan?: { name?: string; slug?: string; isDefault?: boolean } | null;
}

/**
 * Statuses Clerk does not charge for any more. Everything else counts as
 * running, so a status Clerk adds later is ended rather than overlooked.
 */
const FINISHED = new Set(["canceled", "ended", "expired", "abandoned", "incomplete"]);

const isFreePlan = (item: BillingItem): boolean => {
  if (item.plan) return item.plan.isDefault === true || item.plan.slug === "free_user";
  // Clerk may leave the plan out. Then only an item with no price is free.
  return !item.isFreeTrial && !item.amount?.amount && !item.nextPayment?.amount;
};

/**
 * The items to end before an account may be deleted. Upcoming ones come first,
 * so a planned change cannot take over when the running item ends.
 */
export function itemsToEnd<T extends BillingItem>(items: T[]): T[] {
  const paid = items.filter((item) => !FINISHED.has(item.status.toLowerCase()) && !isFreePlan(item));
  const rank = (item: T) => (item.status.toLowerCase() === "upcoming" ? 0 : 1);
  return paid.sort((a, b) => rank(a) - rank(b));
}

/**
 * Could this item still lead to a charge? A cancelled plan keeps status
 * "active" with `canceledAt` set until its period runs out, and is not renewed.
 */
const canStillCharge = (item: BillingItem): boolean =>
  !(item.status.toLowerCase() === "active" && item.canceledAt);

export function describePlan(item: BillingItem): string {
  const name = item.plan?.name || item.plan?.slug || "Unknown plan";
  return `${name} (${item.isFreeTrial ? "trial" : item.status})`;
}

/** Billing could not be confirmed as stopped. Nothing may be deleted. */
export class BillingNotEndedError extends Error {
  constructor(readonly step: "read" | "cancel", readonly reason: unknown) {
    super(`Billing not ended (${step}): ${reason instanceof Error ? reason.message : String(reason)}`);
    this.name = "BillingNotEndedError";
  }
}

export interface BillingDeps {
  /** Every subscription item, or an empty list when there is no subscription. Throws when Clerk did not answer. */
  readItems: () => Promise<BillingItem[]>;
  /** End one item at once. */
  endItem: (id: string) => Promise<unknown>;
  pause: () => Promise<unknown>;
}

const MAX_ATTEMPTS = 3;

/**
 * End everything that can be charged, and read the subscription again until it
 * shows nothing left. Only Clerk's own answer counts as done, never a call that
 * happened to succeed. Returns the plans that were running when it started.
 */
export async function endPaidItems(deps: BillingDeps): Promise<string[]> {
  const read = async () => {
    try {
      return itemsToEnd(await deps.readItems());
    } catch (e) {
      throw new BillingNotEndedError("read", e);
    }
  };

  let open = await read();
  const plans = open.map(describePlan);

  let lastError: unknown = null;
  for (let attempt = 0; open.length > 0 && attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await deps.pause();
    for (const item of open) {
      try {
        await deps.endItem(item.id);
      } catch (e) {
        lastError = e;
      }
    }
    open = await read();
  }

  if (open.some(canStillCharge)) {
    throw new BillingNotEndedError("cancel", lastError ?? "the subscription still shows a running plan");
  }
  return plans;
}

export interface DeletionSteps<T> {
  endBilling: () => Promise<string[]>;
  /** Best effort: a failure here never stops the deletion. */
  tellOwner: (endedPlans: string[]) => Promise<unknown>;
  deleteData: () => Promise<T>;
  deleteLogin: () => Promise<boolean>;
}

/**
 * Billing first, login last. If billing cannot be ended nothing is deleted. If
 * a later step fails, the user can still sign in and run it all again.
 */
export async function runAccountDeletion<T>(
  steps: DeletionSteps<T>,
): Promise<{ endedPlans: string[]; data: T; loginDeleted: boolean }> {
  const endedPlans = await steps.endBilling();
  await steps.tellOwner(endedPlans).catch(() => undefined);
  const data = await steps.deleteData();
  const loginDeleted = await steps.deleteLogin();
  return { endedPlans, data, loginDeleted };
}

const MAX_REASON_LENGTH = 1000;

/** The optional "What made you leave?" answer. Anything unusable is no answer. */
export function cleanReason(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_REASON_LENGTH) : "";
}
