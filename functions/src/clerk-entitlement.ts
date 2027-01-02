/**
 * Queries: what Clerk says a user is entitled to, and whether it still knows
 * them, with no fallbacks: any failed read throws. If a failed metadata read
 * were skipped, a lifetime customer without a subscription would read as Free.
 */
import { createClerkClient } from "@clerk/backend";
import { CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD } from "./env";
import { readEntitlement, type Entitlement, type PlanRules } from "./subscription-tier-policy";

/** The two Clerk calls this needs, so tests can pass a fake. */
export interface EntitlementClient {
  users: { getUser(id: string): Promise<{ publicMetadata?: Record<string, unknown> | null; raw?: unknown }> };
  billing: { getUserBillingSubscription(id: string): Promise<unknown> };
}

/**
 * For one user's lookup, all reads together. The Clerk client has no time limit
 * of its own. Two of these plus the webhook's wait fit in the 15 seconds Clerk
 * gives a webhook, and one fits well inside the runner's own limit.
 */
export const LOOKUP_DEADLINE_MS = 5000;

export class LookupDeadlineError extends Error {
  constructor() {
    super(`Clerk did not answer within ${LOOKUP_DEADLINE_MS} ms`);
    this.name = "LookupDeadlineError";
  }
}

/** True when Clerk itself failed: no answer, too many requests, a server error or a refused key. */
export function isClerkOutage(e: unknown): boolean {
  if (e instanceof LookupDeadlineError) return true;
  const { status, clerkError } = (e ?? {}) as { status?: unknown; clerkError?: unknown };
  if (typeof status !== "number") return clerkError === true;
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

async function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LookupDeadlineError()), LOOKUP_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const isNotFound = (e: unknown): boolean => (e as { status?: unknown } | null)?.status === 404;

const isMap = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A user answer whose metadata we cannot read is no answer: grants live there,
 * and without them a lifetime customer reads as Free. Clerk sends `{}` for a
 * user with nothing set. The SDK fills in `{}` itself when the field is
 * missing, so what Clerk really sent (`raw`) is checked too.
 */
function hasReadableMetadata(user: { publicMetadata?: unknown; raw?: unknown }): boolean {
  if (!isMap(user.publicMetadata)) return false;
  return !isMap(user.raw) || isMap((user.raw as { public_metadata?: unknown }).public_metadata);
}

const secretValue = (secret: { value(): string }): string | null => {
  try {
    return secret.value()?.trim() || null;
  } catch {
    return null;
  }
};

function configuredClients(): EntitlementClient[] {
  const prod = secretValue(CLERK_SECRET_KEY_PROD);
  if (!prod) throw new Error("No production Clerk key: cannot tell what a user pays for");
  const dev = secretValue(CLERK_SECRET_KEY_DEV);
  return [prod, dev].filter((k): k is string => k !== null).map((secretKey) => createClerkClient({ secretKey }));
}

/**
 * Both instances, or an error. To tell that a user is gone, each of them has to
 * be asked: with one key missing, a living user of that instance would look deleted.
 */
function everyClient(): ReturnType<typeof createClerkClient>[] {
  const prod = secretValue(CLERK_SECRET_KEY_PROD);
  const dev = secretValue(CLERK_SECRET_KEY_DEV);
  if (!prod || !dev) throw new Error(`No ${prod ? "dev" : "production"} Clerk key: cannot tell whether a user is gone`);
  if (prod === dev) throw new Error("Both Clerk keys are the same: cannot tell whether a user is gone");
  return [prod, dev].map((secretKey) => createClerkClient({ secretKey }));
}

/**
 * True only when every instance answered 404. Throws when one did not answer,
 * or not within LOOKUP_DEADLINE_MS for all of them together, so a Clerk outage
 * or a revoked key never reads as "deleted".
 */
export async function isGoneFromClerk(
  uid: string,
  clients: Pick<EntitlementClient, "users">[] = everyClient(),
): Promise<boolean> {
  const ask = async (): Promise<boolean> => {
    if (clients.length === 0) throw new Error("No Clerk instance to ask");
    for (const client of clients) {
      try {
        await client.users.getUser(uid);
        return false;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    return true;
  };
  return withDeadline(ask());
}

/** True when a user in any instance has this address. Throws when one did not answer. */
export async function isAddressInClerk(email: string): Promise<boolean> {
  const ask = async (): Promise<boolean> => {
    for (const client of everyClient()) {
      const { data, totalCount } = await client.users.getUserList({ emailAddress: [email], limit: 1 });
      if (data.length > 0 || totalCount !== 0) return true;
    }
    return false;
  };
  return withDeadline(ask());
}

export interface LookupOptions {
  clients?: EntitlementClient[];
  /**
   * Read "no subscription" (a 404 from billing) for a user Clerk does know as
   * Free. Leave it off where a wrong Free would cut somebody back.
   */
  noSubscriptionIsFree?: boolean;
}

/**
 * Production first, then dev for a test user. The dev instance is only asked
 * when production answered that it does not know the user, never because
 * production failed. Null when neither knows them (a deleted account).
 */
export function fetchEntitlement(
  uid: string,
  rules: PlanRules,
  now: number,
  { clients, noSubscriptionIsFree = false }: LookupOptions = {},
): Promise<Entitlement | null> {
  const billingOf = async (client: EntitlementClient): Promise<unknown> => {
    try {
      return await client.billing.getUserBillingSubscription(uid);
    } catch (e) {
      if (noSubscriptionIsFree && isNotFound(e)) return { subscriptionItems: [] };
      throw e;
    }
  };
  const lookup = async (): Promise<Entitlement | null> => {
    for (const client of clients ?? configuredClients()) {
      let user;
      try {
        user = await client.users.getUser(uid);
      } catch (e) {
        if (isNotFound(e)) continue;
        throw e;
      }
      if (!hasReadableMetadata(user)) throw new Error("Clerk user has no readable public metadata");
      return readEntitlement(user, await billingOf(client), rules, now);
    }
    return null;
  };
  return withDeadline(lookup());
}
