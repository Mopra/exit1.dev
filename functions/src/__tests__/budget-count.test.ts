import test from "node:test";
import assert from "node:assert/strict";

import { deliverEmailAlert, notePossibleMail, sendEmailNotification } from "../alert-email";
import type { AlertContext } from "../alert-helpers";
import {
  acquireUserEmailMonthlyBudget,
  emailMonthlyBudgetWindowCache,
  enableDeferredBudgetWrites,
  flushDeferredBudgetWrites,
  budgetWindowCache,
  throttleWindowCache,
} from "../alert-throttle";
import { addPendingCount, isCertainlyUnsent, windowCount, type PendingBudgetWrite } from "../budget-count-policy";
import { CONFIG } from "../config";
import { firestore } from "../init";
import type { Website } from "../types";

// During a provider outage one recovery mail that kept failing took a unit of
// the customer's monthly limit on every retry. And an account with checks in
// both regions had its count overwritten by whichever runner flushed last.

// An empty Firestore: throttle slots are always free, nothing is stored yet.
// The code under test reaches the same instance through getFirestore().
Object.defineProperty(firestore, "collection", {
  value: () => ({ doc: () => ({ create: async () => undefined, get: async () => ({ exists: false }) }) }),
});
// No provider flag stored either: everything goes through Resend.
Object.defineProperty(firestore, "doc", { value: () => ({ get: async () => ({ exists: false }) }) });

// As on the runner: counts live in memory and are flushed in batches.
enableDeferredBudgetWrites();

const HOUR = 60 * 60 * 1000;
const MONTH = CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS;
const windowAt = (ms: number) => ({ windowStart: Math.floor(Date.now() / ms) * ms, windowEnd: (Math.floor(Date.now() / ms) + 1) * ms });

/** Starts both budgets of an account at `count`. */
function account(userId: string, count: number) {
  budgetWindowCache.set(userId, { ...windowAt(CONFIG.EMAIL_USER_BUDGET_WINDOW_MS), count });
  emailMonthlyBudgetWindowCache.set(userId, { ...windowAt(MONTH), count });
  return {
    used: () => [budgetWindowCache.get(userId)?.count, emailMonthlyBudgetWindowCache.get(userId)?.count],
  };
}

const context = () => ({ budgetCache: new Map(), emailMonthlyBudgetCache: new Map() }) as unknown as AlertContext;

const deliver = (userId: string, checkId: string, send: () => Promise<void>) =>
  deliverEmailAlert({
    website: { id: checkId, userId, userTier: "nano" } as Website,
    eventType: "website_up",
    context: context(),
    send,
  });

/** Adds every flushed delta to a stand-in for the stored counts. */
async function flushInto(stored: Map<string, number>) {
  await flushDeferredBudgetWrites(async (writes) => {
    for (const w of writes) {
      const key = `${w.collection}:${w.userId}`;
      stored.set(key, (stored.get(key) ?? 0) + w.delta);
    }
  });
}

test("ten failed tries and one delivery cost one unit, in memory and stored", async () => {
  const { used } = account("u_retry", 10);
  for (let i = 0; i < 10; i++) {
    assert.equal(await deliver("u_retry", `c${i}`, async () => { throw new Error("daily_quota_exceeded"); }), "error");
  }
  assert.deepEqual(used(), [10, 10]);
  throttleWindowCache.clear(); // the next minute
  assert.equal(await deliver("u_retry", "c0", async () => notePossibleMail()), "error", "still in backoff");
  assert.deepEqual(used(), [10, 10]);
  assert.equal(await deliver("u_retry", "ok", async () => notePossibleMail()), "sent");
  assert.deepEqual(used(), [11, 11]);

  const stored = new Map<string, number>();
  await flushInto(stored);
  assert.equal(stored.get(`${CONFIG.EMAIL_USER_MONTHLY_BUDGET_COLLECTION}:u_retry`), 1);
});

test("an alert that reached one address before failing keeps its unit", async () => {
  const { used } = account("u_partial", 5);
  await deliver("u_partial", "c1", async () => { notePossibleMail(); throw new Error("second address rejected"); });
  assert.deepEqual(used(), [6, 6]);
});

test("mails accepted for one alert do not count for another sent at the same time", async () => {
  const { used } = account("u_parallel", 0);
  await Promise.all([
    deliver("u_parallel", "good", async () => { await new Promise((r) => setTimeout(r, 5)); notePossibleMail(); }),
    deliver("u_parallel", "bad", async () => { await new Promise((r) => setTimeout(r, 10)); throw new Error("refused"); }),
  ]);
  assert.deepEqual(used(), [1, 1]);
});

const write = (delta: number): PendingBudgetWrite =>
  ({ userId: "u", collection: "budget", windowStart: 0, windowEnd: HOUR, ttlBufferMs: 0, delta });

test("two runners flushing for one account add up", () => {
  const [eu, us] = [new Map<string, PendingBudgetWrite>(), new Map<string, PendingBudgetWrite>()];
  for (let i = 0; i < 17; i++) { addPendingCount(eu, write(1)); addPendingCount(us, write(1)); }
  const stored = [...eu.values(), ...us.values()].reduce((sum, w) => sum + w.delta, 0);
  assert.equal(stored, 34);
});

test("a failed flush is kept and added to what was counted meanwhile", async () => {
  account("u_flush", 0);
  const cache = new Map<string, number>();
  const take = () => acquireUserEmailMonthlyBudget("u_flush", MONTH, 100, cache);
  await take();
  await take();
  await flushDeferredBudgetWrites(async () => { await take(); throw new Error("unavailable"); });
  const stored = new Map<string, number>();
  await flushInto(stored);
  await flushInto(stored);
  assert.equal(stored.get(`${CONFIG.EMAIL_USER_MONTHLY_BUDGET_COLLECTION}:u_flush`), 3);
});

test("a count from the previous window is not carried into the new one", () => {
  assert.equal(windowCount({ windowStart: 0, windowEnd: HOUR, count: 48 }, HOUR), undefined);
  assert.equal(windowCount({ windowStart: HOUR, windowEnd: 2 * HOUR, count: 3 }, HOUR), 3);
  assert.equal(windowCount(undefined, HOUR), undefined);
});

test("the run cache's total from last month does not block or seed this month", async () => {
  const { windowStart } = windowAt(MONTH);
  emailMonthlyBudgetWindowCache.set("u_roll", { windowStart: windowStart - MONTH, windowEnd: windowStart + HOUR * 1e6, count: 300 });
  const cache = new Map([["u_roll", 300]]);
  assert.equal(await acquireUserEmailMonthlyBudget("u_roll", MONTH, 300, cache), true);
  assert.equal(cache.get("u_roll"), 1);
  await flushInto(new Map());
});

/** Sends a real alert mail through the Resend SDK with a canned answer. */
async function deliverWithAnswer(userId: string, checkId: string, answer: () => Response): Promise<string> {
  const realFetch = globalThis.fetch;
  const realKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "re_test";
  globalThis.fetch = async () => answer();
  const website = { id: checkId, userId, userTier: "free", name: "Site", url: "https://example.com", status: "online" } as Website;
  try {
    return await deliverEmailAlert({
      website, eventType: "website_up", context: context(),
      send: () => sendEmailNotification("alerts@example.com", website, "website_up", "offline", "text"),
    });
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = realKey;
  }
}

const quotaOut = () => new Response(JSON.stringify({ name: "daily_quota_exceeded", statusCode: 429, message: "quota" }), { status: 429 });
const cutOff = (): Response => { throw new Error("socket closed"); };

test("a mail Resend refuses costs nothing, one it takes costs one unit", async () => {
  const { used } = account("u_real", 7);
  assert.equal(await deliverWithAnswer("u_real", "c1", quotaOut), "error");
  assert.deepEqual(used(), [7, 7]);
  assert.equal(await deliverWithAnswer("u_real", "c2", () => new Response(JSON.stringify({ id: "m1" }))), "sent");
  assert.deepEqual(used(), [8, 8]);
});

test("sends whose fate is unknown keep counting, so the limit still stops them", async () => {
  const max = CONFIG.getEmailMonthlyBudgetMaxPerWindowForTier("free");
  account("u_unknown", 0);
  emailMonthlyBudgetWindowCache.set("u_unknown", { ...windowAt(MONTH), count: max - 2 });
  assert.equal(await deliverWithAnswer("u_unknown", "c1", cutOff), "error");
  assert.equal(await deliverWithAnswer("u_unknown", "c2", cutOff), "error");
  assert.equal(await deliverWithAnswer("u_unknown", "c3", cutOff), "throttled");
  assert.equal(emailMonthlyBudgetWindowCache.get("u_unknown")?.count, max);
});

test("only a plain refusal by the only provider tried is certain", () => {
  assert.equal(isCertainlyUnsent({ provider: "resend", code: "daily_quota_exceeded" }, "resend"), true);
  assert.equal(isCertainlyUnsent({ provider: "resend", code: "daily_quota_exceeded" }, "day3"), false, "after a fallback");
  assert.equal(isCertainlyUnsent({ provider: "resend", code: "application_error" }, "resend"), false);
  assert.equal(isCertainlyUnsent(null, "resend"), false);
});
