/**
 * Which rows in BigQuery belong to deleted accounts. Account deletion clears
 * Firestore at once (users.ts). Rows in BigQuery can only be deleted after they
 * left the streaming buffer, so a weekly job takes them: a row is at most about
 * 8 days older than the deletion, and three failed runs still keep it under 30.
 *
 * There is no list of deleted accounts to keep. Every run looks at who still
 * has rows, so a run that failed is made good by the next one, and accounts
 * deleted before this job existed are found too.
 *
 * Deletion cannot be undone. An account loses its rows only when all three hold:
 *   - it has no user doc,
 *   - it owns no checks,
 *   - Clerk says, for that one id, that the user does not exist.
 * No answer is never read as "deleted". Everything is matched on the exact id.
 *
 * All IO is injected; tests in __tests__/deleted-account-purge.test.ts.
 */
import type { PurgeCandidate, PurgeRequest } from "./history-retention";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKUP_CONCURRENCY = 4;

/** Below this number of gone accounts the "more than half" stop does not apply. */
const PLAUSIBLE_GONE = 10;

/** A table with a `user_id` column, and how to list and delete from it. */
export interface DeletedAccountTable {
  name: string;
  /** Accounts with rows in [floorMs, olderThanMs), with the oldest row of each. */
  listCandidates(olderThanMs: number, floorMs: number): Promise<PurgeCandidate[]>;
  deleteRows(request: PurgeRequest): Promise<number>;
}

export interface DeletedAccountPurgeDeps {
  now: number;
  /** Nothing in any table is older than this. */
  floorMs: number;
  tables: DeletedAccountTable[];
  /** The ids that have a user doc. Must throw when the docs can't be read. */
  readExistingUserIds(userIds: string[]): Promise<Set<string>>;
  ownsChecks(userId: string): Promise<boolean>;
  /** True only when Clerk answered that it does not know this id. Must throw otherwise. */
  isGone(userId: string): Promise<boolean>;
}

export interface DeletedAccountTableResult {
  table: string;
  deletedRows: number;
  accounts: number;
  error?: string;
}

export interface DeletedAccountPurgeResult {
  /** Set when the lookups looked wrong as a whole. Nothing was deleted. */
  skipped?: "no_account_has_a_user_doc" | "too_many_gone";
  goneUserIds: string[];
  /** No user doc, but not confirmed as deleted. Their rows stay. */
  kept: Array<{ userId: string; reason: "owns_checks" | "still_in_clerk" | "lookup_failed" }>;
  tables: DeletedAccountTableResult[];
}

/** Once a week, on Sunday (UTC). */
export const isDeletedAccountPurgeDay = (now: number): boolean => new Date(now).getUTCDay() === 0;

/**
 * Rows from before this moment may go: the start of yesterday, UTC. Newer ones
 * can still be in the streaming buffer, where BigQuery refuses a DELETE. They
 * go the week after.
 */
export const deletedAccountCeilingMs = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;

const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);

/**
 * One run. Throws before anything is deleted when no table could be listed or
 * the user docs can't be read. A table that fails on its own is reported and
 * does not stop the others.
 */
export async function runDeletedAccountPurge(deps: DeletedAccountPurgeDeps): Promise<DeletedAccountPurgeResult> {
  const ceilingMs = deletedAccountCeilingMs(deps.now);
  const lists = await Promise.all(deps.tables.map(async (table) => {
    try {
      const rows = await table.listCandidates(ceilingMs, deps.floorMs);
      return { table, oldest: new Map(rows.filter((r) => r.userId).map((r) => [r.userId, r.oldestMs])), error: undefined };
    } catch (error) {
      return { table, oldest: new Map<string, number>(), error: messageOf(error) };
    }
  }));
  if (lists.length > 0 && lists.every((l) => l.error !== undefined)) {
    throw new Error(`No table could be listed: ${lists.map((l) => `${l.table.name}: ${l.error}`).join("; ")}`);
  }

  const failedLists = lists.filter((l) => l.error !== undefined)
    .map((l) => ({ table: l.table.name, deletedRows: 0, accounts: 0, error: l.error }));
  const candidates = [...new Set(lists.flatMap((l) => [...l.oldest.keys()]))];
  if (candidates.length === 0) return { goneUserIds: [], kept: [], tables: failedLists };

  const existing = await deps.readExistingUserIds(candidates);
  // Live customers always have rows. None with a user doc means we read the wrong place.
  if (!candidates.some((id) => existing.has(id))) {
    return { skipped: "no_account_has_a_user_doc", goneUserIds: [], kept: [], tables: failedLists };
  }

  const gone: string[] = [];
  const kept: DeletedAccountPurgeResult["kept"] = [];
  const queue = candidates.filter((id) => !existing.has(id));
  const worker = async () => {
    for (let userId = queue.shift(); userId !== undefined; userId = queue.shift()) {
      try {
        if (await deps.ownsChecks(userId)) kept.push({ userId, reason: "owns_checks" });
        else if (await deps.isGone(userId) === true) gone.push(userId);
        else kept.push({ userId, reason: "still_in_clerk" });
      } catch {
        kept.push({ userId, reason: "lookup_failed" });
      }
    }
  };
  await Promise.all(Array.from({ length: LOOKUP_CONCURRENCY }, worker));

  if (gone.length > PLAUSIBLE_GONE && gone.length > candidates.length / 2) {
    return { skipped: "too_many_gone", goneUserIds: gone, kept, tables: failedLists };
  }

  const tables: DeletedAccountTableResult[] = [];
  for (const { table, oldest, error } of lists) {
    if (error !== undefined) {
      tables.push({ table: table.name, deletedRows: 0, accounts: 0, error });
      continue;
    }
    const userIds = gone.filter((id) => oldest.has(id));
    if (userIds.length === 0) continue;
    try {
      const deletedRows = await table.deleteRows({
        // The oldest row of these accounts, so the DELETE reads no older partitions.
        floorMs: Math.min(...userIds.map((id) => oldest.get(id)!)),
        // The tier is only a label here: the cutoff is what counts.
        groups: [{ tier: "free", cutoffMs: ceilingMs, userIds }],
      });
      tables.push({ table: table.name, deletedRows, accounts: userIds.length });
    } catch (e) {
      tables.push({ table: table.name, deletedRows: 0, accounts: userIds.length, error: messageOf(e) });
    }
  }
  return { goneUserIds: gone, kept, tables };
}
