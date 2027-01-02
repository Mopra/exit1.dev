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
 * A run only lists unless `deleteEnabled` is true. It deletes nothing when
 * Clerk does not know several accounts that do have a user doc (wrong key),
 * when more than half of all accounts look gone, or when more are gone than
 * `maxAccounts`. What it found is handed to `announce` before the first delete.
 *
 * All IO is injected; tests in __tests__/deleted-account-purge.test.ts.
 */
import type { PurgeCandidate, PurgeRequest } from "./history-retention";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Clerk has to know this many accounts with a user doc, or its answers are not used. */
const CLERK_MUST_KNOW = 3;
/** Accounts asked about to find those. A user doc can outlive its account. */
const CLERK_PROBES = 20;

/** Below this number of gone accounts the "more than half" stop does not apply. */
const PLAUSIBLE_GONE = 10;

/** Accounts one run may clear, unless the switch document says otherwise. */
export const DEFAULT_MAX_ACCOUNTS = 50;
/** No setting goes above this. */
const HARD_MAX_ACCOUNTS = 500;

/**
 * The switch document. Deleting is on only for exactly `enabled: true`. The
 * owner may set `maxAccounts` after reading a list, for example for the first run.
 */
export const DELETED_ACCOUNT_PURGE_SWITCH_DOC = "system_settings/deleted_account_purge";

export function readPurgeSwitch(data: unknown): { deleteEnabled: boolean; maxAccounts: number } {
  const { enabled, maxAccounts } = (data ?? {}) as { enabled?: unknown; maxAccounts?: unknown };
  const valid = typeof maxAccounts === "number" && Number.isInteger(maxAccounts) && maxAccounts > 0;
  return {
    deleteEnabled: enabled === true,
    maxAccounts: valid ? Math.min(maxAccounts, HARD_MAX_ACCOUNTS) : DEFAULT_MAX_ACCOUNTS,
  };
}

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
  /** False: list only. */
  deleteEnabled: boolean;
  maxAccounts: number;
  /** Gets everything the run found, before the first delete. Nothing is deleted when it throws. */
  announce(found: DeletedAccountPurgeResult): Promise<void>;
}

export type DeletedAccountPurgeSkip =
  | "no_account_has_a_user_doc"
  | "clerk_does_not_know_our_users"
  | "too_many_gone"
  | "over_the_cap";

export interface DeletedAccountTableResult {
  table: string;
  deletedRows: number;
  /** Deleted accounts with rows in this table. */
  accounts: number;
  error?: string;
}

export interface DeletedAccountPurgeResult {
  /** True when this run was not allowed to delete. */
  listOnly: boolean;
  /** Why a run that deletes must not do so with what was found. Nothing was deleted. */
  skipped?: DeletedAccountPurgeSkip;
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

  const listOnly = deps.deleteEnabled !== true;
  const nothingFound = async (skipped?: DeletedAccountPurgeSkip): Promise<DeletedAccountPurgeResult> => {
    const result = { listOnly, ...(skipped ? { skipped } : {}), goneUserIds: [], kept: [], tables: failedLists };
    await deps.announce(result);
    return result;
  };
  const failedLists = lists.filter((l) => l.error !== undefined)
    .map((l) => ({ table: l.table.name, deletedRows: 0, accounts: 0, error: l.error }));
  const candidates = [...new Set(lists.flatMap((l) => [...l.oldest.keys()]))];
  if (candidates.length === 0) return nothingFound();

  const existing = await deps.readExistingUserIds(candidates);
  // Live customers always have rows. None with a user doc means we read the wrong place.
  const withDoc = candidates.filter((id) => existing.has(id));
  if (withDoc.length === 0) return nothingFound("no_account_has_a_user_doc");
  if (!(await clerkKnowsOurUsers(withDoc, deps.isGone))) return nothingFound("clerk_does_not_know_our_users");

  const gone: string[] = [];
  const kept: DeletedAccountPurgeResult["kept"] = [];
  // One at a time: the dev instance allows only 10 questions a second.
  for (const userId of candidates.filter((id) => !existing.has(id))) {
    try {
      if (await deps.ownsChecks(userId)) kept.push({ userId, reason: "owns_checks" });
      else if (await deps.isGone(userId) === true) gone.push(userId);
      else kept.push({ userId, reason: "still_in_clerk" });
    } catch {
      kept.push({ userId, reason: "lookup_failed" });
    }
  }

  const skipped: DeletedAccountPurgeSkip | undefined =
    gone.length > PLAUSIBLE_GONE && gone.length > candidates.length / 2 ? "too_many_gone"
      : gone.length > deps.maxAccounts ? "over_the_cap"
        : undefined;
  const work = lists.map(({ table, oldest, error }) => ({ table, oldest, error, userIds: gone.filter((id) => oldest.has(id)) }))
    .filter((w) => w.error !== undefined || w.userIds.length > 0);
  const found: DeletedAccountPurgeResult = {
    listOnly,
    ...(skipped ? { skipped } : {}),
    goneUserIds: gone,
    kept,
    tables: work.map((w) => ({
      table: w.table.name, deletedRows: 0, accounts: w.userIds.length, ...(w.error !== undefined ? { error: w.error } : {}),
    })),
  };
  await deps.announce(found);
  if (listOnly || skipped || gone.length === 0) return found;

  const tables: DeletedAccountTableResult[] = [];
  for (const { table, oldest, error, userIds } of work) {
    if (error !== undefined) {
      tables.push({ table: table.name, deletedRows: 0, accounts: 0, error });
      continue;
    }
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
  return { ...found, tables };
}

/**
 * A key of the wrong Clerk instance is answered with "no such user" for
 * everybody. So Clerk first has to know several accounts that we know exist.
 */
async function clerkKnowsOurUsers(userIds: string[], isGone: DeletedAccountPurgeDeps["isGone"]): Promise<boolean> {
  let known = 0;
  for (const userId of userIds.slice(0, CLERK_PROBES)) {
    try {
      if (await isGone(userId) === false) known++;
    } catch {
      // No answer is not a yes.
    }
    if (known >= CLERK_MUST_KNOW) return true;
  }
  return false;
}
