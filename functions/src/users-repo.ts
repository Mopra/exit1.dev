// ============================================================================
// USERS REPOSITORY
//
// The place for reading and writing user documents (collection `users`).
// Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// Must not import handler code or checks-repo.ts, and init.ts must not import
// this module (this module needs init.ts for the client).
//
// Not here yet: the plan fields (`tier` and what goes with it), which are
// written through tier-store.ts and plan-enforcement.ts, the cached tier
// lookups in init.ts and alert-helpers.ts, and the subcollections `logNotes`
// and `manualLogs`.
// ============================================================================

import { firestore } from "./init";

export const USERS_COLLECTION = "users";

/** A user document as stored. The document id is the Clerk user id and is not part of it. */
export type UserDoc = FirebaseFirestore.DocumentData;

type UserFields = FirebaseFirestore.DocumentData;
type UserFieldUpdate = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

// Looked up on every call, never held: the tests swap the client's methods.
const userRef = (uid: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(USERS_COLLECTION).doc(uid);

// ── Reads ───────────────────────────────────────────────────────────────────

/** One user document, or null when there is none. One read. */
export async function getUserById(uid: string): Promise<UserDoc | null> {
  const snap = await userRef(uid).get();
  return snap.exists ? (snap.data() as UserDoc) : null;
}

/**
 * Several user documents in one round trip, in the order asked, null where
 * there is none. One read per id. `uids` must not be empty: Firestore refuses
 * that.
 */
export async function getUsersByIds(uids: string[]): Promise<Array<UserDoc | null>> {
  const snaps = await firestore.getAll(...uids.map(userRef));
  return snaps.map((snap) => (snap.exists ? (snap.data() as UserDoc) : null));
}

/**
 * The users whose reverse trial started at `since` or later, each with its
 * document id and only the fields named. One read per user found. A user
 * without `reverseTrialStartedAt` is never found.
 */
export async function listUsersWithTrialStartedSince(
  since: number,
  fields: string[],
): Promise<Array<{ id: string; data: UserDoc }>> {
  const snapshot = await firestore
    .collection(USERS_COLLECTION)
    .where("reverseTrialStartedAt", ">=", since)
    .select(...fields)
    .get();
  return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
}

// ── Writes ──────────────────────────────────────────────────────────────────

/** A write batch for `mergeUserFields`. The caller commits it. */
export function newUserBatch(): FirebaseFirestore.WriteBatch {
  return firestore.batch();
}

/**
 * Write fields of one user with set() and merge: nested maps are merged key by
 * key, fields not named stay, and the document is created when there is none.
 * A dotted key is NOT a path here, it becomes a field with a dot in its name:
 * pass nested maps. One write.
 *
 * With a batch nothing is written here: the change joins the batch and counts
 * when the caller commits it.
 */
export function mergeUserFields(uid: string, fields: UserFields): Promise<FirebaseFirestore.WriteResult>;
export function mergeUserFields(uid: string, fields: UserFields, batch: FirebaseFirestore.WriteBatch): void;
export function mergeUserFields(
  uid: string,
  fields: UserFields,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.set(userRef(uid), fields, { merge: true });
    return;
  }
  return userRef(uid).set(fields, { merge: true });
}

/**
 * Change fields of one user with update(): dotted keys are paths, fields not
 * named stay, and it fails when the user document does not exist. One write.
 */
export function updateUserFields(uid: string, fields: UserFieldUpdate): Promise<FirebaseFirestore.WriteResult> {
  return userRef(uid).update(fields);
}
