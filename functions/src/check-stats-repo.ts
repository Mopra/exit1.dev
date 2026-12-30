// ============================================================================
// CHECK STATS REPOSITORY
//
// The place for reading and writing the per-account check counters
// (collection `user_check_stats`, one document per account, keyed by the
// account's user id). The document holds the counters the limits are checked
// against and `urlHashes`, the index from a URL hash to the check that holds it.
//
// Plain functions, no rules: what a complete document is and what the limits
// are is decided in check-limits-policy.ts.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
// In this collection that is more than tidiness. set() takes a dotted key as a
// field name, update() takes it as a path, and mixing them up once filled the
// documents with literal `urlHashes.<hash>` fields.
//
// Must not import handler code. It only needs init.ts for the client.
//
// Not here: `moveCheckUrlHash` (checks-repo.ts), and the transactions that
// count checks in and out (check-helpers.ts). Those use `checkStatsRef`.
// ============================================================================

import { FieldPath, FieldValue } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { firestore } from "./init";

export const CHECK_STATS_COLLECTION = "user_check_stats";

/** A stats document as stored. It may be partial, so nothing is promised about its fields. */
export type CheckStatsDoc = FirebaseFirestore.DocumentData;

/**
 * The reference of an account's stats document, for a transaction or a batch
 * that also touches other documents. No read, no write.
 *
 * Looked up on every call, never held: the tests swap the client's methods.
 * `db` is for a transaction that runs on a client of its own.
 */
export const checkStatsRef = (uid: string, db: Firestore = firestore): FirebaseFirestore.DocumentReference =>
  db.collection(CHECK_STATS_COLLECTION).doc(uid);

// ── Reads ───────────────────────────────────────────────────────────────────

/**
 * The account's stats document as stored, or null when there is none. One
 * read. A partial document comes back as it is: the caller decides.
 */
export async function getCheckStatsDoc(uid: string): Promise<CheckStatsDoc | null> {
  const snap = await checkStatsRef(uid).get();
  return snap.exists ? (snap.data() as CheckStatsDoc) : null;
}

/**
 * How many accounts have a stats document, which stands for the accounts that
 * have had checks. An aggregation: one read per 1,000 documents, at least one.
 */
export async function countAccountsWithChecks(): Promise<number> {
  return (await firestore.collection(CHECK_STATS_COLLECTION).count().get()).data().count;
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Write fields with set() and merge: nested maps are merged key by key, fields
 * not named stay, and the document is created when there is none. One write.
 *
 * A dotted key is NOT a path here, it becomes a field with a dot in its name.
 * For `urlHashes` pass a nested map (`{ urlHashes: { [hash]: value } }`).
 */
export function mergeCheckStats(uid: string, fields: CheckStatsDoc): Promise<FirebaseFirestore.WriteResult> {
  return checkStatsRef(uid).set(fields, { merge: true });
}

/**
 * Repair a document written by the old dotted-key writes: put the whole
 * `urlHashes` map in place and delete the literal fields named in
 * `legacyKeys`. One write, with update(), so it fails when there is no
 * document.
 *
 * Every field is named by a FieldPath on purpose. A legacy field is called
 * `urlHashes.<hash>`, dot included. As a plain string update() would read that
 * as a path into the map and delete the wrong thing; a FieldPath of one
 * segment names the literal field. `urlHashes` is replaced whole, not merged.
 */
export function replaceUrlHashIndex(
  uid: string,
  urlHashes: Record<string, string>,
  legacyKeys: readonly string[],
): Promise<FirebaseFirestore.WriteResult> {
  const moreFields: unknown[] = [];
  for (const key of legacyKeys) {
    moreFields.push(new FieldPath(key), FieldValue.delete());
  }
  return checkStatsRef(uid).update(new FieldPath("urlHashes"), urlHashes, ...moreFields);
}
