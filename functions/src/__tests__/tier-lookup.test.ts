// A Clerk outage must not change anybody's plan. Runs the real tier functions
// against an in-memory Firestore and a stubbed Clerk.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, FREE, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const init = require("../init") as typeof import("../init");
const { LookupCooldown, LOOKUP_COOLDOWN_MS, OUTAGE_STREAK } = require("../lookup-cooldown") as typeof import("../lookup-cooldown");
const { isGoneFromClerk } = require("../clerk-entitlement") as typeof import("../clerk-entitlement");
/* eslint-enable @typescript-eslint/no-require-imports */

const { getUserTierDetailed, getUserTierLive, getUserPlanInfo, fetchTierFromClerkStrict } = init;
const db = new FakeFirestore();
db.install(init.firestore);

const DAY = 24 * 60 * 60 * 1000;
const STALE = Date.now() - DAY;
const trial = { reverseTrialStartedAt: Date.now() - DAY, reverseTrialEndsAt: Date.now() + DAY };

// The cool-down after a failure lives as long as the process, so every test has its own user.
let n = 0;
let USER = "";
const user = (doc: Record<string, unknown> | null) => { if (doc) db.put("users", USER, doc); };
const stored = () => db.peek("users", USER);

beforeEach(async () => {
  db.reset();
  resetClerk();
  // One good answer ends whatever outage the test before simulated.
  const now = Date.now;
  Date.now = () => now() + LOOKUP_COOLDOWN_MS + 1;
  await fetchTierFromClerkStrict("user_warmup");
  Date.now = now;
  resetClerk();
  USER = `user_t${++n}`;
});

const OUTAGES: Array<[string, Partial<typeof clerk>]> = [
  ["the metadata read fails", { users: "error" }],
  ["the billing read fails", { billing: "error" }],
  ["Clerk is rate limiting", { users: "rate_limited" }],
  ["Clerk does not answer", { users: "hangs" }],
  ["billing does not answer", { billing: "hangs" }],
  ["a running plan has no tier here", { items: [item("enterprise", "active")] }],
];
for (const [name, broken] of OUTAGES) {
  test(`${name}: a paying customer keeps the last known tier, and nothing is stored`, async () => {
    const doc = { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: STALE };
    user(doc);
    Object.assign(clerk, broken);
    assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: false });
    assert.equal(await getUserTierLive(USER), "pro");
    assert.deepEqual(await getUserPlanInfo(USER), { tier: "pro", subscribedPlanKey: "pro", isFounders: false });
    await assert.rejects(fetchTierFromClerkStrict(USER));
    assert.deepEqual(stored(), doc);
  });

  test(`${name}: a user with no tier on record gets a default that is marked and never stored`, async () => {
    user(null);
    Object.assign(clerk, broken);
    assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: true, confirmed: false });
    assert.equal(await getUserTierLive(USER), "free");
    assert.equal((await getUserPlanInfo(USER)).tier, "free");
    assert.equal(stored(), undefined);
  });
}

test("outage, trial week, no tier on record yet: the trial counts", async () => {
  user({ ...trial, tierUpdatedAt: 0 });
  clerk.users = "error";
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "nano", failedOpen: true, confirmed: false });
  assert.equal(await getUserTierLive(USER), "nano");
  assert.equal(stored()?.tier, undefined);
});

test("outage, trial week, tier on record: the trial counts; a week that ended is Free", async () => {
  user({ ...trial, tier: "nano", tierSource: "reverse_trial", tierUpdatedAt: STALE });
  clerk.users = "error";
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "nano", failedOpen: false, confirmed: false });
  user({ ...stored(), reverseTrialEndsAt: Date.now() - 1 });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: false });
});

test("after a failure Clerk is left alone for a moment, then asked again", async () => {
  user({ tier: "nano", tierUpdatedAt: STALE });
  clerk.users = "error";
  for (let i = 0; i < 20; i++) await getUserTierDetailed(USER);
  assert.equal(clerk.calls, 1);
  resetClerk();
  clerk.items = [item("pro", "active")];
  const now = Date.now;
  Date.now = () => now() + LOOKUP_COOLDOWN_MS + 1;
  try {
    assert.equal((await getUserTierDetailed(USER)).tier, "pro");
  } finally {
    Date.now = now;
  }
});

test("cool-down: one odd account blocks only itself, an outage blocks everybody, one answer ends it", () => {
  const c = new LookupCooldown();
  for (let i = 0; i < 10; i++) c.failed("odd", false, 0);
  assert.deepEqual([c.blocked("odd", 1), c.blocked("other", 1)], [true, false]);
  for (let i = 0; i < OUTAGE_STREAK; i++) c.failed(`u${i}`, true, 0);
  assert.deepEqual([c.blocked("other", 1), c.blocked("other", LOOKUP_COOLDOWN_MS)], [true, false]);
  c.succeeded("other");
  c.failed("u9", true, LOOKUP_COOLDOWN_MS);
  assert.equal(c.blocked("other", LOOKUP_COOLDOWN_MS + 1), false);
});

// ── An answer that is not settled ───────────────────────────────────────────

const MINUTE = 60 * 1000;
const endedAgo = (slug: string, ms: number) => item(slug, "ended", { period_end: Date.now() - ms, updated_at: Date.now() - ms });

// Clerk answers, but with nothing that says "this user is on the free plan".
const UNSETTLED: Array<[string, Partial<typeof clerk>]> = [
  ["no subscription at all", { billing: "not_found" }],
  ["an empty item list", { items: [] }],
  ["items, none of them running", { items: [endedAgo("pro", 40 * DAY)] }],
  ["a paid item that ended a moment ago", { items: [endedAgo("pro", 2000), ...FREE] }],
  ["a first charge still going through", { items: [...FREE, item("pro", "incomplete", { created_at: Date.now() - 2000 })] }],
];
for (const [name, answer] of UNSETTLED) {
  test(`${name}: a paying customer keeps the last known tier, unconfirmed, and no Free is stored`, async () => {
    const doc = { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: STALE };
    user(doc);
    Object.assign(clerk, answer);
    assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: false });
    assert.equal(await getUserTierLive(USER), "pro");
    assert.equal((await getUserPlanInfo(USER)).tier, "pro");
    assert.deepEqual(stored(), doc);
    assert.equal(clerk.billingCalls, 1, "Clerk is left alone for a moment after such an answer");
  });
}

test("a paid item that ended longer ago than the wait: Free is real, and stored", async () => {
  user({ tier: "pro", tierUpdatedAt: STALE });
  clerk.items = [endedAgo("pro", 16 * MINUTE), ...FREE];
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
  assert.equal(stored()?.tier, "free");
});

test("a new user without a billing record works as Free, but nothing is switched off on that", async () => {
  clerk.billing = "not_found";
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true, unsettled: true });
  assert.deepEqual([stored()?.tier, stored()?.tierUnsettled], ["free", true]);
  // Served from the stored tier now, and still marked.
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true, unsettled: true });
  assert.equal(clerk.billingCalls, 1);
  // Clerk shows the free plan: confirmed from then on.
  resetClerk();
  user({ ...stored(), tierUpdatedAt: STALE });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
  assert.equal(stored()?.tierUnsettled, false);
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
});

test("an unsettled answer with a paid plan in it is stored: it takes nothing away", async () => {
  user({ tier: "indie", tierUpdatedAt: STALE });
  clerk.items = [item("pro", "active"), item("pro", "incomplete", { created_at: Date.now() - 2000 })];
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: true, unsettled: true });
  assert.equal(stored()?.tier, "pro");
});

test("a settled Free user never gets the unsettled mark", async () => {
  await getUserTierDetailed(USER);
  assert.ok(!("tierUnsettled" in stored()!));
});

// ── On hold ─────────────────────────────────────────────────────────────────

test("on hold: the tier is served as it is, but is no grounds for switching anything off", async () => {
  user({ tier: "free", tierUpdatedAt: Date.now(), planHoldUntil: Date.now() + DAY });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: false });
  assert.deepEqual(db.reads, ["users"], "the hold costs no read of its own");
  user({ ...stored(), tierUpdatedAt: STALE });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: false });
  user({ ...stored(), planHoldUntil: Date.now() - 1 });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
});

test("asking whether a user is gone has a deadline, and no answer is not 'gone'", async (t) => {
  clerk.users = "hangs";
  process.env.CLERK_SECRET_KEY_DEV = "sk_test_dev";
  t.after(() => { process.env.CLERK_SECRET_KEY_DEV = ""; });
  // Its own limit: without the deadline the question never ends, and neither would this test.
  const hung = new Promise<string>((resolve) => { setTimeout(() => resolve("still waiting after 2 s"), 2000).unref(); });
  const outcome = await Promise.race([isGoneFromClerk(USER).then((gone) => `answered ${gone}`, (e) => String(e)), hung]);
  assert.match(outcome, /did not answer/);
});

for (const [name, metadata] of [["null", null], ["missing", undefined], ["a string", "x"]] as const) {
  test(`user metadata that is ${name}: no answer, so a lifetime customer is not read as Free`, async () => {
    const doc = { tier: "pro", subscribedPlanKey: "nano", tierSource: "clerk", tierUpdatedAt: STALE };
    user(doc);
    clerk.metadata = metadata as never;
    clerk.items = FREE;
    assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: false });
    await assert.rejects(fetchTierFromClerkStrict(USER), /metadata/);
    assert.deepEqual(stored(), doc);
  });
}

test("a user with no metadata set (Clerk sends {}) gets a confirmed answer", async () => {
  clerk.metadata = {};
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
  assert.deepEqual(await fetchTierFromClerkStrict(USER), { tier: "free", planKey: "free_user" });
});

test("a user Clerk does not know gets no document", async () => {
  clerk.users = "not_found";
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
  assert.equal(await getUserTierLive(USER), "free");
  assert.equal(stored(), undefined);
  await assert.rejects(fetchTierFromClerkStrict(USER));
});

test("a brand new user gets a real answer and a document", async () => {
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "free", failedOpen: false, confirmed: true });
  assert.equal(stored()?.tier, "free");
});

test("a lifetime grant is Pro whatever billing says", async () => {
  clerk.metadata = { lifetimeNano: true };
  clerk.items = FREE;
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: true });
});

test("a slow 'Free' does not overwrite the plan the webhook stored meanwhile", async () => {
  user({ tier: "free", tierUpdatedAt: STALE });
  clerk.onBilling = () => user({ tier: "pro", tierUpdatedAt: Date.now() });
  assert.deepEqual(await getUserTierDetailed(USER), { tier: "pro", failedOpen: false, confirmed: true });
  assert.equal(stored()?.tier, "pro");
});
