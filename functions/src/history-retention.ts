/**
 * Which check history the nightly purge may delete, from the raw history, the
 * daily summaries and the daily report facts. An account is judged once and the verdict holds for
 * every table; the tables are listed and deleted from independently.
 *
 * Deletion cannot be undone, so the rule is an allow list. An account loses rows
 * only when tonight's lookups positively say how long its plan keeps them:
 *   - the user doc has a tier we know, and
 *   - Clerk answers for that account.
 * When the two differ, the longer retention wins. Anything else (no answer, an
 * unknown tier or plan, a missing doc) keeps the account's rows and is reported.
 * So does a hold on plan enforcement (plan-hold-policy.ts): while it runs the
 * account loses nothing, whatever its plan says. That includes a hold we can't read.
 *
 * Why the user doc is not enough: a failed Clerk lookup is cached there as
 * 'free' (fetchTierFromClerk in init.ts), and lifetime grants live in Clerk
 * metadata and fire no webhook, so the cached tier can understate the plan.
 *
 * Days come from TIER_LIMITS, never from here. All IO is injected, so the whole
 * run is tested in __tests__/history-retention.test.ts.
 */
import { CONFIG, TIER_LIMITS, type Tier } from "./config";
import { planHoldUntil } from "./plan-hold-policy";
import { normalizeTierValue } from "./sms-tier";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLERK_LOOKUP_CONCURRENCY = 4;

/** An account with rows older than the shortest retention in one table. */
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

export type PurgeTableName = "history" | "summaries" | "reports";

/** One table the purge works on. */
export interface PurgeTable {
  name: PurgeTableName;
  /**
   * The table holds one row per UTC day. The day a cutoff falls in is kept whole:
   * status pages and /stats still show it (today and 60 days back on Free).
   */
  wholeDays: boolean;
  /** Days kept on top of the plan's. Leave out for none. */
  extraDays?: number;
  listCandidates(olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]>;
  deleteRows(request: PurgeRequest): Promise<number>;
}

/**
 * check_report_daily keeps one day more than the plan. The Reports page shows a
 * plan's full number of local days, and in some time zones the oldest of them
 * begins in the UTC day before the cutoff.
 */
export const REPORT_PURGE_EXTRA_DAYS = 1;

export interface PurgeRequest {
  /** Oldest row any group may lose. Bounds the partitions the DELETE reads. */
  floorMs: number;
  groups: PurgeGroup[];
}

export type KeepReason =
  | "on_hold"
  | "unknown_tier"
  | "no_user_doc"
  | "not_in_clerk"
  | "clerk_lookup_failed"
  | "unknown_plan";

/** The raw user doc fields the purge judges by: `tier` and the hold (PLAN_HOLD_FIELD). */
export type StoredUser = Readonly<Record<string, unknown>>;

export interface PurgeDeps {
  now: number;
  /** Clerk plan slug to tier. A slug missing here keeps the account's rows. */
  planTiers: Readonly<Record<string, Tier>>;
  tables: PurgeTable[];
  /** A user without a doc is absent from the map. Must throw when the docs can't be read. */
  readStoredUsers(userIds: string[]): Promise<Map<string, StoredUser>>;
  /** Must throw when Clerk does not answer; an absent account means "does not exist". */
  readClerkAccounts(userIds: string[]): Promise<Map<string, ClerkAccount>>;
  /** Must throw when Clerk does not answer. */
  fetchActivePlanKeys(userId: string): Promise<string[]>;
  /** True only when Clerk says 404 for this one user. Must throw on any other failure. */
  isMissingInClerk(userId: string): Promise<boolean>;
  ownsChecks(userId: string): Promise<boolean>;
}

/** What happened to one table. `error` set: it was not read, or its delete failed. */
export interface PurgeTableResult {
  table: PurgeTableName;
  deletedRows: number;
  request: PurgeRequest | null;
  error?: string;
}

export type PurgeOutcome =
  | { status: "skipped"; reason: "no_paid_accounts" }
  | {
      status: "done";
      tables: PurgeTableResult[];
      kept: Array<{ userId: string; reason: KeepReason }>;
    };

/** A stored tier as a TIER_LIMITS key (legacy names mapped), or null when we do not know it. */
export function resolveRetentionTier(value: unknown): Tier | null {
  const mapped = normalizeTierValue(value) ?? value;
  return typeof mapped === "string" && Object.hasOwn(TIER_LIMITS, mapped) ? (mapped as Tier) : null;
}

/** Rows from before this moment are past the plan. */
const cutoffFor = (tier: Tier, now: number, table: Pick<PurgeTable, "wholeDays" | "extraDays">): number => {
  const cutoff = now - (CONFIG.getHistoryRetentionDaysForTier(tier) + (table.extraDays ?? 0)) * DAY_MS;
  return table.wholeDays ? Math.floor(cutoff / DAY_MS) * DAY_MS : cutoff;
};

const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);

/**
 * The oldest moment an account may read from a table that keeps every account's
 * rows for the longest plan (check_daily_summaries, check_sla_daily). A failed
 * plan lookup answers 'free' as a guess, so it must not hide what a paid plan
 * is sold: it gets the longest plan's limit.
 */
export function planHistoryFloorMs(lookup: { tier: Tier; failedOpen: boolean }, now: number): number {
  return now - (lookup.failedOpen
    ? CONFIG.getMaxHistoryRetentionDays()
    : CONFIG.getHistoryRetentionDaysForTier(lookup.tier)) * DAY_MS;
}

const longerRetention = (a: Tier, b: Tier): Tier =>
  CONFIG.getHistoryRetentionDaysForTier(b) > CONFIG.getHistoryRetentionDaysForTier(a) ? b : a;

type Verdict = { tier: Tier } | { keep: KeepReason };

async function judgeAccount(
  userId: string,
  stored: Map<string, StoredUser>,
  clerk: Map<string, ClerkAccount>,
  deps: PurgeDeps,
): Promise<Verdict> {
  const account = clerk.get(userId);
  const user = stored.get(userId);

  if (!user) {
    // Account deletion removes the user doc, the checks and the Clerk user, and
    // leaves the history to this purge. Only when all three are gone, the last
    // one confirmed by a lookup of that user, is the account known to be
    // deleted; its rows then go at the Free cutoff. The weekly
    // purge in deleted-account-purge-policy.ts takes the rest of them.
    if (account || (await deps.ownsChecks(userId))) return { keep: "no_user_doc" };
    try {
      return (await deps.isMissingInClerk(userId)) ? { tier: "free" } : { keep: "no_user_doc" };
    } catch {
      return { keep: "clerk_lookup_failed" };
    }
  }

  if (deps.now < planHoldUntil(user)) return { keep: "on_hold" };

  const storedTier = resolveRetentionTier(user.tier);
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
 * One purge run. Throws when no table can be listed, or when the user docs or the
 * Clerk user list cannot be read, before anything is deleted. A table that fails
 * on its own is reported in its result and does not stop the others.
 */
export async function runHistoryPurge(deps: PurgeDeps): Promise<PurgeOutcome> {
  const { now } = deps;
  const tiers = Object.keys(TIER_LIMITS) as Tier[];
  // Partition expiry has already dropped anything older than this.
  const scanFloor = now - (CONFIG.getMaxHistoryRetentionDays() + 31) * DAY_MS;

  const lists = await Promise.all(deps.tables.map(async (table) => {
    try {
      const rows = await table.listCandidates(Math.max(...tiers.map((t) => cutoffFor(t, now, table))), scanFloor);
      return { table, oldest: new Map(rows.map((c) => [c.userId, c.oldestMs])), error: undefined };
    } catch (error) {
      return { table, oldest: new Map<string, number>(), error: messageOf(error) };
    }
  }));
  if (lists.every((l) => l.error !== undefined)) {
    throw new Error(`No table could be listed: ${lists.map((l) => `${l.table.name}: ${l.error}`).join("; ")}`);
  }

  // Deletes what the verdicts allow, table by table.
  const finish = async (verdicts: Map<string, Tier>): Promise<PurgeTableResult[]> => {
    const results: PurgeTableResult[] = [];
    for (const { table, oldest, error } of lists) {
      if (error !== undefined) {
        results.push({ table: table.name, deletedRows: 0, request: null, error });
        continue;
      }
      const request = planTablePurge(table, oldest, verdicts, now);
      try {
        results.push({ table: table.name, deletedRows: request ? await table.deleteRows(request) : 0, request });
      } catch (e) {
        results.push({ table: table.name, deletedRows: 0, request, error: messageOf(e) });
      }
    }
    return results;
  };

  const candidates = [...new Set(lists.flatMap((l) => [...l.oldest.keys()]))];
  if (candidates.length === 0) return { status: "done", tables: await finish(new Map()), kept: [] };

  const stored = await deps.readStoredUsers(candidates);

  // Paid accounts keep rows past the shortest retention, so some always show up
  // here. None at all means the tier data is wrong, not that everyone left.
  const isPaid = (userId: string) => {
    const tier = resolveRetentionTier(stored.get(userId)?.tier);
    return tier !== null && tier !== "free";
  };
  if (!candidates.some(isPaid)) return { status: "skipped", reason: "no_paid_accounts" };

  // Lookups can only lengthen retention, so an account with nothing past its
  // stored tier's cutoff in any table needs none. Unknown tiers go through, to
  // be reported.
  const due = candidates.filter((userId) => {
    const tier = resolveRetentionTier(stored.get(userId)?.tier);
    return tier === null || lists.some((l) => (l.oldest.get(userId) ?? Infinity) < cutoffFor(tier, now, l.table));
  });
  if (due.length === 0) return { status: "done", tables: await finish(new Map()), kept: [] };

  const clerk = await deps.readClerkAccounts(due);

  const kept: Array<{ userId: string; reason: KeepReason }> = [];
  const verdicts = new Map<string, Tier>();
  const queue = [...due];
  const worker = async () => {
    for (let userId = queue.shift(); userId !== undefined; userId = queue.shift()) {
      const verdict = await judgeAccount(userId, stored, clerk, deps);
      if ("keep" in verdict) kept.push({ userId, reason: verdict.keep });
      else verdicts.set(userId, verdict.tier);
    }
  };
  await Promise.all(Array.from({ length: CLERK_LOOKUP_CONCURRENCY }, worker));

  return { status: "done", tables: await finish(verdicts), kept };
}

/** The rows of one table that are past their account's verdict. Accounts without a verdict lose nothing. */
function planTablePurge(
  table: PurgeTable,
  oldest: Map<string, number>,
  verdicts: Map<string, Tier>,
  now: number,
): PurgeRequest | null {
  const byTier = new Map<Tier, string[]>();
  let floorMs = Infinity;
  for (const [userId, oldestMs] of oldest) {
    const tier = verdicts.get(userId);
    if (tier === undefined || oldestMs >= cutoffFor(tier, now, table)) continue;
    byTier.set(tier, [...(byTier.get(tier) ?? []), userId]);
    floorMs = Math.min(floorMs, oldestMs);
  }
  if (byTier.size === 0) return null;
  return {
    floorMs,
    groups: [...byTier].map(([tier, userIds]) => ({ tier, cutoffMs: cutoffFor(tier, now, table), userIds })),
  };
}

/**
 * One DELETE for every tier, so the partitions are read once. Each tier is one
 * array parameter: 600 accounts are about 20 KB of a 10 MB request limit.
 * `column` is what the table is partitioned by: a TIMESTAMP or a DATE.
 */
export function buildPurgeStatement(
  table: string,
  request: PurgeRequest,
  column: "timestamp" | "day" = "timestamp",
): { query: string; params: Record<string, Date | string[]> } {
  const { groups, floorMs } = request;
  if (groups.length === 0 || groups.some((g) => g.userIds.length === 0)) {
    throw new Error("History purge needs at least one account per group");
  }
  const at = (param: string) => (column === "day" ? `DATE(@${param})` : `@${param}`);
  const params: Record<string, Date | string[]> = {
    floor: new Date(floorMs),
    newestCutoff: new Date(Math.max(...groups.map((g) => g.cutoffMs))),
  };
  const clauses = groups.map((g, i) => {
    params[`cutoff${i}`] = new Date(g.cutoffMs);
    params[`users${i}`] = g.userIds;
    return `(${column} < ${at(`cutoff${i}`)} AND user_id IN UNNEST(@users${i}))`;
  });
  const query = `
    DELETE FROM \`${table}\`
    WHERE ${column} >= ${at("floor")}
      AND ${column} < ${at("newestCutoff")}
      AND (${clauses.join("\n        OR ")})
  `;
  return { query, params };
}
