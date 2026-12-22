import test from "node:test";
import assert from "node:assert/strict";

import { CONFIG, TIER_LIMITS, type Tier } from "../config";
import {
  activePlanKeys,
  buildPurgeStatement,
  isClerkNotFound,
  resolveRetentionTier,
  runHistoryPurge,
  type ClerkAccount,
  type PurgeDeps,
  type PurgeOutcome,
  type PurgeRequest,
} from "../history-retention";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23, 4, 10);
const TIERS = Object.keys(TIER_LIMITS) as Tier[];
const PLAN_KEYS: Record<string, string> = { free: "free_user", indie: "indie", nano: "nanov2", pro: "pro" };

interface Account {
  id: string;
  oldestDays: number;
  /** User doc `tier`. Leave out for no doc. */
  doc?: { tier: unknown };
  /** null: not in Clerk. */
  clerk?: ClerkAccount | null;
  /** Active plan slugs in Clerk. */
  plans?: string[] | "fails";
  /** Answer of the single-user lookup when there is no user doc. */
  missing?: boolean | "fails";
  ownsChecks?: boolean;
}

const known = (id: string, tier: string, oldestDays: number, over: Partial<Account> = {}): Account => ({
  id, oldestDays, doc: { tier }, plans: [PLAN_KEYS[tier] ?? "pro"], ...over,
});
// A paid account that loses nothing, so the plausibility check passes.
const anchor = known("anchor", "pro", 100);

async function run(accounts: Account[], over: Partial<PurgeDeps> = {}) {
  const deletes: PurgeRequest[] = [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const outcome = await runHistoryPurge({
    now: NOW,
    planTiers: { free_user: "free", indie: "indie", nano: "pro", nanov2: "nano", pro: "pro", agency: "pro" },
    listCandidates: async () => accounts.map((a) => ({ userId: a.id, oldestMs: NOW - a.oldestDays * DAY })),
    readStoredTiers: async () =>
      new Map(accounts.flatMap((a) => (a.doc ? [[a.id, a.doc.tier] as [string, unknown]] : []))),
    readClerkAccounts: async () =>
      new Map(accounts.flatMap((a) =>
        a.clerk === null ? [] : [[a.id, a.clerk ?? { hasProGrant: false }] as [string, ClerkAccount]])),
    fetchActivePlanKeys: async (id) => {
      const plans = byId.get(id)?.plans;
      if (!plans || plans === "fails") throw new Error("Clerk unavailable");
      return plans;
    },
    isMissingInClerk: async (id) => {
      const missing = byId.get(id)?.missing;
      if (missing === undefined || missing === "fails") throw new Error("Clerk unavailable");
      return missing;
    },
    ownsChecks: async (id) => byId.get(id)?.ownsChecks === true,
    deleteRows: async (r) => { deletes.push(r); return 1; },
    ...over,
  });
  /** Days of history the account is left with, or null when it loses nothing. */
  const cutDays = (id: string) => {
    const g = deletes[0]?.groups.find((x) => x.userIds.includes(id));
    return g ? (NOW - g.cutoffMs) / DAY : null;
  };
  return { outcome, deletes, cutDays };
}

const keptReason = (o: PurgeOutcome, id: string) =>
  o.status === "done" ? o.kept.find((k) => k.userId === id)?.reason : undefined;

test("every tier is cut at its own TIER_LIMITS retention, in one statement", async () => {
  const accounts = TIERS.map((t) => known(`u_${t}`, t, TIER_LIMITS[t].retentionDays + 1));
  const { deletes, cutDays } = await run([anchor, ...accounts]);
  assert.equal(deletes.length, 1);
  for (const t of TIERS) assert.equal(cutDays(`u_${t}`), TIER_LIMITS[t].retentionDays, t);
  assert.equal(cutDays("anchor"), null);
});

test("no tier loses rows inside its retention", async () => {
  const { deletes } = await run(TIERS.map((t) => known(`u_${t}`, t, TIER_LIMITS[t].retentionDays - 1)));
  assert.equal(deletes.length, 0);
});

test("Indie and Nano keep history past the Free cutoff", async () => {
  const { cutDays } = await run([known("i", "indie", 61), known("n", "nano", 300), known("f", "free", 61)]);
  assert.equal(cutDays("i"), null);
  assert.equal(cutDays("n"), null);
  assert.equal(cutDays("f"), TIER_LIMITS.free.retentionDays);
});

test("legacy names: agency and scale follow Pro, premium follows Nano", async () => {
  assert.equal(resolveRetentionTier("agency"), "pro");
  assert.equal(resolveRetentionTier("scale"), "pro");
  assert.equal(resolveRetentionTier("premium"), "nano");
  const { cutDays } = await run([
    known("in", "agency", 1000, { plans: ["agency"] }),
    known("out", "agency", 1096, { plans: ["agency"] }),
  ]);
  assert.equal(cutDays("in"), null);
  assert.equal(cutDays("out"), TIER_LIMITS.pro.retentionDays);
});

test("an unknown or missing tier keeps its rows and is reported", async () => {
  for (const tier of ["enterprise", "", null, undefined, 3, "toString", "__proto__"]) {
    const { outcome, deletes } = await run([
      anchor,
      { id: "x", oldestDays: 900, doc: { tier }, plans: ["free_user"] },
    ]);
    assert.equal(deletes.length, 0, String(tier));
    assert.equal(keptReason(outcome, "x"), "unknown_tier");
  }
});

test("a failed Clerk lookup keeps that account and still purges the others", async () => {
  const { outcome, cutDays } = await run([
    anchor, known("down", "free", 400, { plans: "fails" }), known("ok", "free", 61),
  ]);
  assert.equal(cutDays("down"), null);
  assert.equal(keptReason(outcome, "down"), "clerk_lookup_failed");
  assert.equal(cutDays("ok"), TIER_LIMITS.free.retentionDays);
});

test("any active plan slug we do not map keeps the rows, in any order", async () => {
  for (const plans of [["enterprise"], ["free_user", "enterprise"], ["enterprise", "free_user"], ["toString"]]) {
    const { outcome, deletes } = await run([anchor, known("x", "free", 400, { plans })]);
    assert.equal(deletes.length, 0, plans.join());
    assert.equal(keptReason(outcome, "x"), "unknown_plan");
  }
});

test("with several active plans the longest retention wins", async () => {
  const { cutDays } = await run([
    anchor,
    known("a", "free", 400, { plans: ["free_user", "nanov2", "indie"] }),
    known("b", "free", 400, { plans: ["pro", "free_user"] }),
    known("none", "free", 400, { plans: [] }),
  ]);
  assert.equal(cutDays("a"), TIER_LIMITS.nano.retentionDays);
  assert.equal(cutDays("b"), null);
  assert.equal(cutDays("none"), TIER_LIMITS.free.retentionDays);
});

test("activePlanKeys lists every active slug and throws on an answer it cannot read", () => {
  const item = (status: string, slug?: string) => ({ status, plan: slug === undefined ? null : { slug } });
  assert.deepEqual(
    activePlanKeys({ subscriptionItems: [
      item("active", "free_user"), item("upcoming", "enterprise"), item("past_due", "pro"), item("ended", "indie"),
    ] }),
    ["free_user", "enterprise", "pro"],
  );
  assert.deepEqual(activePlanKeys({ subscriptionItems: [] }), []);
  for (const bad of [null, undefined, "x", {}, { subscriptionItems: [item("active")] }]) {
    assert.throws(() => activePlanKeys(bad));
  }
});

test("only a 404 counts as missing from Clerk", () => {
  assert.equal(isClerkNotFound(Object.assign(new Error("not found"), { status: 404 })), true);
  for (const e of [new Error("timeout"), { status: 401 }, { status: 429 }, { status: 500 }, null, undefined]) {
    assert.equal(isClerkNotFound(e), false);
  }
});

test("a failed bulk lookup aborts the run before any delete", async () => {
  for (const dep of ["listCandidates", "readStoredTiers", "readClerkAccounts"] as const) {
    let deleted = false;
    await assert.rejects(run([anchor, known("f", "free", 61)], {
      [dep]: async () => { throw new Error("down"); },
      deleteRows: async () => { deleted = true; return 0; },
    }), /down/);
    assert.equal(deleted, false, dep);
  }
});

test("no paid account at all skips the run", async () => {
  const { outcome, deletes } = await run([known("a", "free", 61), known("b", "free", 400)]);
  assert.deepEqual(outcome, { status: "skipped", reason: "no_paid_accounts" });
  assert.equal(deletes.length, 0);
});

test("a stale 'free' on the user doc does not shorten a paid plan", async () => {
  const { deletes } = await run([
    anchor,
    known("nano", "free", 300, { plans: ["nanov2"] }),
    // Billing says free, but the lifetime grant is in Clerk metadata.
    known("lifetime", "free", 900, { clerk: { hasProGrant: true } }),
  ]);
  assert.equal(deletes.length, 0);
});

test("a running reverse trial (doc nano, Clerk free) keeps Nano retention", async () => {
  const { cutDays } = await run([known("t", "nano", 100, { plans: ["free_user"] })]);
  assert.equal(cutDays("t"), null);
});

test("a confirmed downgrade is cut at the new plan's retention", async () => {
  const { deletes, cutDays } = await run([anchor, known("d", "free", 800)]);
  assert.equal(cutDays("d"), TIER_LIMITS.free.retentionDays);
  assert.equal(deletes[0].floorMs, NOW - 800 * DAY);
});

test("no user doc: purged only when Clerk confirms the account is gone and it owns no checks", async () => {
  const { outcome, cutDays } = await run([
    anchor,
    { id: "deleted", oldestDays: 61, clerk: null, missing: true },
    { id: "found", oldestDays: 61, clerk: null, missing: false },
    { id: "unsure", oldestDays: 61, clerk: null, missing: "fails" },
    { id: "live", oldestDays: 61 },
    { id: "checks", oldestDays: 61, clerk: null, missing: true, ownsChecks: true },
    known("doc_only", "free", 61, { clerk: null }),
  ]);
  assert.equal(cutDays("deleted"), TIER_LIMITS.free.retentionDays);
  assert.equal(keptReason(outcome, "live"), "no_user_doc");
  assert.equal(keptReason(outcome, "found"), "no_user_doc");
  assert.equal(keptReason(outcome, "unsure"), "clerk_lookup_failed");
  assert.equal(keptReason(outcome, "checks"), "no_user_doc");
  assert.equal(keptReason(outcome, "doc_only"), "not_in_clerk");
});

test("partition expiry is never shorter than the longest tier", () => {
  for (const t of TIERS) {
    assert.ok(CONFIG.getMaxHistoryRetentionDays() >= CONFIG.getHistoryRetentionDaysForTier(t));
  }
});

test("the statement is bounded on both sides and names every account", () => {
  const { query, params } = buildPurgeStatement("p.d.t", {
    floorMs: NOW - 95 * DAY,
    groups: [
      { tier: "free", cutoffMs: NOW - 60 * DAY, userIds: ["a", "b"] },
      { tier: "indie", cutoffMs: NOW - 90 * DAY, userIds: ["c"] },
    ],
  });
  assert.match(query, /timestamp >= @floor\s+AND timestamp < @newestCutoff/);
  assert.match(query, /timestamp < @cutoff1 AND user_id IN UNNEST\(@users1\)/);
  assert.doesNotMatch(query, /NOT IN/);
  assert.deepEqual(params, {
    floor: new Date(NOW - 95 * DAY),
    newestCutoff: new Date(NOW - 60 * DAY),
    cutoff0: new Date(NOW - 60 * DAY), users0: ["a", "b"],
    cutoff1: new Date(NOW - 90 * DAY), users1: ["c"],
  });
  assert.throws(() => buildPurgeStatement("p.d.t", { floorMs: 0, groups: [] }));
});
