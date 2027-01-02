// The rules of the webhook retry queue. Pure: takes what is waiting and the
// clock, returns a decision. The queue itself is in webhook-queue-repo.ts and
// the sending in alert-webhook.ts.
//
// One webhook's alerts leave in the order they happened. Only the oldest one
// (the head) is tried while the receiver is down, the rest wait behind it, so
// a long outage costs one request per try and not one per alert.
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

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const FIRST_RETRY_MS = 5 * SECOND;
const SLOWEST_RETRY_MS = HOUR;

/**
 * How long to wait after a failed try, for an alert that happened `ageMs` ago:
 * a quarter of its age, at most an hour. So the tries are close together at
 * first, an alert is never later than the outage of the receiver plus a
 * quarter, and a whole day takes about 40 of them. The last try is at `giveUpMs`.
 */
export function webhookRetryDelay(ageMs: number, giveUpMs: number): number {
  const wait = Math.min(SLOWEST_RETRY_MS, Math.max(FIRST_RETRY_MS, ageMs / 4));
  return Math.max(0, Math.min(wait, giveUpMs - ageMs));
}

/** A new alert is a reason to try a receiver that is down again, if the last try was this long ago. */
export const KNOCK_AGAIN_MS = 5 * MINUTE;
const FRESH_MS = HOUR;

/** This alert joined the queue lately and has not had a retry of its own. */
export const isFreshAlert = (attempt: number, createdAt: number, now: number): boolean =>
  attempt <= 1 && now - createdAt < FRESH_MS;

const SUSPECT_AFTER_TRIES = 8;

/**
 * The receiver keeps answering this one alert with an error that does not say
 * "I am down" (429, 502, 503, 504) and is no lost connection. Then the message
 * may be the problem, and the alerts behind it deserve a try of their own.
 */
export const mayBeTheMessage = (tries: number, httpStatus: number | null | undefined): boolean =>
  tries >= SUSPECT_AFTER_TRIES && !!httpStatus && ![429, 502, 503, 504].includes(httpStatus);

/**
 * How late an alert goes out, in words, or null when it is on time. So nobody
 * takes an old outage for a new one.
 */
export function lateBy(occurredAt: number, now: number): string | null {
  const minutes = Math.round((now - occurredAt) / MINUTE);
  if (minutes < 10) return null;
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

/** Alerts given up within this time of each other count as one failure of the receiver. */
export const GIVE_UP_EPISODE_MS = 12 * 60 * 60 * 1000;

/**
 * Counts an alert that was tried for a whole day. A webhook is switched off
 * after `threshold` such episodes with no delivery in between: with the first
 * one after a day, that is two days at the least.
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
