// ============================================================================
// API KEYS REPOSITORY
//
// The place for reading and writing API key documents (collection `apiKeys`).
// Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on set versus update, staying as written.
//
// A key is stored as its hash, with a prefix and the last four characters for
// display. The key itself never reaches this module, and nothing here logs.
//
// Must not import handler code. It only needs init.ts for the client.
//
// Not here: the agent (MCP OAuth) tokens. They live in a collection of their
// own, although the public API treats both as credentials.
// ============================================================================

import { firestore } from "./init";
import type { ApiKeyDoc } from "./types";

export const API_KEYS_COLLECTION = "apiKeys";

/**
 * A key as stored. The known fields are typed; the rest (`disabledReason`,
 * the cut-back's record) stay readable, because the plan code reads them.
 */
export type StoredApiKey = ApiKeyDoc & FirebaseFirestore.DocumentData;

/**
 * A key document with its id kept apart, so a stored `id` field can never be
 * mistaken for the document id.
 */
export interface ApiKeyRow {
  id: string;
  data: StoredApiKey;
}

export type ApiKeyFields = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

const rowFromDoc = (doc: FirebaseFirestore.QueryDocumentSnapshot): ApiKeyRow => ({
  id: doc.id,
  data: doc.data() as StoredApiKey,
});

/**
 * The reference of one key, for code that hands references on (a guarded
 * batcher, a transaction, a batch that also deletes other documents). No read,
 * no write. Looked up on every call, never held: the tests swap the client's
 * methods.
 */
export const apiKeyRef = (id: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(API_KEYS_COLLECTION).doc(id);

const accountKeys = (accountId: string): FirebaseFirestore.Query =>
  firestore.collection(API_KEYS_COLLECTION).where("userId", "==", accountId);

// ── Reads ───────────────────────────────────────────────────────────────────

/** One key, or null when there is none. One read. */
export async function getApiKeyById(id: string): Promise<ApiKeyRow | null> {
  const snap = await apiKeyRef(id).get();
  return snap.exists ? { id: snap.id, data: snap.data() as StoredApiKey } : null;
}

/**
 * The key with this hash, or null. One query and at most one read (one when
 * there is none).
 *
 * This runs on the public API's auth path, for every request that misses the
 * cache. It must stay one query with this one filter and limit 1.
 */
export async function findApiKeyByHash(hash: string): Promise<ApiKeyRow | null> {
  const snapshot = await firestore
    .collection(API_KEYS_COLLECTION)
    .where("hash", "==", hash)
    .limit(1)
    .get();
  return snapshot.empty ? null : rowFromDoc(snapshot.docs[0]);
}

/**
 * Every key of the account, switched on or off, in no promised order. One read
 * per key (one when there is none).
 */
export async function listApiKeysForAccount(accountId: string): Promise<ApiKeyRow[]> {
  const snapshot = await accountKeys(accountId).get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * The account's keys whose `enabled` is exactly true. One read per key found.
 * Not the same as filtering the whole list on `enabled !== false`: a key with
 * no `enabled` field is left out here.
 */
export async function listEnabledApiKeysForAccount(accountId: string): Promise<ApiKeyRow[]> {
  const snapshot = await accountKeys(accountId).where("enabled", "==", true).get();
  return snapshot.docs.map(rowFromDoc);
}

/**
 * The keys a team member made inside the owner's account. One read per key
 * found. A key the owner made has no `createdByUid` and is never found.
 */
export async function listApiKeysMadeByMember(ownerUid: string, memberUid: string): Promise<ApiKeyRow[]> {
  const snapshot = await accountKeys(ownerUid).where("createdByUid", "==", memberUid).get();
  return snapshot.docs.map(rowFromDoc);
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Store a new key under an id Firestore picks, and return that id. One write,
 * with add(). `data` holds the hash, never the key.
 */
export async function addApiKey(data: ApiKeyDoc): Promise<string> {
  const ref = await firestore.collection(API_KEYS_COLLECTION).add(data);
  return ref.id;
}

/**
 * Change fields of one key with update(): dotted keys are paths, fields not
 * named stay, and it fails when the key does not exist. One write.
 *
 * With a batch nothing is written here: the change joins the batch and counts
 * when the caller commits it. A missing key then fails the whole batch.
 */
export function updateApiKeyFields(id: string, fields: ApiKeyFields): Promise<FirebaseFirestore.WriteResult>;
export function updateApiKeyFields(id: string, fields: ApiKeyFields, batch: FirebaseFirestore.WriteBatch): void;
export function updateApiKeyFields(
  id: string,
  fields: ApiKeyFields,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.update(apiKeyRef(id), fields);
    return;
  }
  return apiKeyRef(id).update(fields);
}

/** Delete one key. Succeeds when there is no such document. One delete. */
export function deleteApiKeyDoc(id: string): Promise<FirebaseFirestore.WriteResult> {
  return apiKeyRef(id).delete();
}
