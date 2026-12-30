// ============================================================================
// WEBHOOKS REPOSITORY
//
// The place for reading and writing webhook documents (collection `webhooks`).
// Plain functions named for what the caller wants. No rules and no
// authorisation live here: a function returns data or null, and the handler
// decides what that means and what to throw.
//
// Every function says what it costs. Keep it that way: callers count on the
// number of reads and writes, and on add versus update, staying as written.
//
// Must not import alert code or any handler code: the alert path, which also
// runs inside the VPS runner, reads its webhooks through this module. It only
// needs init.ts for the client.
//
// Not here: the transactions that switch webhooks off and on with the plan
// (plan-enforcement.ts, plan-restore.ts). They take `webhookRef` and write
// through their own guarded batcher or transaction.
// ============================================================================

import { firestore } from "./init";
import type { WebhookSettings } from "./types";

export const WEBHOOKS_COLLECTION = "webhooks";

/** What a new webhook is created with. Not checked here: the handler builds it. */
export type NewWebhook = FirebaseFirestore.DocumentData;

/** Fields for update(): a dotted key is a path, and FieldValue sentinels pass through. */
export type WebhookFields = FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>;

/**
 * A webhook as stored: the document id next to the untouched document. Never
 * merged, because a document may hold an `id` field of its own and the readers
 * do not agree on which one wins. Each caller keeps its own rule.
 *
 * `data` is typed as the settings but is not validated: it is whatever the
 * document holds, including fields the type does not name.
 */
export interface WebhookRow {
  id: string;
  data: WebhookSettings;
}

const rowFromDoc = (doc: FirebaseFirestore.QueryDocumentSnapshot): WebhookRow =>
  ({ id: doc.id, data: doc.data() as WebhookSettings });

const rowsOf = async (query: FirebaseFirestore.Query): Promise<WebhookRow[]> =>
  (await query.get()).docs.map(rowFromDoc);

const countOf = async (query: FirebaseFirestore.Query): Promise<number> =>
  (await query.count().get()).data().count;

/**
 * The reference of a webhook, for code that hands references on (a guarded
 * batcher, a transaction's getAll and update). No read, no write.
 *
 * Looked up on every call, never held: the tests swap the client's methods.
 */
export const webhookRef = (id: string): FirebaseFirestore.DocumentReference =>
  firestore.collection(WEBHOOKS_COLLECTION).doc(id);

const accountWebhooks = (accountId: string): FirebaseFirestore.Query =>
  firestore.collection(WEBHOOKS_COLLECTION).where("userId", "==", accountId);

// ── Reads ───────────────────────────────────────────────────────────────────

/** One webhook, or null when there is none. One read. */
export async function getWebhookById(id: string): Promise<WebhookRow | null> {
  const snap = await webhookRef(id).get();
  return snap.exists ? { id: snap.id, data: snap.data() as WebhookSettings } : null;
}

/** Every webhook of the account, on or off, in no promised order. One read per webhook, at least one. */
export function listWebhooksForAccount(accountId: string): Promise<WebhookRow[]> {
  return rowsOf(accountWebhooks(accountId));
}

/**
 * The account's webhooks that are switched on (`enabled` is true), in no
 * promised order. One read per webhook, at least one. A webhook with no
 * `enabled` field is never found.
 */
export function listEnabledWebhooksForAccount(accountId: string): Promise<WebhookRow[]> {
  return rowsOf(accountWebhooks(accountId).where("enabled", "==", true));
}

/** Every webhook that is switched on, of every account. One read per webhook, at least one. */
export function listAllEnabledWebhooks(): Promise<WebhookRow[]> {
  return rowsOf(firestore.collection(WEBHOOKS_COLLECTION).where("enabled", "==", true));
}

/**
 * Every webhook of these accounts, in one query. One read per webhook, at
 * least one. `accountIds` goes into an `in` filter: the caller chunks it to
 * Firestore's limit (30) and never passes an empty list, which Firestore
 * refuses.
 */
export function listWebhooksForAccounts(accountIds: string[]): Promise<WebhookRow[]> {
  return rowsOf(firestore.collection(WEBHOOKS_COLLECTION).where("userId", "in", accountIds));
}

/**
 * Which of these webhook ids exist and belong to the account. One read per
 * webhook found, at least one. Ids of other accounts and ids that do not exist
 * are left out, with no error.
 *
 * `ids` goes into an `in` filter on the document id: the caller chunks it
 * (10 at a time today) and never passes an empty list, which Firestore
 * refuses. Each id must be a plain document id, with no slash.
 */
export async function listOwnedWebhookIds(accountId: string, ids: string[]): Promise<string[]> {
  const snapshot = await accountWebhooks(accountId).where("__name__", "in", ids).get();
  return snapshot.docs.map((doc) => doc.id);
}

// ── Counts ──────────────────────────────────────────────────────────────────
// An aggregation: one read per 1,000 documents counted, at least one.

/** How many webhooks there are, over every account. */
export function countAllWebhooks(): Promise<number> {
  return countOf(firestore.collection(WEBHOOKS_COLLECTION));
}

/** How many webhooks are switched on, over every account. */
export function countEnabledWebhooks(): Promise<number> {
  return countOf(firestore.collection(WEBHOOKS_COLLECTION).where("enabled", "==", true));
}

/** How many webhooks the account has, on or off. */
export function countWebhooksForAccount(accountId: string): Promise<number> {
  return countOf(accountWebhooks(accountId));
}

// ── Writes ──────────────────────────────────────────────────────────────────

/** A write batch for `updateWebhookFields` and `deleteWebhookDoc`. The caller commits it. */
export function newWebhookBatch(): FirebaseFirestore.WriteBatch {
  return firestore.batch();
}

/**
 * Create a webhook with add(): Firestore picks the id, which comes back. One
 * write. The document is stored as given, so no `id` field is added to it.
 */
export async function addWebhook(data: NewWebhook): Promise<string> {
  const ref = await firestore.collection(WEBHOOKS_COLLECTION).add(data);
  return ref.id;
}

/**
 * Change fields of one webhook with update(): dotted keys are paths, fields
 * not named stay, and it fails when the webhook does not exist. One write.
 *
 * With a batch nothing is written here: the change joins the batch and counts
 * when the caller commits it.
 */
export function updateWebhookFields(id: string, fields: WebhookFields): Promise<FirebaseFirestore.WriteResult>;
export function updateWebhookFields(id: string, fields: WebhookFields, batch: FirebaseFirestore.WriteBatch): void;
export function updateWebhookFields(
  id: string,
  fields: WebhookFields,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.update(webhookRef(id), fields);
    return;
  }
  return webhookRef(id).update(fields);
}

/**
 * Delete one webhook. One write, and no error when it is already gone.
 *
 * With a batch nothing is deleted here: the delete joins the batch and counts
 * when the caller commits it.
 */
export function deleteWebhookDoc(id: string): Promise<FirebaseFirestore.WriteResult>;
export function deleteWebhookDoc(id: string, batch: FirebaseFirestore.WriteBatch): void;
export function deleteWebhookDoc(
  id: string,
  batch?: FirebaseFirestore.WriteBatch,
): Promise<FirebaseFirestore.WriteResult> | void {
  if (batch) {
    batch.delete(webhookRef(id));
    return;
  }
  return webhookRef(id).delete();
}
