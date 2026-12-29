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

import { FieldValue } from "firebase-admin/firestore";
import { firestore } from "./init";
import { checkFromDoc } from "./check-doc";
import type { Website } from "./types";

export const CHECKS_COLLECTION = "checks";
const CHECK_STATS_COLLECTION = "user_check_stats";

type CheckFields = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

// Looked up on every call, never held: the tests swap the client's methods.
const checkRef = (id: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(CHECKS_COLLECTION).doc(id);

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
  const snaps = await firestore.getAll(...ids.map(checkRef));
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
