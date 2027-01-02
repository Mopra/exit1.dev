// ============================================================================
// WEBHOOK RETRY QUEUE, DATA ACCESS (collection `webhookRetryQueue`)
//
// The place for reading and writing waiting webhook alerts. No rules here (see
// webhook-queue-policy.ts) and no sending (see alert-webhook.ts). Every
// function says what it costs.
//
// Document ids start with the time of the alert, so a filter on one field
// returns the oldest first (Firestore sorts ties by id) with no extra index.
//
// Both runners empty this queue. Whoever sends a document claims it first with
// a precondition on its update time, so an alert is never sent twice.
// ============================================================================
import { getFirestore, Timestamp, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { CONFIG } from './config';
import type { SerializedWebsite, SSLCertificateData } from './alert-helpers';
import type { WebhookEvent, WebhookSettings } from './types';
import type { WebhookQueueChannel } from './webhook-queue-policy';

export interface WebhookRetryRecord {
  deliveryId: string;
  userId: string;
  eventType: WebhookEvent;
  channel: WebhookQueueChannel;
  /** Sends already made. 0 when the alert joined the queue without one. */
  attempt: number;
  nextAttemptAt: Timestamp;
  /** When the alert happened. */
  createdAt: Timestamp;
  updatedAt: Timestamp;
  expireAt: Timestamp;
  /** Which webhook it waits for. Absent on documents from before 2027. */
  webhookKey?: string;
  /** See webhookOrderKey. Absent on documents from before 2027. */
  orderKey?: string;
  /** status and ssl only. */
  website?: SerializedWebsite;
  previousStatus?: string | null;
  sslCertificate?: SSLCertificateData | null;
  /** domain and dns only: what their sender needs to build the message again. */
  payload?: Record<string, unknown>;
  webhook: WebhookSettings;
  lastError?: string;
  isRateLimited?: boolean;
}

export type QueuedWebhookAlert = QueryDocumentSnapshot<WebhookRetryRecord>;

const queue = () =>
  getFirestore().collection(CONFIG.WEBHOOK_RETRY_COLLECTION) as FirebaseFirestore.CollectionReference<WebhookRetryRecord>;

/** Someone else changed or removed the document first. */
const isLostRace = (error: unknown): boolean => {
  const code = (error as { code?: number | string })?.code;
  return code === 9 || code === 5 || code === 'failed-precondition' || code === 'not-found';
};

const wonRace = async (write: Promise<unknown>): Promise<boolean> => {
  try {
    await write;
    return true;
  } catch (error) {
    if (isLostRace(error)) return false;
    throw error;
  }
};

// ── Reads ───────────────────────────────────────────────────────────────────

/** Alerts whose time has come. One read each, at least one. */
export async function listDueAlerts(now: number, limit: number): Promise<QueuedWebhookAlert[]> {
  const snap = await queue().where('nextAttemptAt', '<=', Timestamp.fromMillis(now)).orderBy('nextAttemptAt').limit(limit).get();
  return snap.docs;
}

/** The oldest alerts waiting for one webhook, due or not. One read each, at least one. */
export async function listWaitingForWebhook(webhookKey: string, limit: number): Promise<QueuedWebhookAlert[]> {
  return (await queue().where('webhookKey', '==', webhookKey).limit(limit).get()).docs;
}

/** The alerts waiting for one webhook about one check, oldest first. One read each, at least one. */
export async function listWaitingForCheck(orderKey: string): Promise<QueuedWebhookAlert[]> {
  return (await queue().where('orderKey', '==', orderKey).get()).docs;
}

// ── Writes ──────────────────────────────────────────────────────────────────

/** Add one alert and take out the ones it replaces. One write each. */
export async function addWaitingAlert(record: WebhookRetryRecord, replaces: string[]): Promise<void> {
  const batch = getFirestore().batch();
  for (const id of replaces) batch.delete(queue().doc(id));
  batch.create(queue().doc(record.deliveryId), record);
  await batch.commit();
}

/** Take the document for one send, until `until`. False when the other runner was first. One write. */
export function claimAlert(doc: QueuedWebhookAlert, until: number): Promise<boolean> {
  return wonRace(doc.ref.update({ nextAttemptAt: Timestamp.fromMillis(until) }, { lastUpdateTime: doc.updateTime }));
}

/** Move the next try of an alert. Does nothing when the document has changed since it was read. One write. */
export function parkAlert(doc: QueuedWebhookAlert, until: number): Promise<boolean> {
  return wonRace(doc.ref.update({ nextAttemptAt: Timestamp.fromMillis(until) }, { lastUpdateTime: doc.updateTime }));
}

/** Store a failed try of a claimed document. One write. */
export function rescheduleAlert(
  doc: QueuedWebhookAlert,
  fields: { attempt: number; lastError: string; isRateLimited: boolean; nextAttemptAt: number },
): Promise<boolean> {
  return wonRace(doc.ref.update({
    ...fields,
    nextAttemptAt: Timestamp.fromMillis(fields.nextAttemptAt),
    updatedAt: Timestamp.now(),
  }));
}

/**
 * Remove alerts that are done and wake the next one in the same commit, so a
 * restart in between cannot leave it parked. One write each.
 */
export async function removeAlerts(done: string[], next?: QueuedWebhookAlert, wakeAt = Date.now()): Promise<void> {
  const remove = (wake: boolean) => {
    const batch = getFirestore().batch();
    for (const id of done) batch.delete(queue().doc(id));
    if (wake && next) batch.update(next.ref, { nextAttemptAt: Timestamp.fromMillis(wakeAt) });
    return batch.commit();
  };
  // `next` may have been replaced by a newer alert since it was read.
  if (!(await wonRace(remove(true)))) await remove(false);
}

/** Remove everything that waits for one webhook. One read and one write each. */
export async function clearWaitingForWebhook(webhookKey: string): Promise<number> {
  const PAGE = 400;
  let removed = 0;
  for (;;) {
    const docs = await listWaitingForWebhook(webhookKey, PAGE);
    if (docs.length > 0) await removeAlerts(docs.map((doc) => doc.id));
    removed += docs.length;
    if (docs.length < PAGE) return removed;
  }
}
