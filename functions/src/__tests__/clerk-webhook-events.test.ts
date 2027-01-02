// Runs the real webhook on signed events, against an in-memory Firestore and a
// stubbed Clerk. The payloads have the shape Clerk really sends: the user is in
// `data.payer.user_id`, `data.id` is the subscription, and a personal payer has
// an empty `organization_id`.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Webhook } from "svix";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

const SECRET = `whsec_${Buffer.from("a secret only this test knows").toString("base64")}`;
const USER = "user_1";
const DAY = 24 * 60 * 60 * 1000;

process.env.CLERK_WEBHOOK_SECRET = SECRET;
installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { clerkWebhook } = require("../clerk-webhook") as typeof import("../clerk-webhook");
const { handlePlanDowngrade, enforceTierCeiling } = require("../plan-enforcement") as typeof import("../plan-enforcement");
const { PlanHoldError } = require("../plan-hold-policy") as typeof import("../plan-hold-policy");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

async function send(type: string, data: object, secret = SECRET): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify({ type, object: "event", data });
  const at = new Date(Date.now());
  const headers = {
    "svix-id": "msg_1",
    "svix-timestamp": String(Math.floor(at.getTime() / 1000)),
    "svix-signature": new Webhook(secret).sign("msg_1", at, body),
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(answer: Record<string, unknown>) { resolve({ status: this.statusCode, body: answer }); return this; },
      on() { return this; }, setHeader() { return this; }, getHeader() { return undefined; },
    };
    const req = { method: "POST", headers, rawBody: Buffer.from(body), body: JSON.parse(body) };
    Promise.resolve((clerkWebhook as unknown as (q: unknown, s: unknown) => unknown)(req, res)).catch(reject);
  });
}

const subscription = (items: unknown[], payer: object = { user_id: USER, organization_id: "" }) => ({
  object: "commerce_subscription", id: "csub_1", status: "active", payer_id: "cpayer_1",
  payer: { id: "cpayer_1", email: "someone@example.com", ...payer }, items,
});

const enabledChecks = () => db.ids("checks").filter((id) => db.peek("checks", id)?.disabled === false).length;

beforeEach(() => {
  db.reset();
  resetClerk();
  db.put("users", USER, { tier: "indie", subscribedPlanKey: "indie", tierSource: "clerk" });
  for (let i = 0; i < 99; i++) {
    db.put("checks", `c${i}`, { userId: USER, disabled: false, checkFrequency: 1, createdAt: i, userTier: "indie" });
  }
});

// Ended longer ago than the wait after the end of a plan (RECENT_END_MS).
const AGO = Date.now() - 20 * 60 * 1000;
const ended = subscription([
  item("indie", "ended", { period_end: AGO, updated_at: AGO }),
  item("free_user", "active", { period_end: null }),
]);

test("a plan that ended a moment ago is not cut yet: Clerk is asked to deliver the event again", async () => {
  const justEnded = subscription([item("indie", "ended"), item("free_user", "active", { period_end: null })]);
  const answer = await send("subscription.updated", justEnded);
  assert.equal(answer.status, 500, "any status outside 2xx makes Svix deliver again");
  assert.deepEqual([db.peek("users", USER)?.tier, enabledChecks()], ["indie", 99]);
  assert.equal(db.peek("users", USER)?.planEnforcementFrom, "indie");
  // The redelivery after the wait carries the same payload.
  const now = Date.now;
  Date.now = () => now() + 35 * 60 * 1000;
  try {
    assert.equal((await send("subscription.updated", justEnded)).body.outcome, "enforced");
  } finally {
    Date.now = now;
  }
  assert.deepEqual([db.peek("users", USER)?.tier, enabledChecks()], ["free", 50]);
});

test("an ended plan cuts the payer back to Free and writes nothing under the subscription's id", async () => {
  const answer = await send("subscription.active", ended);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.outcome, "enforced");
  assert.deepEqual(db.ids("users"), [USER]);
  assert.equal(db.peek("users", USER)?.tier, "free");
  assert.equal(enabledChecks(), 50);
  assert.equal(db.peek("checks", "c98")?.checkFrequency, 5);
});

test("the same event on an account on hold changes no monitor; once the hold is over the next event does", async () => {
  db.put("users", USER, { ...db.peek("users", USER), planHoldUntil: Date.now() + DAY });
  assert.equal((await send("subscription.active", ended)).body.outcome, "on_hold");
  assert.equal(enabledChecks(), 99);
  assert.equal(db.peek("checks", "c98")?.checkFrequency, 1);
  db.put("users", USER, { ...db.peek("users", USER), planHoldUntil: Date.now() - 1 });
  await send("subscription.updated", subscription([]));
  assert.equal(enabledChecks(), 50);
});

test("a Free account over its limits is not cut back by an event about nothing it lost", async () => {
  db.put("users", USER, { tier: "free", subscribedPlanKey: "free_user", tierSource: "clerk" });
  const old = item("indie", "ended", { period_end: Date.now() - 40 * DAY, updated_at: Date.now() - 40 * DAY });
  assert.equal((await send("subscription.updated", subscription([old]))).body.outcome, "free_account");
  assert.equal(enabledChecks(), 99);
});

test("no enforcement function gets past a hold", async () => {
  db.put("users", USER, { tier: "free", planHoldUntil: Date.now() + DAY });
  await assert.rejects(handlePlanDowngrade(USER), PlanHoldError);
  await assert.rejects(enforceTierCeiling(USER, "nano"), PlanHoldError);
  assert.equal(enabledChecks(), 99);
});

test("no payer, a payer that is not a user, or an organization: nothing is looked up or written", async () => {
  for (const payer of [{ user_id: "" }, { user_id: "csub_1" }, { user_id: "", organization_id: "org_1" }]) {
    const answer = await send("subscription.updated", subscription([], payer));
    assert.deepEqual([answer.status, answer.body.processed], [200, false]);
  }
  assert.equal(clerk.calls, 0);
  assert.deepEqual(db.ids("users"), [USER]);
  assert.equal(enabledChecks(), 99);
});

// ── user.deleted ────────────────────────────────────────────────────────────

const deleted = { id: USER, object: "user", deleted: true };
// Both instances have to be asked before somebody counts as gone.
const withBothKeys = (t: { after(fn: () => void): void }) => {
  process.env.CLERK_SECRET_KEY_DEV = "sk_test_dev";
  t.after(() => { process.env.CLERK_SECRET_KEY_DEV = ""; });
};

test("user.deleted: the data goes once Clerk answers 404, and a second event finds nothing to do", async (t) => {
  withBothKeys(t);
  clerk.users = "not_found";
  db.put("checks", "other", { userId: "user_2", disabled: false });
  db.put("emailRateLimits", `${USER}__c1__website_down__1`, { userId: USER });
  db.put("emailRateLimits", "user_10__c1__website_down__1", { userId: "user_10" });
  db.put("teamMembers", `user_2_${USER}`, { ownerUid: "user_2", memberUid: USER });
  assert.equal((await send("user.deleted", deleted)).status, 200);
  assert.deepEqual(db.ids("users"), []);
  assert.deepEqual(db.ids("checks"), ["other"]);
  assert.deepEqual(db.ids("emailRateLimits"), ["user_10__c1__website_down__1"]);
  assert.deepEqual(db.ids("teamMembers"), []);
  assert.equal((await send("user.deleted", deleted)).status, 200);
  assert.deepEqual(db.ids("checks"), ["other"]);
});

test("user.deleted: nothing goes while Clerk still knows the user, or does not answer", async (t) => {
  withBothKeys(t);
  assert.equal((await send("user.deleted", deleted)).status, 500);
  clerk.users = "error";
  assert.equal((await send("user.deleted", deleted)).status, 500);
  assert.equal(enabledChecks(), 99);
  assert.deepEqual(db.ids("users"), [USER]);
});

test("user.deleted: a wrong signature or an id that is not a user's does nothing", async (t) => {
  withBothKeys(t);
  clerk.users = "not_found";
  const forged = `whsec_${Buffer.from("somebody else's secret here").toString("base64")}`;
  assert.equal((await send("user.deleted", deleted, forged)).status, 401);
  for (const id of [undefined, "csub_1", "user_", "user_1/x"]) assert.equal((await send("user.deleted", { ...deleted, id })).status, 200);
  assert.equal(clerk.calls, 0);
  assert.equal(enabledChecks(), 99);
});

test("user.deleted: the number of queries does not grow with the number of monitors", async (t) => {
  withBothKeys(t);
  clerk.users = "not_found";
  db.reads.length = 0;
  await send("user.deleted", deleted);
  assert.ok(db.reads.length < 40, `${db.reads.length} queries`);
});

// ── Buying while a cut-back runs ────────────────────────────────────────────

const PRO = [item("pro", "active"), item("free_user", "upcoming", { period_end: null })];
const bought = subscription(PRO);
const lookupsOf = (run: (nth: number) => unknown) => {
  let nth = 0;
  clerk.onBilling = () => run(++nth);
};

test("event A saw Free twice and is pruning, Pro is bought, event B stores it: nothing stays pruned", async () => {
  // More than one batch, so A is halfway when the purchase lands.
  for (let i = 99; i < 450; i++) db.put("checks", `c${i}`, { userId: USER, disabled: false, checkFrequency: 1, createdAt: i, userTier: "indie" });
  let answerB: { status: number; body: Record<string, unknown> } | undefined;
  db.beforeNextCommitTo("check_edits", async () => {
    // A's first batch is about to commit. Let it, and have B arrive before the second.
    db.beforeNextCommitTo("check_edits", async () => {
      assert.ok(enabledChecks() < 450, "A has started");
      clerk.items = PRO;
      answerB = await send("subscription.active", bought);
    });
  });
  const answerA = await send("subscription.updated", ended);
  assert.equal(answerB?.status, 200);
  assert.equal(answerA.status, 500, "A is delivered again");
  assert.equal(db.peek("users", USER)?.tier, "pro");
  assert.equal(enabledChecks(), 450);
  assert.equal(db.peek("checks", "c0")?.checkFrequency, 1);
  assert.equal((await send("subscription.updated", ended)).status, 200);
  assert.equal(enabledChecks(), 450);
  assert.equal(db.peek("users", USER)?.planEnforcementFrom, null);
});

test("event A saw Free twice, event B confirms the plan before A stores: A stores nothing", async () => {
  lookupsOf(async (nth) => {
    if (nth !== 2) return;
    clerk.onBilling = null;
    const free = clerk.items;
    clerk.items = [item("indie", "active")];
    assert.equal((await send("subscription.active", bought)).body.outcome, "unchanged");
    clerk.items = free;
  });
  assert.equal((await send("subscription.updated", ended)).status, 500);
  assert.equal(db.peek("users", USER)?.tier, "indie");
  assert.equal(enabledChecks(), 99);
});

test("a restore that failed halfway is finished on redelivery", async () => {
  await send("subscription.active", ended);
  assert.equal(enabledChecks(), 50);
  clerk.items = PRO;
  db.beforeNextCommitTo("check_edits", async () => { throw new Error("firestore down"); });
  assert.equal((await send("subscription.active", bought)).status, 500);
  assert.equal((await send("subscription.active", bought)).status, 200);
  assert.equal(enabledChecks(), 99);
  assert.equal((await send("subscription.active", bought)).body.outcome, "unchanged");
});

test("on hold nothing is cut, also when the hold is set while the cut-back runs", async () => {
  db.beforeNextCommitTo("checks", async () => db.put("users", USER, { ...db.peek("users", USER), planHoldUntil: Date.now() + DAY }));
  assert.equal((await send("subscription.active", ended)).body.outcome, "on_hold");
  assert.equal(enabledChecks(), 99);
});
