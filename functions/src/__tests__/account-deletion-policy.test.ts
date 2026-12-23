import test from "node:test";
import assert from "node:assert/strict";

import {
  BillingNotEndedError,
  cleanReason,
  endPaidItems,
  itemsToEnd,
  runAccountDeletion,
  type BillingItem,
} from "../account-deletion-policy";

const NANO = { name: "Nano", slug: "nanov2", isDefault: false };
const PRO = { name: "Pro", slug: "pro", isDefault: false };
const FREE_ITEM: BillingItem = { id: "free", status: "active", plan: { name: "Free", slug: "free_user", isDefault: true } };
const item = (id: string, status: string, extra: Partial<BillingItem> = {}): BillingItem =>
  ({ id, status, plan: NANO, ...extra });
const ids = (items: BillingItem[]) => items.map((i) => i.id);

/** A Clerk that ends items for real, unless told to refuse. */
function clerk(items: BillingItem[], opts: { refuse?: (id: string, call: number) => boolean; readFails?: (n: number) => boolean } = {}) {
  const calls: string[] = [];
  let reads = 0;
  return {
    calls,
    items,
    deps: {
      readItems: async () => {
        reads++;
        if (opts.readFails?.(reads)) throw new Error("Clerk is down");
        return items.map((i) => ({ ...i }));
      },
      endItem: async (id: string) => {
        calls.push(id);
        if (opts.refuse?.(id, calls.length)) throw new Error("refused");
        items.find((i) => i.id === id)!.status = "ended";
      },
      pause: async () => undefined,
    },
  };
}

test("active, past due, upcoming and trial items are ended, upcoming first", () => {
  const items = [
    item("active", "active"),
    item("trial", "active", { isFreeTrial: true }),
    item("late", "past_due"),
    item("next", "upcoming"),
  ];
  assert.deepEqual(ids(itemsToEnd(items)), ["next", "active", "trial", "late"]);
});

test("the free plan and finished items are left alone", () => {
  const items = [
    FREE_ITEM,
    { ...FREE_ITEM, id: "free-next", status: "upcoming" },
    ...["canceled", "ended", "expired", "abandoned", "incomplete"].map((s) => item(s, s)),
  ];
  assert.deepEqual(itemsToEnd(items), []);
});

test("a status we do not know is ended, not overlooked", () => {
  assert.deepEqual(ids(itemsToEnd([item("x", "trialing")])), ["x"]);
});

test("without a plan, the price or the trial decides", () => {
  const items = [
    item("priced", "active", { plan: null, amount: { amount: 900 } }),
    item("next-priced", "active", { plan: null, nextPayment: { amount: 900 } }),
    item("trial", "active", { plan: null, isFreeTrial: true, amount: { amount: 0 } }),
    item("free", "active", { plan: null, amount: { amount: 0 } }),
  ];
  assert.deepEqual(ids(itemsToEnd(items)), ["priced", "next-priced", "trial"]);
});

test("ends every paid item and names the plans", async () => {
  const c = clerk([FREE_ITEM, item("a", "active", { isFreeTrial: true }), item("b", "upcoming", { plan: PRO })]);
  assert.deepEqual(await endPaidItems(c.deps), ["Pro (upcoming)", "Nano (trial)"]);
  assert.deepEqual(c.calls, ["b", "a"]);
});

test("no subscription: nothing to end", async () => {
  const c = clerk([]);
  assert.deepEqual(await endPaidItems(c.deps), []);
  assert.deepEqual(c.calls, []);
});

test("an item that appears after the first round is ended too", async () => {
  const c = clerk([item("a", "active")]);
  const endItem = c.deps.endItem;
  c.deps.endItem = async (id) => {
    await endItem(id);
    if (id === "a") c.items.push(item("late", "active"));
  };
  await endPaidItems(c.deps);
  assert.deepEqual(c.calls, ["a", "late"]);
});

test("one refused call is tried again", async () => {
  const c = clerk([item("a", "active")], { refuse: (_id, call) => call === 1 });
  assert.deepEqual(await endPaidItems(c.deps), ["Nano (active)"]);
  assert.deepEqual(c.calls, ["a", "a"]);
});

test("an error for an item that did end is not a failure", async () => {
  const c = clerk([item("a", "active")]);
  c.deps.endItem = async () => {
    c.items[0].status = "ended";
    throw new Error("timeout");
  };
  assert.deepEqual(await endPaidItems(c.deps), ["Nano (active)"]);
});

test("a plan the user already cancelled does not hold the deletion back", async () => {
  const cancelled = clerk([item("a", "active", { canceledAt: 1 })], { refuse: () => true });
  assert.deepEqual(await endPaidItems(cancelled.deps), ["Nano (active)"]);
  const late = clerk([item("a", "past_due", { canceledAt: 1 })], { refuse: () => true });
  await assert.rejects(endPaidItems(late.deps), BillingNotEndedError);
});

test("a call that succeeds without ending the item is a failure", async () => {
  const c = clerk([item("a", "active")]);
  c.deps.endItem = async () => undefined;
  await assert.rejects(endPaidItems(c.deps), (e: BillingNotEndedError) => e.step === "cancel");
});

/** The whole deletion, with the order of its steps written down. */
function deletion(billing: ReturnType<typeof clerk>, fail: { mail?: boolean; data?: boolean } = {}) {
  const log: string[] = [];
  const run = () => runAccountDeletion({
    endBilling: async () => {
      const plans = await endPaidItems(billing.deps);
      log.push("billing");
      return plans;
    },
    tellOwner: async (plans) => {
      log.push(`mail:${plans.join()}`);
      if (fail.mail) throw new Error("mail is down");
    },
    deleteData: async () => {
      log.push("data");
      if (fail.data) throw new Error("Firestore is down");
      return 3;
    },
    deleteLogin: async () => {
      log.push("login");
      return true;
    },
  });
  return { log, run, fail };
}

test("order: billing, mail, data, login", async () => {
  const d = deletion(clerk([item("a", "active")]));
  assert.deepEqual(await d.run(), { endedPlans: ["Nano (active)"], data: 3, loginDeleted: true });
  assert.deepEqual(d.log, ["billing", "mail:Nano (active)", "data", "login"]);
});

test("one of two items cannot be ended: nothing is deleted", async () => {
  const d = deletion(clerk([item("a", "active"), item("b", "past_due")], { refuse: (id) => id === "b" }));
  await assert.rejects(d.run(), (e: BillingNotEndedError) => e.step === "cancel");
  assert.deepEqual(d.log, []);
});

test("the subscription cannot be read, before or after ending: nothing is deleted", async () => {
  for (const failing of [1, 2]) {
    const d = deletion(clerk([item("a", "active")], { readFails: (n) => n === failing }));
    await assert.rejects(d.run(), (e: BillingNotEndedError) => e.step === "read");
    assert.deepEqual(d.log, []);
  }
});

test("a failed mail does not stop the deletion", async () => {
  const d = deletion(clerk([item("a", "active")]), { mail: true });
  await d.run();
  assert.deepEqual(d.log, ["billing", "mail:Nano (active)", "data", "login"]);
});

test("a failed data deletion keeps the login, and a retry finishes without ending anything twice", async () => {
  const c = clerk([item("a", "active")]);
  const d = deletion(c, { data: true });
  await assert.rejects(d.run(), /Firestore is down/);
  assert.equal(d.log.includes("login"), false);
  d.fail.data = false;
  assert.equal((await d.run()).loginDeleted, true);
  assert.deepEqual(c.calls, ["a"]);
});

test("the reason is optional, trimmed and capped", () => {
  assert.equal(cleanReason(undefined), "");
  assert.equal(cleanReason({ a: 1 }), "");
  assert.equal(cleanReason("  too dear "), "too dear");
  assert.equal(cleanReason("x".repeat(5000)).length, 1000);
});
