// ============================================================================
// USER LOGS REPOSITORY
//
// The place for reading and writing the two log subcollections under a user
// document: `users/{uid}/manualLogs` (log entries a person or the maintenance
// code writes for a check) and `users/{uid}/logNotes` (comments on one log
// row). Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// Must not import handler code. The path is built here from the client in
// init.ts, so this module needs nothing from users-repo.ts.
// ============================================================================

import { firestore } from "./init";

const USERS_COLLECTION = "users";
export const MANUAL_LOGS_SUBCOLLECTION = "manualLogs";
export const LOG_NOTES_SUBCOLLECTION = "logNotes";

/** A manual log or a log note as stored. The document id is not part of it. */
export type UserLogDoc = FirebaseFirestore.DocumentData;

/**
 * A stored log document with its id kept apart, so a stored `id` field can
 * never be mistaken for the document id.
 */
export type UserLogRow = { id: string; data: UserLogDoc };

type UserLogFieldUpdate = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

// Looked up on every call, never held: the tests swap the client's methods.
const manualLogs = (uid: string): FirebaseFirestore.CollectionReference =>
  firestore.collection(USERS_COLLECTION).doc(uid).collection(MANUAL_LOGS_SUBCOLLECTION);

const logNotes = (uid: string): FirebaseFirestore.CollectionReference =>
  firestore.collection(USERS_COLLECTION).doc(uid).collection(LOG_NOTES_SUBCOLLECTION);

const toRow = (doc: FirebaseFirestore.QueryDocumentSnapshot): UserLogRow => ({ id: doc.id, data: doc.data() });

// ── Manual logs ─────────────────────────────────────────────────────────────

/**
 * The manual logs of one check, the latest `timestamp` first, at most `limit`.
 * `start` and `end` bound `timestamp`, both inclusive, and each is left out of
 * the query when it is not a number. One read per log returned, and one when
 * there is none.
 *
 * The filters go on in this order (check, lower bound, upper bound, then the
 * order and the limit) because the composite index is picked by it.
 */
export async function listManualLogs(
  uid: string,
  checkId: string,
  options: { start?: number; end?: number; limit: number },
): Promise<UserLogRow[]> {
  let query = manualLogs(uid).where("websiteId", "==", checkId);
  if (typeof options.start === "number") query = query.where("timestamp", ">=", options.start);
  if (typeof options.end === "number") query = query.where("timestamp", "<=", options.end);
  const snapshot = await query.orderBy("timestamp", "desc").limit(options.limit).get();
  return snapshot.docs.map(toRow);
}

/**
 * Store a new manual log under a fresh id and hand that id back. The id is not
 * written into the document: `data` is stored as given, with set() and no
 * merge. One write, no read.
 */
export async function addManualLogDoc(uid: string, data: UserLogDoc): Promise<string> {
  const ref = manualLogs(uid).doc();
  await ref.set(data);
  return ref.id;
}

// ── Log notes ───────────────────────────────────────────────────────────────

/**
 * The notes on one log row (`logKey` is the check id and the log id joined by
 * the caller), in no promised order: the caller sorts. One read per note, and
 * one when there is none.
 */
export async function listLogNotes(uid: string, logKey: string): Promise<UserLogRow[]> {
  const snapshot = await logNotes(uid).where("logKey", "==", logKey).get();
  return snapshot.docs.map(toRow);
}

/**
 * One note as stored, or null when there is none. One read. Whether the note
 * belongs to the log row the caller means is for the caller to check.
 */
export async function getLogNote(uid: string, id: string): Promise<UserLogDoc | null> {
  const snap = await logNotes(uid).doc(id).get();
  return snap.exists ? (snap.data() as UserLogDoc) : null;
}

/**
 * Store a new note under a fresh id and hand that id back. The id is not
 * written into the document: `data` is stored as given, with set() and no
 * merge. One write, no read.
 */
export async function addLogNoteDoc(uid: string, data: UserLogDoc): Promise<string> {
  const ref = logNotes(uid).doc();
  await ref.set(data);
  return ref.id;
}

/**
 * Change fields of one note with update(): fields not named stay, and it fails
 * when the note does not exist. One write, no read.
 */
export function updateLogNoteFields(
  uid: string,
  id: string,
  fields: UserLogFieldUpdate,
): Promise<FirebaseFirestore.WriteResult> {
  return logNotes(uid).doc(id).update(fields);
}

/** Delete one note. Succeeds when there is no such note. One delete, no read. */
export function deleteLogNoteDoc(uid: string, id: string): Promise<FirebaseFirestore.WriteResult> {
  return logNotes(uid).doc(id).delete();
}

// ── Both, for account deletion ──────────────────────────────────────────────

/**
 * The references of every manual log and every log note of the user, manual
 * logs first, for the caller that deletes the account. Two queries side by
 * side, whole documents as before: one read per document, and one for each
 * subcollection that is empty. Nothing is deleted here.
 */
export async function listUserLogRefs(uid: string): Promise<FirebaseFirestore.DocumentReference[]> {
  const [manualLogsSnap, logNotesSnap] = await Promise.all([manualLogs(uid).get(), logNotes(uid).get()]);
  return [...manualLogsSnap.docs, ...logNotesSnap.docs].map((doc) => doc.ref);
}
