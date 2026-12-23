// ============================================================================
// SHARED CHECKS: what a view-only guest can read (rules in folder-access.ts)
//
// Two read-only callables, and the only code that serves teamFolderMembers:
//   listSharedChecks       the checks in the folders shared with the caller
//   getSharedCheckHistory  7 days of history for one of them, by the hour
//
// Both load the grant and ask Clerk for the owner's plan on every call. No
// cache: a removal, a cancelled plan or a check moving out of the folder counts
// from the next request.
//
// The caller is always request.auth.uid. An accountId in the payload is ignored.
//
// A guest never sees a check id, only a ref made for them (shared-check-ref.ts):
// the id alone opens the public badge, also after the guest was removed.
//
// The use cases take their reads as `deps`, so the tests run the same code
// against plain data.
// ============================================================================

import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestore, fetchTierFromClerkStrict } from "./init";
import { CONFIG } from "./config";
import { CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD } from "./env";
import { createBigQuery } from "./bigquery-client";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import { FixedWindowRateLimiter } from "./rate-limit";
import { compareByOrder, folderRange } from "./public-api-folder";
import { openCheckRef, sealCheckRef, type SharedCheckTarget } from "./shared-check-ref";
import { membershipId } from "./team-access";
import {
  FOLDER_MEMBERS_COLLECTION,
  SHARED_CHECK_SOURCE_FIELDS,
  folderIsGranted,
  grantedFolders,
  sharedHistoryStart,
  toSharedCheck,
  toSharedHistoryHour,
  type FolderMemberDoc,
  type SharedCheck,
  type SharedHistoryHour,
} from "./folder-access";

type Doc = Record<string, unknown>;

export interface SharedChecksDeps {
  /** Every grant held by this person. */
  loadGrants(memberUid: string): Promise<Doc[]>;
  loadGrant(ownerUid: string, memberUid: string): Promise<Doc | null>;
  /** Does the owner's plan include team members right now? Throws when that can't be answered. */
  ownerHasTeamPlan(ownerUid: string): Promise<boolean>;
  /** The owner's checks in this folder range. May return neighbours: callers filter. */
  loadChecksInFolder(ownerUid: string, folder: string): Promise<Array<{ id: string; data: Doc }>>;
  /** At least userId and folder. */
  loadCheck(checkId: string): Promise<Doc | null>;
  sealRef(guestUid: string, target: SharedCheckTarget): string;
  openRef(guestUid: string, ref: unknown): SharedCheckTarget | null;
  loadHistory(ownerUid: string, checkId: string, startMs: number, endMs: number): Promise<Doc[]>;
}

export interface SharedAccount {
  accountId: string;
  ownerName: string | null;
  /** 'paused': the owner's plan has no team members. 'unavailable': we could not check it. Both show no checks. */
  state: "active" | "paused" | "unavailable";
  folders: string[];
  checks: SharedCheck[];
}

/** One message for "no such check" and "not yours to see", so an id can't be tested. */
const notFound = () => new HttpsError("not-found", "Check not found");

export async function readSharedAccounts(deps: SharedChecksDeps, uid: string): Promise<SharedAccount[]> {
  const grants = await deps.loadGrants(uid);

  const accounts = await Promise.all(grants.map(async (grant): Promise<SharedAccount | null> => {
    const { ownerUid, ownerName, ownerEmail } = grant as Partial<FolderMemberDoc>;
    if (typeof ownerUid !== "string" || !ownerUid) return null;
    const folders = grantedFolders(grant, ownerUid, uid);
    const base = { accountId: ownerUid, ownerName: ownerName || ownerEmail || null };
    if (folders.length === 0) return { ...base, state: "active", folders: [], checks: [] };

    try {
      if (!(await deps.ownerHasTeamPlan(ownerUid))) return { ...base, state: "paused", folders: [], checks: [] };
    } catch (error) {
      logger.warn("Shared checks: owner plan lookup failed, showing nothing", { ownerUid, error });
      return { ...base, state: "unavailable", folders: [], checks: [] };
    }

    const found = new Map<string, Doc>();
    for (const docs of await Promise.all(folders.map((f) => deps.loadChecksInFolder(ownerUid, f)))) {
      for (const { id, data } of docs) {
        if (data.userId === ownerUid && folderIsGranted(folders, data.folder)) found.set(id, data);
      }
    }
    const checks = [...found]
      .map(([id, data]) => ({ id, data, orderIndex: typeof data.orderIndex === "number" ? data.orderIndex : 0 }))
      .sort(compareByOrder)
      .map(({ id, data }) => toSharedCheck(deps.sealRef(uid, { ownerUid, checkId: id }), data));
    return { ...base, state: "active", folders, checks };
  }));

  return accounts.filter((a): a is SharedAccount => a !== null);
}

export async function readSharedHistory(
  deps: SharedChecksDeps,
  uid: string,
  checkRef: unknown,
  now: number,
): Promise<SharedHistoryHour[]> {
  // A ref says which check is meant, never that it may be read.
  const target = deps.openRef(uid, checkRef);
  if (!target) throw notFound();
  const { ownerUid, checkId } = target;

  // Together, so a missing check takes as long as one outside the folders.
  const [check, grant] = await Promise.all([deps.loadCheck(checkId), deps.loadGrant(ownerUid, uid)]);
  if (!check || check.userId !== ownerUid) throw notFound();
  if (!folderIsGranted(grantedFolders(grant, ownerUid, uid), check.folder)) throw notFound();

  let active: boolean;
  try {
    active = await deps.ownerHasTeamPlan(ownerUid);
  } catch (error) {
    // Only someone holding a grant for this folder gets this far.
    logger.warn("Shared history: owner plan lookup failed, refusing", { ownerUid, error });
    throw new HttpsError("unavailable", "Could not load the history. Please try again in a moment.");
  }
  if (!active) throw notFound();

  const rows = await deps.loadHistory(ownerUid, checkId, sharedHistoryStart(now), now);
  return rows.map(toSharedHistoryHour).filter((h): h is SharedHistoryHour => h !== null);
}

// ── Reads ───────────────────────────────────────────────────────────────────

const HISTORY_SQL = `
  SELECT
    UNIX_MILLIS(TIMESTAMP_TRUNC(timestamp, HOUR)) AS hour_ms,
    COUNTIF(is_down) AS down_count,
    AVG(IF(response_time > 0, response_time, NULL)) AS avg_ms,
    MAX_BY(IF(is_down, error, NULL), IF(is_down, timestamp, NULL)) AS last_error
  FROM (
    SELECT timestamp, response_time, error,
      UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR')
        AND COALESCE(confirmed, TRUE) AND NOT COALESCE(maintenance, FALSE) AS is_down
    FROM \`exit1-dev.checks.check_history_new\`
    WHERE website_id = @checkId
      AND user_id = @ownerUid
      AND timestamp >= @start
      AND timestamp <= @end
  )
  GROUP BY hour_ms
  ORDER BY hour_ms
`;

let bigquery: ReturnType<typeof createBigQuery> | null = null;

// The refs only have to last as long as an open page, so a key made from a
// secret both callables already hold will do. After a rotation the next refresh
// brings new ones.
const refSecret = (): string => CLERK_SECRET_KEY_PROD.value() || CLERK_SECRET_KEY_DEV.value();

const liveDeps: SharedChecksDeps = {
  async loadGrants(memberUid) {
    const snap = await firestore.collection(FOLDER_MEMBERS_COLLECTION).where("memberUid", "==", memberUid).get();
    return snap.docs.map((d) => d.data());
  },
  async loadGrant(ownerUid, memberUid) {
    const snap = await firestore.collection(FOLDER_MEMBERS_COLLECTION).doc(membershipId(ownerUid, memberUid)).get();
    return snap.exists ? snap.data() ?? null : null;
  },
  // Read-only on purpose. getUserTierLive also writes the answer to the
  // owner's user doc, and a guest's poll must never be able to change the
  // owner's plan when Clerk answers badly.
  async ownerHasTeamPlan(ownerUid) {
    const { tier } = await fetchTierFromClerkStrict(ownerUid);
    return CONFIG.getTierLimits(tier).teamSeats > 0;
  },
  // Two queries, so that "A-old" is not read, and paid for, on behalf of "A".
  async loadChecksInFolder(ownerUid, folder) {
    const owned = firestore.collection("checks").where("userId", "==", ownerUid);
    const snaps = await Promise.all([
      owned.where("folder", "==", folder),
      owned.where("folder", ">=", `${folder}/`).where("folder", "<", folderRange(folder).end),
    ].map((query) => query.select(...SHARED_CHECK_SOURCE_FIELDS).get()));
    return snaps.flatMap((snap) => snap.docs.map((d) => ({ id: d.id, data: d.data() })));
  },
  async loadCheck(checkId) {
    const [snap] = await firestore.getAll(firestore.collection("checks").doc(checkId), { fieldMask: ["userId", "folder"] });
    return snap.exists ? snap.data() ?? null : null;
  },
  sealRef: (guestUid, target) => sealCheckRef(refSecret(), guestUid, target),
  openRef: (guestUid, ref) => openCheckRef(refSecret(), guestUid, ref),
  async loadHistory(ownerUid, checkId, startMs, endMs) {
    bigquery ??= createBigQuery();
    const [rows] = await bigquery.query({
      query: HISTORY_SQL,
      params: { ownerUid, checkId, start: new Date(startMs), end: new Date(endMs) },
    });
    return rows as Doc[];
  },
};

// ── Callables ───────────────────────────────────────────────────────────────

const CLERK_SECRETS = [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV];

// The page asks every 5 minutes per open tab, every 15 for a long list, and when
// Refresh is pressed. The second limit counts Firestore reads: what a script
// that calls all day costs is set by the reads, not the calls.
const listLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });
const LIST_CALLS_PER_MINUTE = 6;
const readLimiter = new FixedWindowRateLimiter({ windowMs: 60 * 60_000, maxKeys: 10_000 });
const LIST_READS_PER_HOUR = 12_000;

// Each call scans about 7 days of BigQuery, so this limit is shared by all instances.
const HISTORY_CALLS_PER_HOUR = 60;

/** Cost per call: 1 read per grant, 1 read per shared check (at least 2 per folder), 2 Clerk requests per owner. */
export const listSharedChecks = onCall({
  cors: true,
  maxInstances: 20,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  if (!listLimiter.consume(uid, LIST_CALLS_PER_MINUTE).allowed || !readLimiter.consume(uid, LIST_READS_PER_HOUR).allowed) {
    throw new HttpsError("resource-exhausted", "Too many requests. Please try again later.");
  }
  const accounts = await readSharedAccounts(liveDeps, uid);
  readLimiter.consume(uid, LIST_READS_PER_HOUR, Date.now(), accounts.reduce((sum, a) => sum + 1 + a.checks.length, 0));
  return { success: true, data: { accounts } };
});

/** Cost per call: 3 reads, 1 write, 2 Clerk requests and one BigQuery scan of 7 days. */
export const getSharedCheckHistory = onCall({
  cors: true,
  maxInstances: 10,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  await enforceCallableRateLimit({
    action: "getSharedCheckHistory",
    key: uid,
    limit: HISTORY_CALLS_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    message: "You have opened a lot of history in the last hour. Please try again later.",
  });

  const checkRef = (request.data as { checkId?: unknown } | null)?.checkId;
  try {
    return { success: true, data: { hours: await readSharedHistory(liveDeps, uid, checkRef, Date.now()) } };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    logger.error("Shared check history failed", { uid, error });
    throw new HttpsError("internal", "Could not load the history. Please try again.");
  }
});
