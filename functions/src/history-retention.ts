/**
 * Which check history the nightly purge may delete.
 *
 * Deletion cannot be undone, so the rule is an allow list. An account loses rows
 * only when tonight's lookups positively say how long its plan keeps them:
 *   - the user doc has a tier we know, and
 *   - Clerk answers for that account.
 * When the two differ, the longer retention wins. Anything else (no answer, an
 * unknown tier or plan, a missing doc) keeps the account's rows and is reported.
 *
 * Why the user doc is not enough: a failed Clerk lookup is cached there as
 * 'free' (fetchTierFromClerk in init.ts), and lifetime grants live in Clerk
 * metadata and fire no webhook, so the cached tier can understate the plan.
 *
 * Days come from TIER_LIMITS, never from here. All IO is injected, so the whole
 * run is tested in __tests__/history-retention.test.ts.
 */
import { CONFIG, TIER_LIMITS, type Tier } from "./config";
import { normalizeTierValue } from "./sms-tier";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLERK_LOOKUP_CONCURRENCY = 4;

/** An account with rows older than the shortest retention. */
export interface PurgeCandidate {
  userId: string;
  oldestMs: number;
}

/** What Clerk's user list says. An account missing from the map does not exist in Clerk. */
export interface ClerkAccount {
  /** Lifetime or admin grant in public metadata: full Pro entitlements. */
  hasProGrant: boolean;
}

export interface PurgeGroup {
  tier: Tier;
  cutoffMs: number;
  userIds: string[];
}

export interface PurgeRequest {
  /** Oldest row any group may lose. Bounds the partitions the DELETE reads. */
  floorMs: number;
  groups: PurgeGroup[];
}

export type KeepReason =
  | "unknown_tier"
  | "no_user_doc"
  | "not_in_clerk"
  | "clerk_lookup_failed"
  | "unknown_plan";

export interface PurgeDeps {
  now: number;
  /** Clerk plan slug to tier. A slug missing here keeps the account's rows. */
  planTiers: Readonly<Record<string, Tier>>;
  listCandidates(olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]>;
  /** Raw `tier` per user doc. A user without a doc is absent from the map. */
  readStoredTiers(userIds: string[]): Promise<Map<string, unknown>>;
  /** Must throw when Clerk does not answer; an absent account means "does not exist". */
  readClerkAccounts(userIds: string[]): Promise<Map<string, ClerkAccount>>;
  /** Must throw when Clerk does not answer. */
  fetchActivePlanKeys(userId: string): Promise<string[]>;
  /** True only when Clerk says 404 for this one user. Must throw on any other failure. */
  isMissingInClerk(userId: string): Promise<boolean>;
  ownsChecks(userId: string): Promise<boolean>;
  deleteRows(request: PurgeRequest): Promise<number>;
}

export type PurgeOutcome =
  | { status: "skipped"; reason: "no_paid_accounts" }
  | {
      status: "done";
      deletedRows: number;
      request: PurgeRequest | null;
      kept: Array<{ userId: string; reason: KeepReason }>;
    };

/** A stored tier as a TIER_LIMITS key (legacy names mapped), or null when we do not know it. */
export function resolveRetentionTier(value: unknown): Tier | null {
  const mapped = normalizeTierValue(value) ?? value;
  return typeof mapped === "string" && Object.hasOwn(TIER_LIMITS, mapped) ? (mapped as Tier) : null;
}

const cutoffFor = (tier: Tier, now: number): number =>
  now - CONFIG.getHistoryRetentionDaysForTier(tier) * DAY_MS;

const longerRetention = (a: Tier, b: Tier): Tier =>
  CONFIG.getHistoryRetentionDaysForTier(b) > CONFIG.getHistoryRetentionDaysForTier(a) ? b : a;

type Verdict = { tier: Tier } | { keep: KeepReason };

async function judgeAccount(
  userId: string,
  stored: Map<string, unknown>,
  clerk: Map<string, ClerkAccount>,
  deps: PurgeDeps,
): Promise<Verdict> {
  const account = clerk.get(userId);

  if (!stored.has(userId)) {
    // Account deletion removes the user doc, the checks and the Clerk user, and
    // leaves the history to this purge. Only when all three are gone, the last
    // one confirmed by a lookup of that user, is the account known to be
    // deleted; its rows then go at the Free cutoff.
    if (account || (await deps.ownsChecks(userId))) return { keep: "no_user_doc" };
    try {
      return (await deps.isMissingInClerk(userId)) ? { tier: "free" } : { keep: "no_user_doc" };
    } catch {
      return { keep: "clerk_lookup_failed" };
    }
  }

  const storedTier = resolveRetentionTier(stored.get(userId));
  if (!storedTier) return { keep: "unknown_tier" };
  if (!account) return { keep: "not_in_clerk" };
  if (account.hasProGrant) return { tier: longerRetention(storedTier, "pro") };

  let planKeys: string[];
  try {
    planKeys = await deps.fetchActivePlanKeys(userId);
  } catch {
    return { keep: "clerk_lookup_failed" };
  }
  // One unmapped slug is enough to keep the rows, whatever else is active.
  if (planKeys.some((key) => !Object.hasOwn(deps.planTiers, key))) return { keep: "unknown_plan" };
  return { tier: planKeys.map((key) => deps.planTiers[key]).reduce(longerRetention, storedTier) };
}

/**
 * Every active plan slug on a Clerk billing subscription. Throws when the answer
 * is not one we can read, so a changed response shape never passes for "no plan".
 */
export function activePlanKeys(subscription: unknown): string[] {
  const items = (subscription as { subscriptionItems?: unknown } | null | undefined)?.subscriptionItems;
  if (!Array.isArray(items)) throw new Error("Clerk subscription has no item list");
  const active = (items as Array<{ status?: unknown; plan?: { slug?: unknown } | null }>).filter((item) =>
    ["active", "upcoming", "past_due"].includes(String(item?.status).toLowerCase()));
  return active.map((item) => {
    const slug = typeof item.plan?.slug === "string" ? item.plan.slug.trim() : "";
    if (!slug) throw new Error("Active Clerk subscription item has no plan slug");
    return slug;
  });
}

/** A Clerk API error that says the user does not exist. */
export const isClerkNotFound = (error: unknown): boolean =>
  (error as { status?: unknown } | null | undefined)?.status === 404;

/**
 * One purge run. Throws when the candidate list, the user docs or the Clerk user
 * list cannot be read, before anything is deleted.
 */
export async function runHistoryPurge(deps: PurgeDeps): Promise<PurgeOutcome> {
  const { now } = deps;
  const tiers = Object.keys(TIER_LIMITS) as Tier[];
  const newestCutoff = Math.max(...tiers.map((t) => cutoffFor(t, now)));
  // Partition expiry has already dropped anything older than this.
  const scanFloor = now - (CONFIG.getMaxHistoryRetentionDays() + 31) * DAY_MS;

  const candidates = await deps.listCandidates(newestCutoff, scanFloor);
  if (candidates.length === 0) return { status: "done", deletedRows: 0, request: null, kept: [] };

  const stored = await deps.readStoredTiers(candidates.map((c) => c.userId));

  // Paid accounts keep rows past the shortest retention, so some always show up
  // here. None at all means the tier data is wrong, not that everyone left.
  const isPaid = (c: PurgeCandidate) => {
    const tier = resolveRetentionTier(stored.get(c.userId));
    return tier !== null && tier !== "free";
  };
  if (!candidates.some(isPaid)) return { status: "skipped", reason: "no_paid_accounts" };

  // Lookups can only lengthen retention, so an account with nothing past its
  // stored tier's cutoff needs none. Unknown tiers go through, to be reported.
  const due = candidates.filter((c) => {
    const tier = resolveRetentionTier(stored.get(c.userId));
    return tier === null || c.oldestMs < cutoffFor(tier, now);
  });
  if (due.length === 0) return { status: "done", deletedRows: 0, request: null, kept: [] };

  const clerk = await deps.readClerkAccounts(due.map((c) => c.userId));

  const kept: Array<{ userId: string; reason: KeepReason }> = [];
  const byTier = new Map<Tier, string[]>();
  let floorMs = Infinity;
  const queue = [...due];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const verdict = await judgeAccount(c.userId, stored, clerk, deps);
      if ("keep" in verdict) {
        kept.push({ userId: c.userId, reason: verdict.keep });
      } else if (c.oldestMs < cutoffFor(verdict.tier, now)) {
        byTier.set(verdict.tier, [...(byTier.get(verdict.tier) ?? []), c.userId]);
        floorMs = Math.min(floorMs, c.oldestMs);
      }
    }
  };
  await Promise.all(Array.from({ length: CLERK_LOOKUP_CONCURRENCY }, worker));

  if (byTier.size === 0) return { status: "done", deletedRows: 0, request: null, kept };
  const request: PurgeRequest = {
    floorMs,
    groups: [...byTier].map(([tier, userIds]) => ({ tier, cutoffMs: cutoffFor(tier, now), userIds })),
  };
  return { status: "done", deletedRows: await deps.deleteRows(request), request, kept };
}

/**
 * One DELETE for every tier, so the partitions are read once. Each tier is one
 * array parameter: 600 accounts are about 20 KB of a 10 MB request limit.
 */
export function buildPurgeStatement(
  table: string,
  request: PurgeRequest,
): { query: string; params: Record<string, Date | string[]> } {
  const { groups, floorMs } = request;
  if (groups.length === 0 || groups.some((g) => g.userIds.length === 0)) {
    throw new Error("History purge needs at least one account per group");
  }
  const params: Record<string, Date | string[]> = {
    floor: new Date(floorMs),
    newestCutoff: new Date(Math.max(...groups.map((g) => g.cutoffMs))),
  };
  const clauses = groups.map((g, i) => {
    params[`cutoff${i}`] = new Date(g.cutoffMs);
    params[`users${i}`] = g.userIds;
    return `(timestamp < @cutoff${i} AND user_id IN UNNEST(@users${i}))`;
  });
  const query = `
    DELETE FROM \`${table}\`
    WHERE timestamp >= @floor
      AND timestamp < @newestCutoff
      AND (${clauses.join("\n        OR ")})
  `;
  return { query, params };
}
