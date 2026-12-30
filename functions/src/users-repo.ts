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

/**
 * A user document with its id kept apart, so a stored `id` field can never be
 * mistaken for the document id.
 */
export type UserRow = { id: string; data: UserDoc };

type UserFields = FirebaseFirestore.DocumentData;
type UserFieldUpdate = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

/**
 * The reference of one user document, for the callers that must hold one: a
 * transaction, a bulk writer, or a batch that also deletes other documents.
 * Costs nothing by itself. Looked up on every call, never held: the tests swap
 * the client's methods.
 */
export const userRef = (uid: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(USERS_COLLECTION).doc(uid);

const toRow = (doc: FirebaseFirestore.QueryDocumentSnapshot): UserRow => ({ id: doc.id, data: doc.data() });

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
 * Only the fields named of several user documents, in one round trip, in the
 * order asked, null where there is none. A user that exists without any of the
 * fields comes back as an empty object, not null. One read per id. `uids` must
 * not be empty, as with `getUsersByIds`: Firestore refuses that. Firestore
 * also caps one call, so the caller keeps its chunks (300 today).
 */
export async function getUserFieldsByIds(uids: string[], fields: string[]): Promise<Array<UserDoc | null>> {
  const snaps = await firestore.getAll(...uids.map(userRef), { fieldMask: fields });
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
): Promise<UserRow[]> {
  const snapshot = await firestore
    .collection(USERS_COLLECTION)
    .where("reverseTrialStartedAt", ">=", since)
    .select(...fields)
    .get();
  return snapshot.docs.map(toRow);
}

/**
 * Every user, each with its document id and only the fields named. One read
 * per user document: this is the whole collection, so it is for sweeps only.
 */
export async function listUserFields(fields: string[]): Promise<UserRow[]> {
  const snapshot = await firestore.collection(USERS_COLLECTION).select(...fields).get();
  return snapshot.docs.map(toRow);
}

/**
 * One page of users in document id order, whole documents. Pass the last id of
 * a page as `afterId` to get the next one; without it (or with an empty one)
 * the page starts at the beginning. One read per user returned, and one when
 * the page is empty.
 */
export async function listUsersPage(options: { limit: number; afterId?: string | null }): Promise<UserRow[]> {
  let query = firestore.collection(USERS_COLLECTION).orderBy("__name__").limit(options.limit);
  // The cursor is the id itself, not a snapshot: the order is by document id.
  if (options.afterId) query = query.startAfter(options.afterId);
  const snapshot = await query.get();
  return snapshot.docs.map(toRow);
}

/**
 * The users whose `agentSignup.status` is exactly `status`, whole documents.
 * One read per user found, and one when there is none.
 */
export async function listUsersWithAgentSignupStatus(status: string): Promise<UserRow[]> {
  const snapshot = await firestore.collection(USERS_COLLECTION).where("agentSignup.status", "==", status).get();
  return snapshot.docs.map(toRow);
}

/**
 * The users whose reverse trial ends from `from` up to and including `to`,
 * whole documents. A range on one field, so it needs no composite index. One
 * read per user found, and one when there is none. A user without
 * `reverseTrialEndsAt` is never found.
 */
export async function listUsersWithTrialEndingBetween(from: number, to: number): Promise<UserRow[]> {
  const snapshot = await firestore
    .collection(USERS_COLLECTION)
    .where("reverseTrialEndsAt", ">=", from)
    .where("reverseTrialEndsAt", "<=", to)
    .get();
  return snapshot.docs.map(toRow);
}

// ── Writes ──────────────────────────────────────────────────────────────────

/** A write batch for `mergeUserFields` and `updateUserFields`. The caller commits it. */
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
 *
 * With a batch nothing is written here: the change joins the batch and counts
 * when the caller commits it. A missing user document then fails the whole
 * batch at commit.
 */
export function updateUserFields(uid: string, fields: UserFieldUpdate): Promise<FirebaseFirestore.WriteResult>;
export function updateUserFields(uid: string, fields: UserFieldUpdate, batch: FirebaseFirestore.WriteBatch): void;
export function updateUserFields(
  uid: string,
  fields: UserFieldUpdate,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.update(userRef(uid), fields);
    return;
  }
  return userRef(uid).update(fields);
}

/**
 * Delete one user document. Its subcollections stay. Succeeds when there is no
 * such document. One delete.
 */
export function deleteUserDoc(uid: string): Promise<FirebaseFirestore.WriteResult> {
  return userRef(uid).delete();
}
