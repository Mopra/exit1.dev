// ============================================================================
// CHECKS REPOSITORY
//
// The place for reading and writing check documents (collection `checks`).
// Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// Must not import checks.ts or any handler code (index.ts loads handlers
// lazily; this module only needs init.ts, which is loaded anyway).
//
// Not here yet: the transactions that create, delete and enable checks together
// with the account's counters (check-helpers.ts), and the probe and alert path.
// ============================================================================

import { FieldPath, FieldValue } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { firestore } from "./init";
import { checkFromDoc } from "./check-doc";
import type { Website } from "./types";

export const CHECKS_COLLECTION = "checks";
const CHECK_STATS_COLLECTION = "user_check_stats";

export type CheckFields = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

/**
 * A check as stored: the document id next to the untouched document. For the
 * callers that need both apart, because a document may hold an `id` field of
 * its own, and for reads with a field mask, which are not whole checks.
 */
export interface CheckRow {
  id: string;
  data: FirebaseFirestore.DocumentData;
}

const rowFromDoc = (doc: FirebaseFirestore.QueryDocumentSnapshot): CheckRow => ({ id: doc.id, data: doc.data() });

/**
 * The reference of a check, for code that hands references on (a guarded
 * batcher, a transaction). No read, no write.
 *
 * Looked up on every call, never held: the tests swap the client's methods.
 * `db` is for a transaction that runs on a client of its own.
 */
export const checkRef = (id: string, db: Firestore = firestore): FirebaseFirestore.DocumentReference =>
  db.collection(CHECKS_COLLECTION).doc(id);

const accountChecks = (accountId: string, db: Firestore = firestore): FirebaseFirestore.Query =>
  db.collection(CHECKS_COLLECTION).where("userId", "==", accountId);

const countOf = async (query: FirebaseFirestore.Query): Promise<number> =>
  (await query.count().get()).data().count;

// ── Reads ───────────────────────────────────────────────────────────────────

/** One check with its document id, or null when there is none. One read. */
export async function getCheckById(id: string): Promise<Website | null> {
  const snap = await checkRef(id).get();
  return snap.exists ? checkFromDoc(snap) : null;
}

/**
 * Several checks in one round trip, in the order asked, null where there is
 * none. One read per id. `ids` must not be empty: Firestore refuses that.
 */
export async function getChecksByIds(ids: string[]): Promise<Array<Website | null>> {
  const snaps = await firestore.getAll(...ids.map((id) => checkRef(id)));
  return snaps.map((snap) => (snap.exists ? checkFromDoc(snap) : null));
}

/** Every check of the account, in no promised order. One read per check. */
export async function listChecksForAccount(accountId: string): Promise<Website[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("userId", "==", accountId)
    .get();
  return snapshot.docs.map(checkFromDoc);
}

/**
 * The account's checks by `orderIndex`, lowest first. One read per check.
 * Firestore leaves out a document that has no `orderIndex`.
 *
 * Unlike the other reads, an `id` field stored in the document wins over the
 * document id here. That is how the list has always been served.
 */
export async function listChecksForAccountInOrder(accountId: string): Promise<Website[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("userId", "==", accountId)
    .orderBy("orderIndex", "asc")
    .get();
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })) as Website[];
}

/**
 * A check of the account that already watches this domain's expiry, or null.
 * At most one read.
 */
export async function findCheckByMonitoredDomain(accountId: string, domain: string): Promise<Website | null> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("userId", "==", accountId)
    .where("domainExpiry.enabled", "==", true)
    .where("domainExpiry.domain", "==", domain)
    .limit(1)
    .get();
  return snapshot.empty ? null : checkFromDoc(snapshot.docs[0]);
}

/** The account's checks that are switched on (`disabled` is false). One read per check. */
export async function listEnabledChecksForAccount(accountId: string): Promise<Website[]> {
  const snapshot = await accountChecks(accountId).where("disabled", "==", false).get();
  return snapshot.docs.map(checkFromDoc);
}

/** The account's checks that watch a domain's expiry. One read per check. */
export async function listChecksWithDomainExpiryForAccount(accountId: string): Promise<Website[]> {
  const snapshot = await accountChecks(accountId).where("domainExpiry.enabled", "==", true).get();
  return snapshot.docs.map(checkFromDoc);
}

/**
 * Checks of every account whose domain expiry is due at `now`, the longest
 * waiting first, at most `limit`. One read per check returned.
 */
export async function listChecksDueForDomainExpiry(now: number, limit: number): Promise<Website[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("domainExpiry.enabled", "==", true)
    .where("domainExpiry.nextCheckAt", "<=", now)
    .orderBy("domainExpiry.nextCheckAt")
    .limit(limit)
    .get();
  return snapshot.docs.map(checkFromDoc);
}

/**
 * Every check that is not disabled, of every account, in pages of `pageSize`.
 * One read per check, one page in memory at a time. The cursor is the last
 * document of the page before, so nothing is skipped or repeated. An empty
 * page is not handed out, a page shorter than `pageSize` is the last one, and
 * a failed page throws.
 */
export async function* pagesOfEnabledChecks(pageSize: number): AsyncGenerator<Website[], void, void> {
  let after: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  for (;;) {
    const page: FirebaseFirestore.Query = firestore
      .collection(CHECKS_COLLECTION)
      .where("disabled", "!=", true)
      .limit(pageSize);
    const snapshot: FirebaseFirestore.QuerySnapshot = await (after ? page.startAfter(after) : page).get();
    const docs = snapshot.docs;
    if (docs.length > 0) yield docs.map(checkFromDoc);
    if (docs.length < pageSize) return;
    after = docs[docs.length - 1];
  }
}

/**
 * One page of the account's checks in these folders, by document id, at most
 * `limit`. `afterId` is the id of the last check of the page before. One read
 * per check returned (one for an empty page). `folders` goes into an `in`
 * filter, so the caller keeps it within Firestore's limit for that.
 */
export async function listChecksInFoldersPage(
  accountId: string,
  folders: string[],
  limit: number,
  afterId?: string | null,
): Promise<Website[]> {
  let query = accountChecks(accountId)
    .where("folder", "in", folders)
    .orderBy(FieldPath.documentId())
    .limit(limit);
  if (afterId) query = query.startAfter(afterId);
  const snapshot = await query.get();
  return snapshot.docs.map(checkFromDoc);
}

// ── Reads that keep the stored document apart from its id ───────────────────

/**
 * Chosen fields of the account's checks. One read per check, and only these
 * fields travel. With no fields, only the ids come back.
 *
 * `updatedAfter` narrows it to checks whose `updatedAt` is later than that.
 * `folder` keeps one folder only. `folderRange` keeps the folders from `start`
 * up to, not including, `end`. `limit` caps the checks read.
 * `db` is for callers that are handed a client of their own.
 */
export async function listCheckFieldsForAccount(
  accountId: string,
  fields: readonly string[],
  options: {
    updatedAfter?: number;
    folder?: string;
    folderRange?: { start: string; end: string };
    limit?: number;
    db?: Firestore;
  } = {},
): Promise<CheckRow[]> {
  let query = accountChecks(accountId, options.db);
  if (options.updatedAfter !== undefined) query = query.where("updatedAt", ">", options.updatedAfter);
  if (options.folder !== undefined) query = query.where("folder", "==", options.folder);
  if (options.folderRange) {
    query = query.where("folder", ">=", options.folderRange.start).where("folder", "<", options.folderRange.end);
  }
  query = query.select(...fields);
  if (options.limit !== undefined) query = query.limit(options.limit);
  const snapshot = await query.get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * Chosen fields of several checks in one round trip, in the order asked, null
 * where there is none. One read per id, and only these fields travel.
 */
// No guard here, like getChecksByIds: `ids` must not be empty, Firestore refuses that.
export async function getCheckFieldsByIds(ids: string[], fields: readonly string[]): Promise<Array<CheckRow | null>> {
  const snaps = await firestore.getAll(...ids.map((id) => checkRef(id)), { fieldMask: [...fields] });
  return snaps.map((snap) => (snap.exists ? { id: snap.id, data: snap.data() ?? {} } : null));
}

/**
 * Chosen fields of every check of every account. One read per check in the
 * collection, so this is for the nightly jobs only.
 */
export async function listCheckFieldsForAllAccounts(fields: readonly string[]): Promise<CheckRow[]> {
  const snapshot = await firestore.collection(CHECKS_COLLECTION).select(...fields).get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * Chosen fields of the checks that run less often than every `minutes`
 * minutes, over every account. One read per check returned (one when none).
 */
export async function listCheckFieldsSlowerThan(minutes: number, fields: readonly string[]): Promise<CheckRow[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("checkFrequency", ">", minutes)
    .select(...fields)
    .get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * The account's checks as stored, in no promised order. One read per check.
 * `status` keeps one status only. `folderRange` keeps the folders from `start`
 * up to, not including, `end`.
 */
export async function listCheckRowsForAccount(
  accountId: string,
  filter: { status?: string; folderRange?: { start: string; end: string } } = {},
): Promise<CheckRow[]> {
  let query = accountChecks(accountId);
  if (filter.status !== undefined) query = query.where("status", "==", filter.status);
  if (filter.folderRange) {
    query = query.where("folder", ">=", filter.folderRange.start).where("folder", "<", filter.folderRange.end);
  }
  const snapshot = await query.get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * One page of the account's checks as stored, by `orderIndex` and then by
 * document id, at most `limit`. Firestore leaves out a document that has no
 * `orderIndex`.
 *
 * `after` starts behind that position (the `orderIndex` and id of the last
 * check of the page before) and costs one read per check returned. Without it,
 * `offset` skips that many checks, and Firestore bills the skipped ones as
 * reads too. `after` wins when both are given.
 */
export async function listCheckRowsPageForAccount(
  accountId: string,
  page: { limit: number; status?: string; after?: { orderIndex: number; id: string } | null; offset?: number },
): Promise<CheckRow[]> {
  let query = accountChecks(accountId)
    .orderBy("orderIndex", "asc")
    .orderBy(FieldPath.documentId(), "asc");
  if (page.status !== undefined) query = query.where("status", "==", page.status);
  if (page.after) query = query.startAfter(page.after.orderIndex, page.after.id);
  else if (page.offset !== undefined) query = query.offset(page.offset);
  const snapshot = await query.limit(page.limit).get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * The checks of several accounts as stored, in no promised order. One read per
 * check. `accountIds` goes into an `in` filter and is not chunked here: the
 * caller keeps it within Firestore's limit of 30.
 */
export async function listCheckRowsForAccounts(accountIds: string[]): Promise<CheckRow[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("userId", "in", accountIds)
    .get();
  return snapshot.docs.map(rowFromDoc);
}

/** The checks shown on the public pages (`public` is true), as stored. One read per check. */
export async function listPublicChecks(): Promise<CheckRow[]> {
  const snapshot = await firestore.collection(CHECKS_COLLECTION).where("public", "==", true).get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * Checks of every account that hold an error and were probed after `since`,
 * the latest probe first, at most `limit`. One read per check returned.
 */
export async function listRecentlyFailingChecks(since: number, limit: number): Promise<CheckRow[]> {
  const snapshot = await firestore
    .collection(CHECKS_COLLECTION)
    .where("lastError", "!=", null)
    .where("lastChecked", ">", since)
    .orderBy("lastChecked", "desc")
    .limit(limit)
    .get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * Which of these check ids belong to the account. One read per check found,
 * and the whole document travels, as it always has. `ids` goes into an `in`
 * filter and is not chunked here: the caller keeps it within Firestore's
 * limit of 30.
 */
export async function listOwnedCheckIds(accountId: string, ids: string[]): Promise<string[]> {
  const snapshot = await accountChecks(accountId).where("__name__", "in", ids).get();
  return snapshot.docs.map((doc) => doc.id);
}

/** Whether the account has any check at all. One read. */
export async function accountHasChecks(accountId: string): Promise<boolean> {
  const snapshot = await accountChecks(accountId).limit(1).get();
  return !snapshot.empty;
}

// ── Counts ──────────────────────────────────────────────────────────────────
// An aggregation: one read per 1,000 documents counted, at least one.

/** How many checks the account has, or how many with this status. */
export function countChecksForAccount(accountId: string, status?: string): Promise<number> {
  const query = accountChecks(accountId);
  return countOf(status !== undefined ? query.where("status", "==", status) : query);
}

/**
 * How many of the account's checks are switched on (`disabled` is false).
 * `db` is for callers that are handed a client of their own. Not part of a
 * transaction even when called inside one: Firestore runs it on its own.
 */
export function countEnabledChecksForAccount(accountId: string, db?: Firestore): Promise<number> {
  return countOf(accountChecks(accountId, db).where("disabled", "==", false));
}

/** How many checks there are, over every account. */
export function countAllChecks(): Promise<number> {
  return countOf(firestore.collection(CHECKS_COLLECTION));
}

/** How many checks are disabled, over every account. */
export function countDisabledChecks(): Promise<number> {
  return countOf(firestore.collection(CHECKS_COLLECTION).where("disabled", "==", true));
}

/** How many checks that are not disabled have one of these statuses, over every account. */
export function countEnabledChecksWithStatus(statuses: string[]): Promise<number> {
  return countOf(firestore.collection(CHECKS_COLLECTION).where("disabled", "!=", true).where("status", "in", statuses));
}

/** How many checks were created at or after `since`, over every account. */
export function countChecksCreatedSince(since: number): Promise<number> {
  return countOf(firestore.collection(CHECKS_COLLECTION).where("createdAt", ">=", since));
}

// ── Writes ──────────────────────────────────────────────────────────────────

/** A reference with a fresh id for a check that is about to be created. No read, no write. */
export function newCheckRef(): FirebaseFirestore.DocumentReference {
  return firestore.collection(CHECKS_COLLECTION).doc();
}

/** A write batch for `updateCheckFields`. The caller commits it. */
export function newCheckBatch(): FirebaseFirestore.WriteBatch {
  return firestore.batch();
}

/**
 * Change fields of one check with update(): dotted keys are paths, fields not
 * named stay, and it fails when the check does not exist. One write.
 *
 * With a batch nothing is written here: the change joins the batch and counts
 * when the caller commits it.
 */
export function updateCheckFields(id: string, fields: CheckFields): Promise<FirebaseFirestore.WriteResult>;
export function updateCheckFields(id: string, fields: CheckFields, batch: FirebaseFirestore.WriteBatch): void;
export function updateCheckFields(
  id: string,
  fields: CheckFields,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.update(checkRef(id), fields);
    return;
  }
  return checkRef(id).update(fields);
}

// ── The account's URL index ─────────────────────────────────────────────────
// `user_check_stats/{uid}.urlHashes` maps a URL hash to the check that holds
// it. The rest of that document is still written from check-helpers.ts.

/**
 * What to write when a check moves from one URL to another. A nested map on
 * purpose: this goes into set() with merge, and set() does not read a dotted
 * key as a path. It would write a field with a dot in its name.
 */
export function urlHashMove(checkId: string, newHash: string, oldHash: string | null): { urlHashes: Record<string, unknown> } {
  const urlHashes: Record<string, unknown> = { [newHash]: checkId };
  if (oldHash) {
    urlHashes[oldHash] = FieldValue.delete();
  }
  return { urlHashes };
}

/** Point the new URL hash at the check and drop the old one. One write: set() with merge. */
export function moveCheckUrlHash(
  accountId: string,
  checkId: string,
  newHash: string,
  oldHash: string | null,
): Promise<FirebaseFirestore.WriteResult> {
  return firestore
    .collection(CHECK_STATS_COLLECTION)
    .doc(accountId)
    .set(urlHashMove(checkId, newHash, oldHash), { merge: true });
}
