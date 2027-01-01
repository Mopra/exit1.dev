// The rules of the webhook retry queue. Pure: takes what is waiting and the
// clock, returns a decision. The queue itself is in webhook-queue-repo.ts and
// the sending in alert-webhook.ts.
//
// One webhook's alerts leave in the order they happened. Only the oldest one
// (the head) is tried while the receiver is down, the rest wait behind it, so
// a long outage costs one request per try and not one per alert.
import { OWED_UP_MAX_AGE_MS } from './alert-retry-flags';
import type { WebhookEvent } from './types';

/** status and ssl rebuild their message from the check, domain and dns from a stored payload. */
export type WebhookQueueChannel = 'status' | 'ssl' | 'domain' | 'dns';

export interface WaitingAlert {
  id: string;
  eventType: WebhookEvent;
  createdAt: number;
}

/** DNS changes are each news of their own, but a record that keeps rotating must not fill the queue. */
export const MAX_WAITING_DNS_ALERTS = 5;

/** Alerts that must keep their order: same webhook, same check, same kind. */
export const webhookOrderKey = (webhookKey: string, channel: WebhookQueueChannel, checkId: string): string =>
  `${webhookKey}|${channel}|${checkId}`;

/**
 * What a new alert does to the ones already waiting for the same webhook and
 * check. `waiting` is oldest first. `replaces` are ids to take out.
 *
 * Status follows the retry flags of the other channels: a check that goes down
 * again makes the earlier, finished outage old news. So at most one DOWN and
 * its UP wait per check, however much it flapped while the receiver was away.
 */
export function planQueueEntry(
  waiting: WaitingAlert[],
  channel: WebhookQueueChannel,
  eventType: WebhookEvent,
): { queue: boolean; replaces: string[] } {
  if (channel === 'status') {
    if (waiting.at(-1)?.eventType === eventType) return { queue: false, replaces: [] };
    return { queue: true, replaces: eventType === 'website_up' ? [] : waiting.map((a) => a.id) };
  }
  if (channel === 'dns') {
    return { queue: true, replaces: waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING_DNS_ALERTS + 1)).map((a) => a.id) };
  }
  // A newer notice of the same kind has the right number of days in it.
  return { queue: true, replaces: waiting.filter((a) => a.eventType === eventType).map((a) => a.id) };
}

/**
 * The outage that started with `down` is over, its UP waits too, and that UP
 * is older than any channel still sends (see isOwedUpTooOld). Returns the id of
 * that UP: both can go. A DOWN with no UP is still true and always stays.
 */
export function finishedOutageTooOld(down: WaitingAlert, waiting: WaitingAlert[], now: number): string | null {
  if (down.eventType !== 'website_down') return null;
  const up = waiting.find((a) => a.eventType === 'website_up' && a.createdAt >= down.createdAt);
  return up && now - up.createdAt > OWED_UP_MAX_AGE_MS ? up.id : null;
}

/** Alerts given up within this time of each other count as one failure of the receiver. */
export const GIVE_UP_EPISODE_MS = 12 * 60 * 60 * 1000;

/**
 * Counts an alert that used all its tries. A webhook is switched off after
 * `threshold` such episodes with no delivery in between, which takes a day at
 * the least. Three alerts in one short outage of the receiver are one episode.
 *
 * A count with no time is from before 2027 and was per alert: it starts over.
 */
export function countGivenUpAlert(
  stored: { count?: number | null; countedAt?: number | null },
  now: number,
  threshold: number,
): { count: number; countedAt: number; switchOff: boolean } {
  const countedAt = Number(stored.countedAt) || 0;
  const count = countedAt > 0 ? Number(stored.count) || 0 : 0;
  if (count > 0 && now - countedAt < GIVE_UP_EPISODE_MS) return { count, countedAt, switchOff: false };
  return { count: count + 1, countedAt: now, switchOff: count + 1 >= threshold };
}
