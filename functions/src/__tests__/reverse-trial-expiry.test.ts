// The hourly job that ends the no-card week, against an in-memory Firestore and
// a stubbed Clerk. The question is always: can it cut back somebody who pays?

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, FREE, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { runReverseTrialExpiry } = require("../reverse-trial") as typeof import("../reverse-trial");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);
const USER = "user_1";
const HOUR = 60 * 60 * 1000;

const account = () => db.peek("users", USER)!;
const running = () => db.ids("checks").filter((id) => db.peek("checks", id)?.disabled === false).length;
const untouched = () => {
  assert.equal(running(), 60);
  assert.equal(db.peek("checks", "c59")?.checkFrequency, 1);
  assert.equal(account().reverseTrialOutcome === "free", false);
};

beforeEach(() => {
  db.reset();
  resetClerk();
  db.put("users", USER, {
    tier: "nano", tierSource: "reverse_trial", tierUpdatedAt: 5,
    reverseTrialStartedAt: Date.now() - 170 * HOUR, reverseTrialEndsAt: Date.now() - 1000,
  });
  for (let i = 0; i < 60; i++) db.put("checks", `c${i}`, { userId: USER, disabled: false, checkFrequency: 1, createdAt: i });
});

test("really Free: cut back once, after two looks", async () => {
  const result = await runReverseTrialExpiry();
  assert.equal(result.downgraded, 1);
  assert.equal(clerk.billingCalls, 2);
  assert.equal(running(), 50);
  assert.deepEqual([account().tier, account().reverseTrialOutcome], ["free", "free"]);
});

const DOUBT: Array<[string, () => void]> = [
  ["the metadata read fails", () => { clerk.users = "error"; }],
  ["billing fails", () => { clerk.billing = "error"; }],
  ["Clerk does not answer", () => { clerk.users = "hangs"; }],
  ["a first charge is settling", () => { clerk.items = [...FREE, item("pro", "incomplete", { created_at: Date.now() - 1000 })]; }],
  ["nothing runs at all", () => { clerk.items = []; }],
  ["a plan we do not know runs", () => { clerk.items = [item("enterprise", "active")]; }],
  ["they pay between the two looks", () => { clerk.onBilling = (nth) => { if (nth === 2) clerk.items = [item("pro", "active")]; }; }],
  ["the grant comes between the two looks", () => { clerk.onBilling = (nth) => { if (nth === 1) clerk.metadata = { lifetimeNano: true }; }; }],
];
for (const [name, arrange] of DOUBT) {
  test(`left alone until the next run: ${name}`, async () => {
    arrange();
    const result = await runReverseTrialExpiry();
    assert.equal(result.retried, 1);
    assert.equal(account().reverseTrialExpiredAt, undefined);
    untouched();
  });
}

test("a lifetime grant given during the week keeps Pro", async () => {
  clerk.metadata = { lifetimeNano: true };
  assert.equal((await runReverseTrialExpiry()).keptPaid, 1);
  assert.equal(account().tier, "pro");
  untouched();
});

const webhookStoresPro = () => db.put("users", USER, {
  ...account(), tier: "pro", tierSource: "clerk", tierUpdatedAt: Date.now(), reverseTrialConvertedAt: Date.now(),
});

test("the webhook stores a purchase after both looks: the job stores nothing", async () => {
  clerk.onBilling = (nth) => { if (nth === 2) webhookStoresPro(); };
  assert.equal((await runReverseTrialExpiry()).failed, 1);
  assert.equal(account().tier, "pro");
  untouched();
});

test("the purchase lands while the job cuts back: it stops, sends no mail and closes as paid next hour", async () => {
  db.beforeNextCommitTo("checks", async () => webhookStoresPro());
  const result = await runReverseTrialExpiry();
  assert.deepEqual([result.failed, result.downgraded, result.endedEmails + result.endedEmailsFailed], [1, 0, 0]);
  untouched();
  assert.equal((await runReverseTrialExpiry()).keptPaid, 1);
  assert.deepEqual([account().tier, account().reverseTrialOutcome], ["pro", "paid"]);
  untouched();
});

test("Indie bought and the webhook never came: cut to Indie, not to Free", async () => {
  clerk.items = [item("indie", "active")];
  db.put("checks", "c59", { ...db.peek("checks", "c59"), checkFrequency: 0.5 });
  assert.equal((await runReverseTrialExpiry()).keptPaid, 1);
  assert.deepEqual([account().tier, running(), db.peek("checks", "c59")?.checkFrequency], ["indie", 60, 1]);
  assert.equal(account().planEnforcementFrom, null);
});
