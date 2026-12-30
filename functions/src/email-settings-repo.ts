// ============================================================================
// EMAIL SETTINGS REPOSITORY
//
// The place for reading and writing email alert settings (collection
// `emailSettings`, one document per account, keyed by the account's user id).
// Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// Must not import alert code or handler code: the VPS runner loads this module
// through the alert path, and it only needs init.ts.
//
// Not here: transactions. Code that reads and writes the document in one
// transaction takes `emailSettingsRef` and keeps its own `tx.get` and `tx.set`.
// ============================================================================

import type { FieldPath } from "firebase-admin/firestore";
import { firestore } from "./init";
import type { EmailSettings } from "./types";

export const EMAIL_SETTINGS_COLLECTION = "emailSettings";

type EmailSettingsFields = FirebaseFirestore.DocumentData;
type EmailSettingsFieldUpdate = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

/** The settings of one account as stored, next to the document id (the account's user id). */
export interface EmailSettingsRow {
  id: string;
  data: EmailSettings;
}

/** One field to change, named by a FieldPath so that no segment is split at a dot or refused for a slash. */
export interface EmailSettingsPathUpdate {
  path: FieldPath;
  value: unknown;
}

/** At least one: Firestore refuses an update that changes nothing. */
export type EmailSettingsPathUpdates = [EmailSettingsPathUpdate, ...EmailSettingsPathUpdate[]];

/**
 * The reference of an account's settings document, for code that hands
 * references on (a transaction, a batch, a list of documents to delete). No
 * read, no write.
 *
 * Looked up on every call, never held: the tests swap the client's methods.
 */
export const emailSettingsRef = (uid: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(EMAIL_SETTINGS_COLLECTION).doc(uid);

// ── Reads ───────────────────────────────────────────────────────────────────

/**
 * The account's settings as stored, or null when there is no document. One
 * read. Null means missing and nothing else: a document that exists with no
 * fields comes back as an empty object, so the caller can tell the two apart.
 */
export async function getEmailSettings(uid: string): Promise<EmailSettings | null> {
  const snap = await emailSettingsRef(uid).get();
  return snap.exists ? (snap.data() as EmailSettings) : null;
}

/** The settings of every account, in no promised order. One read per document: the whole collection. */
export async function listAllEmailSettings(): Promise<EmailSettingsRow[]> {
  const snapshot = await firestore.collection(EMAIL_SETTINGS_COLLECTION).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() as EmailSettings }));
}

/**
 * The ids of the accounts whose global `recipients` list holds exactly this
 * address, at most `limit`. One read per account found (one when none). The
 * match is exact, case and spaces included, and it does not see the old
 * single `recipient` field or the per-check and per-folder lists.
 */
export async function listOwnersByEmailRecipient(address: string, limit: number): Promise<string[]> {
  const snapshot = await firestore
    .collection(EMAIL_SETTINGS_COLLECTION)
    .where("recipients", "array-contains", address)
    .limit(limit)
    .get();
  return snapshot.docs.map((doc) => doc.id);
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Change fields with update(): dotted keys are paths, fields not named stay,
 * and it fails (code 5, "No document to update") when the account has no
 * settings document. The caller decides what to do then. One write.
 */
export function updateEmailSettingsFields(
  uid: string,
  fields: EmailSettingsFieldUpdate,
): Promise<FirebaseFirestore.WriteResult> {
  return emailSettingsRef(uid).update(fields);
}

/**
 * Change fields with update(), each named by a FieldPath: every segment is
 * taken as it is. For keys a dotted string cannot carry, such as a folder name
 * with a dot or a slash in it. Sent as update(path, value, path, value, ...)
 * in the order given. Fails like `updateEmailSettingsFields` when there is no
 * document. One write.
 */
export function updateEmailSettingsPaths(
  uid: string,
  updates: EmailSettingsPathUpdates,
): Promise<FirebaseFirestore.WriteResult> {
  const [first, ...rest] = updates;
  const more: unknown[] = [];
  for (const update of rest) {
    more.push(update.path, update.value);
  }
  return emailSettingsRef(uid).update(first.path, first.value, ...more);
}

/**
 * Write fields with set() and merge: nested maps are merged key by key, fields
 * not named stay, and the document is created when there is none. A dotted key
 * is NOT a path here, it becomes a field with a dot in its name: pass nested
 * maps. One write.
 */
export function mergeEmailSettings(uid: string, fields: EmailSettingsFields): Promise<FirebaseFirestore.WriteResult> {
  return emailSettingsRef(uid).set(fields, { merge: true });
}

/**
 * Write the whole document with set() and no merge: whatever was stored is
 * replaced, and fields not in `data` are gone. For the first document of an
 * account. One write.
 */
export function createEmailSettings(uid: string, data: EmailSettings): Promise<FirebaseFirestore.WriteResult> {
  return emailSettingsRef(uid).set(data);
}

/**
 * Delete the account's settings document. No error when there is none. One
 * write.
 *
 * With a batch nothing is deleted here: the delete joins the batch and counts
 * when the caller commits it.
 */
export function deleteEmailSettings(uid: string): Promise<FirebaseFirestore.WriteResult>;
export function deleteEmailSettings(uid: string, batch: FirebaseFirestore.WriteBatch): void;
export function deleteEmailSettings(
  uid: string,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.delete(emailSettingsRef(uid));
    return;
  }
  return emailSettingsRef(uid).delete();
}
