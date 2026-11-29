/**
 * Server-side GA4 `purchase` for the first real charge on a Clerk subscription.
 *
 * Every paid plan starts with a free trial, so the browser only knows about a
 * trial start (`trial_start`). The moment a trial turns into money is a Clerk
 * `paymentAttempt.*` webhook with status `paid` and a non-zero total. We send
 * that to GA4 through the Measurement Protocol, once per Clerk subscription:
 * the subscription id is both the Firestore idempotency marker and the GA4
 * `transaction_id`, so Clerk redeliveries and the created/updated pair for one
 * attempt book a single purchase. Renewals on the same subscription do not
 * count again; this measures trial-to-paid conversion, not recurring revenue.
 *
 * The pure parts (send rule, event body) are unit-tested in
 * __tests__/ga4-purchase.test.ts.
 */
import { createHash } from 'node:crypto';
import type { PaymentAttemptPayload } from './payment-failed-email';

export const GA4_MEASUREMENT_ID = 'G-TW8WXE2TZP';
const MP_ENDPOINT = 'https://www.google-analytics.com/mp/collect';

/** A paid, non-zero charge with a payer we can name. */
export function shouldSendPurchase(type: string, a: PaymentAttemptPayload): boolean {
  if (type !== 'paymentAttempt.created' && type !== 'paymentAttempt.updated') return false;
  if (a.status !== 'paid' || typeof a.id !== 'string') return false;
  if (!payerKey(a)) return false;
  return (a.totals?.grand_total?.amount ?? 0) > 0;
}

/** Billing payer: the organization when an org pays, else the user. */
export function payerKey(a: PaymentAttemptPayload): string | null {
  return a.payer?.organization_id || a.payer?.user_id || null;
}

/**
 * GA4 needs a client_id. The browser's _ga cookie is not known here, so derive
 * a stable pseudo client id from the payer. user_id carries the real identity.
 */
export function pseudoClientId(payer: string): string {
  const h = createHash('sha256').update(payer).digest();
  return `${h.readUInt32BE(0)}.${h.readUInt32BE(4)}`;
}

export function buildPurchaseEvent(opts: {
  attempt: PaymentAttemptPayload;
  transactionId: string;
}): Record<string, unknown> {
  const a = opts.attempt;
  const payer = payerKey(a) as string;
  const g = a.totals?.grand_total;
  const value = Math.round(g?.amount ?? 0) / 100;
  const currency = (g?.currency || 'USD').toUpperCase();
  const items = (a.subscription_items ?? [])
    .filter((i) => i.plan)
    .map((i) => ({
      item_id: i.plan?.slug || i.plan?.name || 'plan',
      item_name: i.plan?.name || i.plan?.slug || 'plan',
      item_category: 'plan',
      item_variant: i.plan_period ?? undefined,
      price: Math.round(i.amount?.amount ?? g?.amount ?? 0) / 100,
      quantity: 1,
    }));
  const body: Record<string, unknown> = {
    client_id: pseudoClientId(payer),
    events: [{
      name: 'purchase',
      params: {
        transaction_id: opts.transactionId,
        value,
        currency,
        charge_type: a.charge_type ?? 'unknown',
        payment_attempt_id: a.id,
        items,
        // Keeps the event out of "(not set)" engagement filters in GA4 reports.
        engagement_time_msec: 1,
      },
    }],
  };
  if (a.payer?.user_id) body.user_id = a.payer.user_id;
  if (typeof a.paid_at === 'number' && a.paid_at > 0) {
    // GA4 accepts backdating up to 72 hours.
    const ageMs = Date.now() - a.paid_at;
    if (ageMs >= 0 && ageMs < 72 * 3600 * 1000) body.timestamp_micros = a.paid_at * 1000;
  }
  return body;
}

export async function sendMeasurementProtocol(
  apiSecret: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number }> {
  const url = `${MP_ENDPOINT}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${encodeURIComponent(apiSecret)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // /mp/collect answers 2xx for anything well-formed and never reports
  // validation errors; /debug/mp/collect is the place to check a payload.
  return { ok: res.ok, status: res.status };
}
