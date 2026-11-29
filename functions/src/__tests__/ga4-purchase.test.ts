import test from "node:test";
import assert from "node:assert/strict";

import { buildPurchaseEvent, payerKey, pseudoClientId, shouldSendPurchase } from "../ga4-purchase";
import type { PaymentAttemptPayload } from "../payment-failed-email";

const paid: PaymentAttemptPayload = {
  id: "pa_1",
  status: "paid",
  charge_type: "recurring",
  payer: { user_id: "user_1" },
  totals: { grand_total: { amount: 900, currency: "usd" } },
  subscription_items: [{ plan: { name: "Nano", slug: "nano" }, plan_period: "month", amount: { amount: 900 } }],
};

test("sends only for a paid, non-zero charge", () => {
  assert.equal(shouldSendPurchase("paymentAttempt.updated", paid), true);
  assert.equal(shouldSendPurchase("paymentAttempt.created", paid), true);
  assert.equal(shouldSendPurchase("paymentAttempt.updated", { ...paid, status: "pending" }), false);
  assert.equal(shouldSendPurchase("paymentAttempt.updated", { ...paid, status: "failed" }), false);
  assert.equal(shouldSendPurchase("paymentAttempt.updated", { ...paid, totals: { grand_total: { amount: 0 } } }), false);
  assert.equal(shouldSendPurchase("paymentAttempt.updated", { ...paid, id: undefined }), false);
  assert.equal(shouldSendPurchase("paymentAttempt.updated", { ...paid, payer: null }), false);
  assert.equal(shouldSendPurchase("subscription.active", paid), false);
});

test("an org payer wins over the user", () => {
  assert.equal(payerKey({ payer: { user_id: "u", organization_id: "org" } }), "org");
  assert.equal(payerKey({ payer: { user_id: "u" } }), "u");
});

test("pseudo client id is stable and GA-shaped", () => {
  assert.equal(pseudoClientId("user_1"), pseudoClientId("user_1"));
  assert.notEqual(pseudoClientId("user_1"), pseudoClientId("user_2"));
  assert.match(pseudoClientId("user_1"), /^\d+\.\d+$/);
});

test("builds a purchase keyed on the transaction id", () => {
  const body = buildPurchaseEvent({ attempt: paid, transactionId: "sub_1" }) as {
    user_id: string;
    events: Array<{ name: string; params: Record<string, unknown> }>;
    timestamp_micros?: number;
  };
  assert.equal(body.user_id, "user_1");
  const ev = body.events[0];
  assert.equal(ev.name, "purchase");
  assert.equal(ev.params.transaction_id, "sub_1");
  assert.equal(ev.params.value, 9);
  assert.equal(ev.params.currency, "USD");
  assert.deepEqual((ev.params.items as Array<Record<string, unknown>>)[0], {
    item_id: "nano",
    item_name: "Nano",
    item_category: "plan",
    item_variant: "month",
    price: 9,
    quantity: 1,
  });
  assert.equal(body.timestamp_micros, undefined);
});

test("backdates to paid_at only inside GA4's 72 hour window", () => {
  const recent = Date.now() - 60_000;
  const b1 = buildPurchaseEvent({ attempt: { ...paid, paid_at: recent }, transactionId: "s" });
  assert.equal(b1.timestamp_micros, recent * 1000);
  const old = Date.now() - 4 * 24 * 3600 * 1000;
  const b2 = buildPurchaseEvent({ attempt: { ...paid, paid_at: old }, transactionId: "s" });
  assert.equal(b2.timestamp_micros, undefined);
});
