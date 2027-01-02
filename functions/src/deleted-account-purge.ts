/**
 * Weekly: delete what deleted accounts left in BigQuery. The rules are in
 * deleted-account-purge-policy.ts. Runs on the VPS cron host (vps/src/cron.ts).
 *
 * Cost per run (dry runs 2027-01-02): listing reads 1.13 GB, the user docs of
 * every account with rows are read once. The DELETE reads the partitions from
 * the oldest row of the accounts it clears: 12 GB when that is all of them, and
 * nothing when nobody was deleted or the switch is off. At one run a week that
 * is 57 GB a month at most. The switch and the last-run document: 1 read and 1
 * write a week. Pending contact erasures: 1 read a night, and a few per account
 * that waits.
 */
import * as logger from "firebase-functions/logger";
import {
  listAccountsInBadgeViews,
  listAccountsInOnboarding,
  listAccountsInSlaDaily,
  listAccountsWithOldHistory,
  listAccountsWithOldReports,
  listAccountsWithOldSummaries,
  purgeBadgeViews,
  purgeOldCheckHistory,
  purgeOldDailySummaries,
  purgeOldReports,
  purgeOnboarding,
  purgeSlaDaily,
} from "./bigquery-retention";
import { accountHasChecks } from "./checks-repo";
import { isGoneFromClerk } from "./clerk-entitlement";
import { CONFIG } from "./config";
import { retryPendingErasures } from "./contact-erasure";
import {
  DELETED_ACCOUNT_PURGE_SWITCH_DOC,
  isDeletedAccountPurgeDay,
  readPurgeSwitch,
  runDeletedAccountPurge,
  type DeletedAccountPurgeResult,
} from "./deleted-account-purge-policy";
import { isTransactionalEmailConfigured, sendTransactionalEmail } from "./email-send";
import { firestore } from "./init";
import { getUserFieldsByIds } from "./users-repo";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Firestore caps one getAll. */
const USER_CHUNK = 300;
/** Ids in one log line. */
const LOG_CHUNK = 100;
/** Ids kept in the last-run document, which may not pass 1 MB. */
const MAX_LISTED = 5000;
const OWNER_MAIL_TO = "morten@exit1.dev";

/** What the last run found. Overwritten by the next one. Closed for clients, unlike system_settings. */
export const DELETED_ACCOUNT_PURGE_LAST_RUN_DOC = "deletedAccountPurge/lastRun";

const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);

/** The ids that have a user doc. One read per id. */
async function readExistingUserIds(userIds: string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let i = 0; i < userIds.length; i += USER_CHUNK) {
    const chunk = userIds.slice(i, i + USER_CHUNK);
    (await getUserFieldsByIds(chunk, ["tier"])).forEach((user, j) => {
      if (user) existing.add(chunk[j]);
    });
  }
  return existing;
}

/** A missing or unreadable switch is off. */
async function loadSwitch(): Promise<ReturnType<typeof readPurgeSwitch>> {
  try {
    return readPurgeSwitch((await firestore.doc(DELETED_ACCOUNT_PURGE_SWITCH_DOC).get()).data());
  } catch (error) {
    logger.error("Deleted account purge: the switch could not be read, so this run only lists", { error });
    return readPurgeSwitch(undefined);
  }
}

/** Every id goes to the log and to the last-run document before anything is deleted. */
async function announce(now: number, maxAccounts: number, found: DeletedAccountPurgeResult): Promise<void> {
  const { listOnly, skipped, goneUserIds, kept, tables } = found;
  for (let i = 0; i < goneUserIds.length; i += LOG_CHUNK) {
    logger.info("Deleted account purge: accounts that are gone", { listOnly, from: i, userIds: goneUserIds.slice(i, i + LOG_CHUNK) });
  }
  await firestore.doc(DELETED_ACCOUNT_PURGE_LAST_RUN_DOC).set({
    at: new Date(now).toISOString(),
    listOnly,
    skipped: skipped ?? null,
    maxAccounts,
    accounts: goneUserIds.length,
    goneUserIds: goneUserIds.slice(0, MAX_LISTED),
    kept: kept.slice(0, MAX_LISTED),
    tables: tables.map((t) => ({ table: t.table, accounts: t.accounts, error: t.error ?? null })),
  });
}

/** One purge run. Throws when it did not do all it had to. */
async function runPurge(now: number, { deleteEnabled, maxAccounts }: ReturnType<typeof readPurgeSwitch>): Promise<DeletedAccountPurgeResult> {
  const result = await runDeletedAccountPurge({
    now,
    deleteEnabled,
    maxAccounts,
    // Partition expiry has already dropped anything older.
    floorMs: now - (CONFIG.getMaxHistoryRetentionDays() + 31) * DAY_MS,
    tables: [
      { name: "history", listCandidates: listAccountsWithOldHistory, deleteRows: purgeOldCheckHistory },
      { name: "summaries", listCandidates: listAccountsWithOldSummaries, deleteRows: purgeOldDailySummaries },
      { name: "reports", listCandidates: listAccountsWithOldReports, deleteRows: purgeOldReports },
      { name: "sla", listCandidates: listAccountsInSlaDaily, deleteRows: purgeSlaDaily },
      { name: "badges", listCandidates: listAccountsInBadgeViews, deleteRows: purgeBadgeViews },
      { name: "onboarding", listCandidates: listAccountsInOnboarding, deleteRows: purgeOnboarding },
    ],
    readExistingUserIds,
    ownsChecks: accountHasChecks,
    isGone: (userId) => isGoneFromClerk(userId),
    announce: (found) => announce(now, maxAccounts, found),
  });

  const { listOnly, skipped, goneUserIds, kept, tables } = result;
  logger.info(listOnly ? "Deleted account purge: list only, nothing deleted" : "Deleted account purge", {
    accounts: goneUserIds.length, kept: kept.length, skipped, tables,
  });

  const problems: string[] = [];
  // A list that is too long to delete is what a list is for. Only a run that had to delete failed.
  const listIsFine = listOnly && (skipped === "over_the_cap" || skipped === "too_many_gone");
  if (skipped && !listIsFine) problems.push(`stopped, nothing deleted: ${skipped} (${goneUserIds.length} accounts, limit ${maxAccounts})`);
  const unanswered = kept.filter((k) => k.reason === "lookup_failed").length;
  if (unanswered > 0) problems.push(`${unanswered} accounts could not be looked up, their rows stay`);
  for (const t of tables) if (t.error !== undefined) problems.push(`table ${t.table}: ${t.error}`);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return result;
}

/**
 * List now, on any day, whatever the switch says. Can not delete. Started by
 * hand with vps/scripts/deleted-accounts.mjs.
 */
export async function runDeletedAccountListOnly(now: number = Date.now()): Promise<DeletedAccountPurgeResult> {
  return runPurge(now, { ...(await loadSwitch()), deleteEnabled: false });
}

/** Same path as the cost watch mail. Never throws: the failure itself has to reach the cron run. */
async function mailOwner(problems: string[]): Promise<void> {
  try {
    if (!isTransactionalEmailConfigured()) throw new Error("no email provider configured");
    await sendTransactionalEmail({
      to: OWNER_MAIL_TO,
      subject: "Account deletion: a nightly run failed",
      text: [
        "The job that clears what deleted accounts left behind did not finish.",
        "",
        ...problems.map((p) => `- ${p}`),
        "",
        "It tries again on its own: contacts every night, old check history on Sundays.",
        "Details: the log of deletedAccountPurge on the VPS, and deletedAccountPurge/lastRun in Firestore.",
      ].join("\n"),
      category: "internal",
    });
  } catch (error) {
    logger.error("Deleted account purge: the failure mail was not sent", { error });
  }
}

/**
 * The cron calls this every night. Email contacts that could not be erased are
 * tried again each time; BigQuery is done on Sundays. When either fails the
 * owner gets a mail, and this throws so the cron run is stored as failed.
 */
export async function runDeletedAccountDataPurge(now: number = Date.now()): Promise<void> {
  const problems: string[] = [];
  try {
    const { errors } = await retryPendingErasures(now);
    if (errors.length > 0) problems.push(`${errors.length} email contacts not erased: ${[...new Set(errors)].slice(0, 5).join("; ")}`);
  } catch (error) {
    problems.push(`email contacts: ${messageOf(error)}`);
  }
  if (isDeletedAccountPurgeDay(now)) {
    try {
      await runPurge(now, await loadSwitch());
    } catch (error) {
      problems.push(`BigQuery: ${messageOf(error)}`);
    }
  }
  if (problems.length === 0) return;
  await mailOwner(problems);
  throw new Error(`Deleted account purge: ${problems.join(" | ")}`);
}
