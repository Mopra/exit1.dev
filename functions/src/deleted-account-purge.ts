/**
 * Weekly: delete what deleted accounts left in BigQuery. The rules are in
 * deleted-account-purge-policy.ts. Runs on the VPS cron host (vps/src/cron.ts).
 *
 * Cost per run (dry runs 2027-01-02): listing reads 1.13 GB, the user docs of
 * every account with rows are read once. The DELETE reads the partitions from
 * the oldest row of the accounts it clears: 12 GB when that is all of them, and
 * nothing when nobody was deleted. At one run a week that is 57 GB a month at most.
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
import { isDeletedAccountPurgeDay, runDeletedAccountPurge } from "./deleted-account-purge-policy";
import { getUserFieldsByIds } from "./users-repo";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Firestore caps one getAll. */
const USER_CHUNK = 300;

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

/** The cron calls this every night; it works on Sundays only. Throws when the run did not finish. */
export async function runDeletedAccountDataPurge(now: number = Date.now()): Promise<void> {
  if (!isDeletedAccountPurgeDay(now)) return;

  const result = await runDeletedAccountPurge({
    now,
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
    isGone: isGoneFromClerk,
  });

  const { skipped, goneUserIds, kept, tables } = result;
  if (kept.length > 0) {
    logger.warn("Deleted account purge kept accounts it could not confirm", { accounts: kept.length, sample: kept.slice(0, 10) });
  }
  logger.info("Deleted account purge", { accounts: goneUserIds.length, tables });
  if (skipped) throw new Error(`Deleted account purge skipped, nothing deleted: ${skipped} (${goneUserIds.length} accounts)`);
  const failed = tables.filter((t) => t.error !== undefined);
  if (failed.length > 0) {
    throw new Error(`Deleted account purge failed for ${failed.map((t) => `${t.table}: ${t.error}`).join("; ")}`);
  }
}
