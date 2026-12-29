import test from "node:test";
import assert from "node:assert/strict";

import { fetchEntitlement, isGoneFromClerk, type EntitlementClient } from "../clerk-entitlement";
import { PLAN_KEY_TO_TIER, TIER_RANK } from "../init";
import { assertNotOnHold } from "../plan-hold-policy";
import { ceilingTightens } from "../plan-enforcement";
import { readReverseTrial, type Tier } from "../reverse-trial-policy";
import { syncSubscription, type SubscriptionSyncDeps, type TierWrite } from "../subscription-sync";
import { tierVersion } from "../tier-store";
import {
  endedPlanHint, eventPayer, justEndedPlan, losesPlanUnsettled, readEntitlement, RECENT_END_MS, type PlanRules,
} from "../subscription-tier-policy";

// The webhook used to look up the subscription id as if it were the user id, so
// none of this ever ran on a real account. Every test asks the same question:
// can this event cut back someone who still has a plan?

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const RULES: PlanRules = { planTiers: PLAN_KEY_TO_TIER, rank: TIER_RANK };

const item = (slug: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ status, plan: { slug }, periodEnd: NOW + 20 * DAY, createdAt: NOW - 10 * DAY, ...extra });
const FREE_RUNNING = item("free_user", "active", { periodEnd: null });
const FREE_NEXT = item("free_user", "upcoming", { periodEnd: null });

type Answer = unknown[] | Error;
const clerkError = (status: number) => Object.assign(new Error(`clerk ${status}`), { status });

/** One account and a scripted Clerk. The last answer repeats. */
function world(opts: {
  user?: Record<string, unknown>;
  clerk: Answer[];
  metadata?: Record<string, unknown>;
  metadataError?: Error;
  enforceFails?: number;
  /** Runs while the command waits before its second lookup. */
  whileWaiting?: (w: { doc: Record<string, unknown>; deleteUser: () => void }) => void;
}) {
  const doc: Record<string, unknown> = { ...opts.user };
  const clock = { now: NOW };
  let exists = opts.user !== undefined;
  let inClerk = true;
  const mustExist = () => { if (!exists) throw new Error("NOT_FOUND: no document to update"); };
  const deleteUser = () => { exists = false; inClerk = false; for (const k of Object.keys(doc)) delete doc[k]; };
  const enforced: Tier[] = [];
  const backfilled: Tier[] = [];
  const stored: TierWrite[] = [];
  let calls = 0;
  let failures = opts.enforceFails ?? 0;
  const client: EntitlementClient = {
    users: {
      getUser: async () => {
        if (opts.metadataError) throw opts.metadataError;
        if (!inClerk) throw clerkError(404);
        return { publicMetadata: opts.metadata ?? {} };
      },
    },
    billing: {
      getUserBillingSubscription: async () => {
        const answer = opts.clerk[Math.min(calls++, opts.clerk.length - 1)];
        if (answer instanceof Error) throw answer;
        return { subscriptionItems: answer };
      },
    },
  };
  const deps: SubscriptionSyncDeps = {
    rules: RULES,
    tightens: ceilingTightens,
    now: () => clock.now,
    sleep: async () => opts.whileWaiting?.({ doc, deleteUser }),
    fetchEntitlement: (uid) => fetchEntitlement(uid, RULES, clock.now, { clients: [client] }),
    readAccount: async () => ({
      exists,
      cachedTier: (doc.tier as Tier) ?? null,
      cachedPlanKey: (doc.subscribedPlanKey as string) ?? null,
      enforceFrom: (doc.planEnforcementFrom as Tier) ?? null,
      cutTo: (doc.planCutTier as Tier) ?? null,
      version: tierVersion(doc),
      trial: readReverseTrial(doc),
    }),
    storeTier: async (_uid, { stampConversion, createDoc, version, ...fields }) => {
      if (!createDoc) mustExist();
      if (tierVersion(doc) !== version) throw new Error("stored by somebody else");
      exists = true;
      stored.push({ stampConversion, createDoc, version, ...fields });
      Object.assign(doc, fields, { tierUpdatedAt: version + 1 }, stampConversion ? { reverseTrialConvertedAt: NOW } : {});
    },
    setEnforceFrom: async (_uid, from) => { mustExist(); doc.planEnforcementFrom = from; },
    enforce: async (_uid, tier) => {
      assertNotOnHold(doc, clock.now);
      if (failures-- > 0) throw new Error("firestore down");
      enforced.push(tier);
    },
    backfill: async (_uid, tier) => { backfilled.push(tier); },
  };
  const dropDoc = () => { exists = false; for (const k of Object.keys(doc)) delete doc[k]; };
  return { doc, deps, dropDoc, clock, enforced, backfilled, stored, run: (hint: Tier | null = null, justEnded: Tier | null = null) => syncSubscription("user_1", hint, deps, justEnded) };
}

const paid = (tier: Tier, planKey: string) => ({ tier, subscribedPlanKey: planKey, tierSource: "clerk" });

// ── Whose plan ──────────────────────────────────────────────────────────────

test("payer: the user id comes from data.payer, never from the subscription's own id", () => {
  const data = { id: "csub_1", payer_id: "cpayer_1", payer: { id: "cpayer_1", user_id: "user_1" }, items: [] };
  assert.deepEqual(eventPayer(data), { userId: "user_1" });
  assert.equal(eventPayer({ id: "csub_1" }), null);
  assert.equal(eventPayer({ id: "csub_1", payer: { user_id: "csub_1" } }), null);
  assert.deepEqual(eventPayer({ id: "csub_1", payer: { organization_id: "org_1" } }), { organizationId: "org_1" });
});

test("hint: only a paid item that just ended counts", () => {
  const ended = (slug: string, periodEnd: number, status = "ended") => ({ status, period_end: periodEnd, plan: { slug } });
  const hint = (...items: unknown[]) => endedPlanHint({ items }, RULES, NOW);
  assert.equal(hint(ended("indie", NOW - 1000), ended("nanov2", NOW - 1000)), "nano");
  assert.equal(hint(ended("pro", NOW - 60 * DAY)), null);
  assert.equal(hint(ended("pro", NOW + DAY, "active")), null);
  assert.equal(hint(ended("free_user", NOW)), null);
  // Ended early: the old period end can lie a year ahead, updated_at says when it stopped.
  assert.equal(hint({ ...ended("pro", NOW + 300 * DAY), updated_at: NOW - 60 * DAY }), null);
  assert.equal(hint({ ...ended("pro", NOW + 300 * DAY), updated_at: NOW - 1000 }), "pro");
  assert.equal(endedPlanHint({}, RULES, NOW), null);
});

// ── Events that must leave a paying account alone ───────────────────────────

const KEEPS: Array<[string, Record<string, unknown>, unknown[], Tier]> = [
  ["renewal", paid("nano", "nanov2"), [item("nanov2", "active")], "nano"],
  ["past due: the card failed, the plan still runs", paid("pro", "pro"), [item("pro", "past_due", { periodEnd: NOW - DAY })], "pro"],
  ["cancelled, active until the period ends", paid("pro", "pro"), [item("pro", "active", { canceledAt: NOW }), FREE_NEXT], "pro"],
  ["cancelled status with time left", paid("pro", "pro"), [item("pro", "canceled"), FREE_NEXT], "pro"],
  ["trial to paid: old item closed, new one open", paid("nano", "nanov2"), [item("nanov2", "ended", { periodEnd: NOW }), item("nanov2", "active", { createdAt: NOW })], "nano"],
  ["switch down that starts next period", paid("pro", "pro"), [item("pro", "active", { canceledAt: NOW }), item("indie", "upcoming")], "pro"],
  ["free plan next to a paid one", paid("indie", "indie"), [FREE_RUNNING, item("indie", "active")], "indie"],
  ["Founders plan is Pro", paid("pro", "nano"), [item("nano", "active")], "pro"],
];
for (const [name, user, items, tier] of KEEPS) {
  test(`keeps the plan: ${name}`, async () => {
    const w = world({ user, clerk: [items] });
    // The hint says an equal plan just ended, as it does when a trial converts.
    const result = await w.run(tier);
    assert.equal(result.status, "done");
    assert.deepEqual(w.enforced, []);
    assert.equal(w.doc.tier, tier);
  });
}

test("card trial start on a free account: raised, nothing pruned", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[item("pro", "active", { isFreeTrial: true }), FREE_NEXT]] });
  await w.run();
  assert.equal(w.doc.tier, "pro");
  assert.deepEqual(w.backfilled, ["pro"]);
  assert.deepEqual(w.enforced, []);
});

test("upgrade: raised, nothing pruned, even while the old item shows as ended", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [[item("indie", "ended"), item("pro", "active")]] });
  await w.run("indie");
  assert.equal(w.doc.tier, "pro");
  assert.deepEqual(w.enforced, []);
});

test("free signup: nothing stored, nothing pruned", async () => {
  const w = world({ clerk: [[FREE_RUNNING]] });
  const result = await w.run();
  assert.equal(result.status === "done" && result.outcome, "free_account");
  assert.deepEqual([w.stored, w.enforced], [[], []]);
});

// ── Grants and the no-card week ─────────────────────────────────────────────

for (const metadata of [{ lifetimeNano: true }, { admin: true }]) {
  test(`a ${Object.keys(metadata)[0]} grant survives the end of a subscription`, async () => {
    const w = world({ user: paid("pro", "nano"), metadata, clerk: [[item("nano", "ended"), FREE_RUNNING]] });
    await w.run("pro");
    assert.equal(w.doc.tier, "pro");
    assert.deepEqual(w.enforced, []);
  });
}

test("a failed metadata read is a retry, not 'no grant'", async () => {
  const w = world({ user: paid("pro", "nano"), metadataError: clerkError(500), clerk: [[FREE_RUNNING]] });
  assert.equal((await w.run("pro")).status, "retry");
  assert.equal(w.doc.tier, "pro");
  assert.deepEqual(w.enforced, []);
});

const trialUser = (endsAt: number) =>
  ({ tier: "nano", tierSource: "reverse_trial", subscribedPlanKey: "free_user", reverseTrialStartedAt: endsAt - 7 * DAY, reverseTrialEndsAt: endsAt });

test("no-card week: a free event leaves it running", async () => {
  const w = world({ user: trialUser(NOW + 3 * DAY), clerk: [[FREE_RUNNING]] });
  await w.run();
  assert.equal(w.doc.tier, "nano");
  assert.deepEqual(w.enforced, []);
});

test("no-card week just over: left to the hourly expiry job, which also mails the user", async () => {
  const w = world({ user: trialUser(NOW - 1000), clerk: [[FREE_RUNNING]] });
  const result = await w.run();
  assert.equal(result.status === "done" && result.outcome, "trial_expiry_job");
  assert.deepEqual([w.stored, w.enforced], [[], []]);
});

test("no-card week, then Indie bought: the account gets the plan it bought", async () => {
  const w = world({ user: trialUser(NOW + 3 * DAY), clerk: [[item("indie", "active"), FREE_NEXT]] });
  await w.run();
  assert.equal(w.doc.tier, "indie");
  assert.equal(w.doc.reverseTrialConvertedAt, NOW);
  assert.deepEqual(w.enforced, ["indie"]);
});

// ── Cut-backs ───────────────────────────────────────────────────────────────

test("a plan or cancelled trial that ended drops to Free", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [[item("indie", "ended"), FREE_RUNNING]] });
  await w.run("indie");
  assert.deepEqual(w.enforced, ["free"]);
  assert.equal(w.doc.tier, "free");
  assert.equal(w.doc.planEnforcementFrom, null);
});

test("a Pro trial followed by paid Indie is cut to Indie, not to Free", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[item("pro", "ended"), item("indie", "active")]] });
  await w.run("pro");
  assert.deepEqual(w.enforced, ["indie"]);
});

test("still cut back when the cached tier was refreshed before the event arrived", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[FREE_RUNNING]] });
  await w.run("indie");
  assert.deepEqual(w.enforced, ["free"]);
});

test("the event pair Clerk sends cuts back once", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [[FREE_RUNNING]] });
  await w.run();
  await w.run();
  assert.deepEqual(w.enforced, ["free"]);
});

// ── Doubt means nothing changes ─────────────────────────────────────────────

const DOUBT: Array<[string, Answer[]]> = [
  ["Clerk is down", [clerkError(500)]],
  ["Clerk is rate limiting", [clerkError(429)]],
  ["the billing endpoint says not found for a user that exists", [clerkError(404)]],
  ["the second lookup fails", [[FREE_RUNNING], clerkError(500)]],
  ["the paid item appears between the two lookups", [[FREE_RUNNING], [item("indie", "active"), FREE_NEXT]]],
  ["no item runs at all, the gap at the end of a trial", [[item("indie", "ended")]]],
  ["the first charge is still settling", [[FREE_RUNNING, item("indie", "incomplete", { createdAt: NOW - 2000 })]]],
];
for (const [name, clerk] of DOUBT) {
  test(`retry without touching the account: ${name}`, async () => {
    const w = world({ user: paid("indie", "indie"), clerk });
    assert.equal((await w.run("indie")).status, "retry");
    assert.equal(w.doc.tier, "indie");
    assert.deepEqual([w.stored, w.enforced], [[], []]);
  });
}

test("an old abandoned checkout does not block a cut-back forever", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [[FREE_RUNNING, item("pro", "incomplete")]] });
  await w.run();
  assert.deepEqual(w.enforced, ["free"]);
});

test("a running plan we do not know is left alone", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[item("enterprise", "active")]] });
  const result = await w.run("pro");
  assert.equal(result.status === "done" && result.outcome, "unknown_plan");
  assert.deepEqual([w.stored, w.enforced], [[], []]);
});

test("a deleted user gets no document written back", async () => {
  const w = world({ metadataError: clerkError(404), clerk: [[]] });
  const result = await w.run("pro");
  assert.equal(result.status === "done" && result.outcome, "user_gone");
  assert.deepEqual([w.doc, w.enforced], [{}, []]);
});

test("a lookup that failed is made good on redelivery, even if the cache moved on", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [clerkError(500), [FREE_RUNNING]] });
  assert.equal((await w.run()).status, "retry");
  Object.assign(w.doc, paid("free", "free_user"));
  await w.run();
  assert.deepEqual(w.enforced, ["free"]);
  assert.equal(w.doc.planEnforcementFrom, null);
});

test("a cut-back that failed halfway is finished on redelivery", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[FREE_RUNNING]], enforceFails: 1 });
  assert.equal((await w.run()).status, "retry");
  assert.equal(w.doc.planEnforcementFrom, "pro");
  await w.run();
  assert.deepEqual(w.enforced, ["free"]);
  assert.equal(w.doc.planEnforcementFrom, null);
});

test("buying again before the redelivery cancels the cut-back", async () => {
  const w = world({ user: { ...paid("pro", "pro"), planEnforcementFrom: "pro" }, clerk: [[item("pro", "active")]] });
  await w.run();
  assert.deepEqual(w.enforced, []);
  assert.equal(w.doc.planEnforcementFrom, null);
});

test("deleted in the app while we wait: nothing is written back", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[FREE_RUNNING]], whileWaiting: ({ deleteUser }) => deleteUser() });
  const result = await w.run("pro");
  assert.equal(result.status === "done" && result.outcome, "user_gone");
  assert.deepEqual([w.doc, w.stored, w.enforced], [{}, [], []]);
});

test("data deleted while Clerk still knows the user: no document is written back", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[FREE_RUNNING]] });
  const read = w.deps.readAccount;
  w.deps.readAccount = async (uid) => { const a = await read(uid); w.dropDoc(); return a; };
  assert.equal((await w.run("pro")).status, "retry");
  assert.deepEqual([w.doc, w.stored, w.enforced], [{}, [], []]);
});

test("a payer without a document gets one", async () => {
  const w = world({ clerk: [[item("pro", "active"), FREE_NEXT]] });
  await w.run();
  assert.equal(w.doc.tier, "pro");
});

test("events out of order: a late 'ended' event does not touch a plan bought since", async () => {
  const w = world({ user: paid("indie", "indie"), clerk: [[item("pro", "ended", { periodEnd: NOW }), item("indie", "ended", { periodEnd: NOW }), item("pro", "active", { createdAt: NOW })]] });
  await w.run("pro");
  assert.equal(w.doc.tier, "pro");
  assert.deepEqual(w.enforced, []);
});

// ── A plan that ended a moment ago ──────────────────────────────────────────

const MINUTE = 60 * 1000;

// When a card trial converts, Clerk closes the trial item and charges the card
// a moment later. In between, the account looks like Free.
const JUST_ENDED: Array<[string, Record<string, unknown>]> = [
  ["Clerk says when it ended", { endedAt: NOW - 2000 }],
  ["ended early: only updatedAt tells", { periodEnd: NOW + 300 * DAY, updatedAt: NOW - 2000 }],
  ["ran out at its period end", { periodEnd: NOW - 2000, updatedAt: NOW - 1000 }],
];
for (const [name, times] of JUST_ENDED) {
  test(`a paid item in the lookup ended a moment ago (${name}): no cut, and the delivery after the wait cuts`, async () => {
    const w = world({ user: paid("pro", "pro"), clerk: [[item("pro", "ended", times), FREE_RUNNING]] });
    for (const later of [0, 5000, 5 * MINUTE]) {
      w.clock.now = NOW + later;
      assert.deepEqual(await w.run("pro"), { status: "retry", reason: "subscription is still settling", waiting: true });
    }
    assert.deepEqual([w.doc.tier, w.stored, w.enforced, w.doc.planEnforcementFrom], ["pro", [], [], "pro"]);
    w.clock.now = NOW + 35 * MINUTE;
    await w.run("pro");
    assert.deepEqual([w.doc.tier, w.enforced], ["free", ["free"]]);
  });
}

test("the event says a plan ended a moment ago, the lookup lists only Free: no cut until the wait is over", async () => {
  const data = (now: number) => justEndedPlan({ items: [{ status: "ended", period_end: NOW + 20 * DAY, updated_at: NOW - 2000, plan: { slug: "pro" } }] }, RULES, now);
  const w = world({ user: paid("pro", "pro"), clerk: [[FREE_RUNNING]] });
  assert.equal(data(NOW), "pro");
  assert.equal((await w.run("pro", data(NOW))).status, "retry");
  assert.deepEqual([w.doc.tier, w.enforced, w.doc.planEnforcementFrom], ["pro", [], "pro"]);
  w.clock.now = NOW + 35 * MINUTE;
  assert.equal(data(w.clock.now), null);
  await w.run("pro", data(w.clock.now));
  assert.deepEqual(w.enforced, ["free"]);
});

test("just ended: only a better plan than the one that runs holds a cut-back off, and never for good", () => {
  const ended = (slug: string, extra: object) => ({ status: "ended", plan: { slug }, ...extra });
  const just = (...items: unknown[]) => justEndedPlan({ items }, RULES, NOW);
  assert.equal(just(ended("indie", { period_end: NOW - 1000 }), ended("free_user", { period_end: NOW - 1000 })), "indie");
  assert.equal(just(ended("pro", { period_end: NOW - RECENT_END_MS })), null);
  assert.equal(just(ended("enterprise", { period_end: NOW - 1000 })), "pro", "a plan we do not know counts as the best");
  // No moment we can count from: a period end far ahead and nothing else.
  assert.equal(just(ended("pro", { period_end: NOW + 300 * DAY })), null);
  assert.equal(just({ status: "active", period_end: NOW - 1000, plan: { slug: "pro" } }), null);

  const settled = (...items: unknown[]) => {
    const found = readEntitlement({}, { subscriptionItems: items }, RULES, NOW);
    return found.kind === "known" && found.settled;
  };
  assert.equal(settled(item("pro", "ended", { endedAt: NOW - 1000 }), item("indie", "active")), false);
  assert.equal(settled(item("indie", "ended", { endedAt: NOW - 1000 }), item("pro", "active")), true);
  assert.equal(settled(item("enterprise", "expired", { endedAt: NOW - 1000 }), FREE_RUNNING), false);
  assert.equal(settled(item("pro", "ended", { endedAt: NOW - RECENT_END_MS }), FREE_RUNNING), true);
  assert.equal(settled(item("pro", "ended"), FREE_RUNNING), true, "no moment to count from");
  assert.equal(settled(item("pro", "abandoned", { updatedAt: NOW - 1000, periodEnd: NOW - 1000 }), FREE_RUNNING), true, "a checkout nobody paid");
});

test("a just ended plan does not hold off a purchase or a cut to the plan that replaced it", async () => {
  const bought = world({ user: paid("indie", "indie"), clerk: [[item("indie", "ended", { endedAt: NOW - 1000 }), item("pro", "active")]] });
  await bought.run("indie", "indie");
  assert.equal(bought.doc.tier, "pro");
  const same = world({ user: paid("pro", "pro"), clerk: [[item("pro", "ended", { endedAt: NOW - 1000 }), item("pro", "active")]] });
  assert.equal((await same.run("pro", "pro")).status, "done");
  assert.deepEqual([same.doc.tier, same.enforced], ["pro", []]);
});

test("an answer that is not settled never takes a better plan away", () => {
  const free = (settled: boolean) => ({ tier: "free" as Tier, settled });
  assert.equal(losesPlanUnsettled(free(false), "pro", RULES), true);
  assert.equal(losesPlanUnsettled(free(true), "pro", RULES), false);
  assert.equal(losesPlanUnsettled(free(false), "free", RULES), false);
  assert.equal(losesPlanUnsettled(free(false), null, RULES), false);
  assert.equal(losesPlanUnsettled({ tier: "pro", settled: false }, "indie", RULES), false);
});

// ── Sibling events ──────────────────────────────────────────────────────────

/** Another event stores `tier` first, so this one's write finds another version. */
const beaten = (w: ReturnType<typeof world>, tier: Tier, planKey: string) => {
  const store = w.deps.storeTier;
  let first = true;
  w.deps.storeTier = async (uid, write) => {
    if (first) {
      first = false;
      Object.assign(w.doc, paid(tier, planKey), { tierUpdatedAt: write.version + 7 });
    }
    return store(uid, write);
  };
};

test("two events for one purchase: the one that loses the write is done, not failed", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[item("pro", "active"), FREE_NEXT]] });
  beaten(w, "pro", "pro");
  const result = await w.run();
  assert.equal(result.status === "done" && result.outcome, "stored");
  assert.deepEqual([w.doc.tier, w.backfilled, w.stored], ["pro", ["pro"], []]);
});

test("two events for a renewal: the same", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[item("pro", "active")]] });
  beaten(w, "pro", "pro");
  const result = await w.run();
  assert.equal(result.status === "done" && result.outcome, "unchanged");
});

test("another answer was stored meanwhile: retry with a new lookup, nothing written over it", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[item("pro", "active"), FREE_NEXT]] });
  beaten(w, "indie", "indie");
  assert.equal((await w.run()).status, "retry");
  assert.deepEqual([w.doc.tier, w.stored], ["indie", []]);
});

// The three things that make a lost write "already done", one at a time.
test("a lost write is only done when the same tier is stored", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[item("pro", "active"), FREE_NEXT]] });
  beaten(w, "indie", "pro");
  assert.equal((await w.run()).status, "retry");
  assert.deepEqual([w.doc.tier, w.backfilled], ["indie", []]);
});

test("a lost write is only done when the same plan is stored", async () => {
  const w = world({ user: paid("free", "free_user"), clerk: [[item("pro", "active"), FREE_NEXT]] });
  beaten(w, "pro", "nano");
  assert.equal((await w.run()).status, "retry");
  assert.deepEqual([w.doc.subscribedPlanKey, w.backfilled], ["nano", []]);
});

test("a write that failed with nobody else storing is a failure, also when the tier is unchanged", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[item("pro", "active")]] });
  w.deps.storeTier = async () => { throw new Error("firestore down"); };
  assert.deepEqual(await w.run(), { status: "retry", reason: "tier write failed: firestore down" });
});

test("a cut-back never rides on somebody else's write", async () => {
  const w = world({ user: paid("pro", "pro"), clerk: [[FREE_RUNNING]] });
  beaten(w, "free", "free_user");
  assert.equal((await w.run("pro")).status, "retry");
  assert.deepEqual(w.enforced, []);
});

// ── On hold ─────────────────────────────────────────────────────────────────

test("on hold: the tier is right, nothing is cut back, and Clerk is not asked to retry", async () => {
  const w = world({ user: { ...paid("pro", "pro"), planHoldUntil: NOW + DAY }, clerk: [[FREE_RUNNING]] });
  const result = await w.run("pro");
  assert.equal(result.status === "done" && result.outcome, "on_hold");
  assert.equal(w.doc.tier, "free");
  assert.deepEqual(w.enforced, []);
  assert.equal(w.doc.planEnforcementFrom, "pro");
});

test("after the hold: the next event cuts back, even one that says nothing about a lost plan", async () => {
  const w = world({ user: { ...paid("pro", "pro"), planHoldUntil: NOW + DAY }, clerk: [[FREE_RUNNING]] });
  await w.run("pro");
  await w.run();
  assert.deepEqual(w.enforced, []);
  w.clock.now = NOW + DAY;
  await w.run();
  assert.deepEqual(w.enforced, ["free"]);
  assert.equal(w.doc.planEnforcementFrom, null);
});

test("buying a plan during the hold forgets the cut-back", async () => {
  const w = world({ user: { ...paid("free", "free_user"), planEnforcementFrom: "pro", planHoldUntil: NOW + DAY }, clerk: [[item("pro", "active")]] });
  await w.run();
  w.clock.now = NOW + 2 * DAY;
  await w.run();
  assert.equal(w.doc.tier, "pro");
  assert.deepEqual(w.enforced, []);
});

// ── Item statuses ───────────────────────────────────────────────────────────

const settledOn = (...items: unknown[]) => {
  const found = readEntitlement({}, { subscriptionItems: items }, RULES, NOW);
  return found.kind === "known" ? [found.tier, found.settled] : found.kind;
};

for (const status of ["paused", "trialing", "free_trial", ""]) {
  test(`a paid item in a status we do not know ("${status}") never cuts anybody back`, async () => {
    assert.deepEqual(settledOn(item("pro", status), FREE_RUNNING), ["free", false]);
    const w = world({ user: paid("pro", "pro"), clerk: [[item("pro", status), FREE_RUNNING]] });
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await w.run("pro"), { status: "retry", reason: "subscription is still settling", waiting: true });
    }
    assert.deepEqual([w.doc.tier, w.enforced, w.stored], ["pro", [], []]);
  });
}

test("a status we do not know matters only on a plan better than the one that runs", () => {
  assert.deepEqual(settledOn(item("enterprise", "paused"), FREE_RUNNING), ["free", false], "no tier for it: cannot rule it out");
  assert.deepEqual(settledOn(item("pro", "paused"), item("indie", "active")), ["indie", false]);
  assert.deepEqual(settledOn(item("indie", "paused"), item("pro", "active")), ["pro", true]);
  assert.deepEqual(settledOn(item("pro", "paused"), item("pro", "active")), ["pro", true]);
  assert.deepEqual(settledOn(item("free_user", "paused"), FREE_RUNNING), ["free", true]);
});

test("the statuses Clerk's SDK lists keep their meaning", () => {
  // BillingSubscriptionItemStatus in @clerk/backend.
  const old = { endedAt: NOW - DAY, periodEnd: NOW - DAY };
  for (const status of ["active", "upcoming", "past_due", "canceled"]) {
    assert.deepEqual(settledOn(item("pro", status)), ["pro", true], status);
  }
  for (const status of ["ended", "expired", "canceled", "abandoned"]) {
    assert.deepEqual(settledOn(item("pro", status, old), FREE_RUNNING), ["free", true], status);
  }
  assert.deepEqual(settledOn(item("pro", "incomplete", { createdAt: NOW - 1000 }), FREE_RUNNING), ["free", false]);
  assert.deepEqual(settledOn(item("pro", "incomplete"), FREE_RUNNING), ["free", true], "an old checkout");
});

// ── The strict lookup ───────────────────────────────────────────────────────

test("a user answer without readable metadata throws: a lifetime grant would be read as Free", async () => {
  const answering = (user: unknown): EntitlementClient => ({
    users: { getUser: async () => user as { publicMetadata?: Record<string, unknown> | null } },
    billing: { getUserBillingSubscription: async () => ({ subscriptionItems: [FREE_RUNNING] }) },
  });
  const lookup = (user: unknown) => fetchEntitlement("user_1", RULES, NOW, { clients: [answering(user)] });
  for (const publicMetadata of [undefined, null, "x", 7, []]) {
    await assert.rejects(lookup({ publicMetadata }), /metadata/, String(publicMetadata));
  }
  // The SDK turns a missing field into {}. What Clerk sent says so.
  await assert.rejects(lookup({ publicMetadata: {}, raw: { id: "user_1" } }), /metadata/);
  await assert.rejects(lookup({ publicMetadata: {}, raw: { id: "user_1", public_metadata: null } }), /metadata/);
  // A user with nothing set: Clerk sends {}.
  assert.deepEqual(await lookup({ publicMetadata: {} }), { kind: "known", tier: "free", planKey: "free_user", settled: true });
  assert.deepEqual(await lookup({ publicMetadata: {}, raw: { public_metadata: {} } }), { kind: "known", tier: "free", planKey: "free_user", settled: true });
  const grant = await lookup({ publicMetadata: { lifetimeNano: true }, raw: { public_metadata: { lifetimeNano: true } } });
  assert.equal(grant?.kind === "known" && grant.tier, "pro");
});

test("an answer we cannot read throws", () => {
  for (const bad of [null, undefined, {}, { subscriptionItems: "x" }, { subscriptionItems: [{ status: "active" }] }]) {
    assert.throws(() => readEntitlement({}, bad, RULES, NOW));
  }
});

test("the dev instance is asked only when production does not know the user", async () => {
  const client = (user: () => Promise<{ publicMetadata: Record<string, unknown> }>): EntitlementClient => ({
    users: { getUser: user },
    billing: { getUserBillingSubscription: async () => ({ subscriptionItems: [FREE_RUNNING] }) },
  });
  const dev = client(async () => ({ publicMetadata: {} }));
  const missing = client(async () => { throw clerkError(404); });
  const down = client(async () => { throw clerkError(503); });
  assert.equal((await fetchEntitlement("user_1", RULES, NOW, { clients: [missing, dev] }))?.kind, "known");
  assert.equal(await fetchEntitlement("user_1", RULES, NOW, { clients: [missing, missing] }), null);
  await assert.rejects(fetchEntitlement("user_1", RULES, NOW, { clients: [down, dev] }), /clerk 503/);
});

test("gone means every instance answered 404, and nothing else", async () => {
  const client = (error?: Error) => ({ users: { getUser: async () => { if (error) throw error; return {}; } } });
  assert.equal(await isGoneFromClerk("user_1", [client(clerkError(404)), client(clerkError(404))]), true);
  assert.equal(await isGoneFromClerk("user_1", [client(clerkError(404)), client()]), false);
  for (const status of [401, 403, 429, 500]) {
    await assert.rejects(isGoneFromClerk("user_1", [client(clerkError(404)), client(clerkError(status))]));
  }
  await assert.rejects(isGoneFromClerk("user_1", []));
});
