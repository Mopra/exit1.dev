// ============================================================================
// SMS SETTINGS REPOSITORY
//
// The place for reading and writing SMS and WhatsApp alert settings
// (collection `smsSettings`, one document per account, keyed by the account's
// user id). Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// Must not import alert code or handler code: the VPS runner loads this module
// through the alert path, and it only needs init.ts.
//
// Not here: the plan cut-back and its restore. They write inside guarded
// transactions and batches and need the snapshot itself, so they take
// `smsSettingsRef` and keep their own get and update. Deleting the document
// with the account goes the same way.
// ============================================================================

import { firestore } from "./init";
import type { SmsSettings } from "./types";

export const SMS_SETTINGS_COLLECTION = "smsSettings";

type SmsSettingsFields = FirebaseFirestore.DocumentData;
type SmsSettingsFieldUpdate = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

/** The settings of one account as stored, next to the document id (the account's user id). */
export interface SmsSettingsRow {
  id: string;
  data: SmsSettings;
}

/**
 * The reference of an account's settings document, for code that hands
 * references on (a guarded transaction or batcher, a list of documents to
 * delete) or needs the snapshot itself. No read, no write.
 *
 * Looked up on every call, never held: the tests swap the client's methods.
 */
export const smsSettingsRef = (uid: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(SMS_SETTINGS_COLLECTION).doc(uid);

// ── Reads ───────────────────────────────────────────────────────────────────

/**
 * The account's settings as stored, or null when there is no document. One
 * read. Null means missing and nothing else: a document that exists with no
 * fields comes back as an empty object, so the caller can tell the two apart.
 */
export async function getSmsSettings(uid: string): Promise<SmsSettings | null> {
  const snap = await smsSettingsRef(uid).get();
  return snap.exists ? (snap.data() as SmsSettings) : null;
}

/** The settings of every account, in no promised order. One read per document: the whole collection. */
export async function listAllSmsSettings(): Promise<SmsSettingsRow[]> {
  const snapshot = await firestore.collection(SMS_SETTINGS_COLLECTION).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as SmsSettings }));
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Change fields with update(): dotted keys are paths, fields not named stay,
 * and it fails (code 5, "No document to update") when the account has no
 * settings document. The caller decides what to do then. One write.
 */
export function updateSmsSettingsFields(
  uid: string,
  fields: SmsSettingsFieldUpdate,
): Promise<FirebaseFirestore.WriteResult> {
  return smsSettingsRef(uid).update(fields);
}

/**
 * Write fields with set() and merge: nested maps are merged key by key, fields
 * not named stay, and the document is created when there is none. A dotted key
 * is NOT a path here, it becomes a field with a dot in its name: pass nested
 * maps. One write.
 */
export function mergeSmsSettings(uid: string, fields: SmsSettingsFields): Promise<FirebaseFirestore.WriteResult> {
  return smsSettingsRef(uid).set(fields, { merge: true });
}

/**
 * Write the whole document with set() and no merge: whatever was stored is
 * replaced, and fields not in `data` are gone. For the first document of an
 * account. One write.
 */
export function createSmsSettings(uid: string, data: SmsSettings): Promise<FirebaseFirestore.WriteResult> {
  return smsSettingsRef(uid).set(data);
}
