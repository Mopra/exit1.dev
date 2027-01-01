import test from "node:test";
import assert from "node:assert/strict";

import { CONFIG, TIER_LIMITS, type Tier } from "../config";
import {
  activePlanKeys,
  buildPurgeStatement,
  isClerkNotFound,
  planHistoryFloorMs,
  REPORT_PURGE_EXTRA_DAYS,
  resolveRetentionTier,
  runHistoryPurge,
  type ClerkAccount,
  type PurgeDeps,
  type PurgeOutcome,
  type PurgeRequest,
  type PurgeTable,
  type StoredUser,
} from "../history-retention";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23, 4, 10);
const TIERS = Object.keys(TIER_LIMITS) as Tier[];
const PLAN_KEYS: Record<string, string> = { free: "free_user", indie: "indie", nano: "nanov2", pro: "pro" };

interface Account {
  id: string;
  /** Age of the oldest raw row. */
  oldestDays: number;
  /** Age in UTC days of the oldest daily summary. Leave out for none. */
  summaryDays?: number;
  /** User doc `tier`. Leave out for no doc. */
  doc?: { tier: unknown; planHoldUntil?: unknown };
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

const TODAY = Math.floor(NOW / DAY) * DAY;

async function run(
  accounts: Account[],
  over: Partial<PurgeDeps> = {},
  overTable: { history?: Partial<PurgeTable>; summaries?: Partial<PurgeTable> } = {},
  moreTables: PurgeTable[] = [],
) {
  const deletes: PurgeRequest[] = [];
  const summaryDeletes: PurgeRequest[] = [];
  const judged: string[] = [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const outcome = await runHistoryPurge({
    now: NOW,
    planTiers: { free_user: "free", indie: "indie", nano: "pro", nanov2: "nano", pro: "pro", agency: "pro" },
    tables: [
      {
        name: "history", wholeDays: false,
        // As the query does: accounts with nothing older than the shortest retention are not listed.
        listCandidates: async (olderThan) => accounts
          .map((a) => ({ userId: a.id, oldestMs: NOW - a.oldestDays * DAY })).filter((c) => c.oldestMs < olderThan),
        deleteRows: async (r) => { deletes.push(r); return 1; },
        ...overTable.history,
      },
      {
        name: "summaries", wholeDays: true,
        listCandidates: async (olderThan) => accounts.filter((a) => a.summaryDays !== undefined)
          .map((a) => ({ userId: a.id, oldestMs: TODAY - a.summaryDays! * DAY })).filter((c) => c.oldestMs < olderThan),
        deleteRows: async (r) => { summaryDeletes.push(r); return 1; },
        ...overTable.summaries,
      },
      ...moreTables,
    ],
    readStoredUsers: async () =>
      new Map(accounts.flatMap((a) => (a.doc ? [[a.id, a.doc] as [string, StoredUser]] : []))),
    readClerkAccounts: async () =>
      new Map(accounts.flatMap((a) =>
        a.clerk === null ? [] : [[a.id, a.clerk ?? { hasProGrant: false }] as [string, ClerkAccount]])),
    fetchActivePlanKeys: async (id) => {
      judged.push(id);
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
    ...over,
  });
  /** Days of history the account is left with, or null when it loses nothing. */
  const cutDays = (id: string) => {
    const g = deletes[0]?.groups.find((x) => x.userIds.includes(id));
    return g ? (NOW - g.cutoffMs) / DAY : null;
  };
  /** The oldest UTC day of summaries the account is left with, counted back from today, or null when it loses none. */
  const summaryDaysLeft = (id: string) => {
    const g = summaryDeletes[0]?.groups.find((x) => x.userIds.includes(id));
    return g ? (TODAY - g.cutoffMs) / DAY : null;
  };
  return { outcome, deletes, cutDays, summaryDeletes, summaryDaysLeft, judged };
}

const tableResult = (o: PurgeOutcome, name: string) =>
  o.status === "done" ? o.tables.find((t) => t.table === name) : undefined;

const keptReason = (o: PurgeOutcome, id: string) =>
  o.status === "done" ? o.kept.find((k) => k.userId === id)?.reason : undefined;

test("each plan reads the daily tables as far back as it is sold, and a failed lookup hides nothing", () => {
  for (const t of TIERS) {
    assert.equal((NOW - planHistoryFloorMs({ tier: t, failedOpen: false }, NOW)) / DAY, TIER_LIMITS[t].retentionDays);
  }
  const guess = planHistoryFloorMs({ tier: "free", failedOpen: true }, NOW);
  assert.equal((NOW - guess) / DAY, CONFIG.getMaxHistoryRetentionDays());
});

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
  const fail = async () => { throw new Error("down"); };
  for (const dep of ["listCandidates", "readStoredUsers", "readClerkAccounts"] as const) {
    let deleted = false;
    const table: Partial<PurgeTable> = {
      deleteRows: async () => { deleted = true; return 0; },
      ...(dep === "listCandidates" ? { listCandidates: fail } : {}),
    };
    await assert.rejects(run(
      [anchor, known("f", "free", 61, { summaryDays: 61 })],
      dep === "listCandidates" ? {} : { [dep]: fail },
      { history: table, summaries: table },
    ), /down/);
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

const heldFree = (id: string, planHoldUntil: unknown, tier: unknown = "free") =>
  known(id, "free", 800, { summaryDays: 800, doc: { tier, planHoldUntil } });

test("an account on hold loses nothing in either table, and the others are purged as usual", async () => {
  const { outcome, cutDays, summaryDaysLeft, judged } = await run([
    anchor, heldFree("held", NOW + 1), heldFree("heldOddTier", NOW + DAY, "enterprise"), known("f", "free", 61, { summaryDays: 61 }),
  ]);
  for (const id of ["held", "heldOddTier"]) {
    assert.equal(cutDays(id), null, id);
    assert.equal(summaryDaysLeft(id), null, id);
    assert.equal(keptReason(outcome, id), "on_hold", id);
  }
  assert.equal(cutDays("f"), TIER_LIMITS.free.retentionDays);
  assert.equal(summaryDaysLeft("f"), TIER_LIMITS.free.retentionDays);
  assert.deepEqual(judged, ["f"]);
});

test("a hold that ended, or none, is purged at the plan's retention", async () => {
  for (const until of [NOW, NOW - 1, undefined, null]) {
    const { outcome, cutDays, summaryDaysLeft } = await run([anchor, heldFree("x", until)]);
    assert.equal(cutDays("x"), TIER_LIMITS.free.retentionDays, String(until));
    assert.equal(summaryDaysLeft("x"), TIER_LIMITS.free.retentionDays, String(until));
    assert.equal(keptReason(outcome, "x"), undefined);
  }
});

test("a hold that can't be read keeps the rows", async () => {
  for (const until of ["soon", Math.floor(NOW / 1000), NaN, true, {}]) {
    const { outcome, deletes, summaryDeletes } = await run([anchor, heldFree("x", until)]);
    assert.equal(deletes.length + summaryDeletes.length, 0, String(until));
    assert.equal(keptReason(outcome, "x"), "on_hold");
  }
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

test("summaries: each plan keeps today and its retention in whole days back", async () => {
  const at = (days: number) => [anchor, ...TIERS.map((t) => known(`u_${t}`, t, 1, { summaryDays: TIER_LIMITS[t].retentionDays + days }))];
  // The day the cutoff falls in is still shown on status pages and by /stats.
  assert.equal((await run(at(0))).summaryDeletes.length, 0);
  const { deletes, summaryDeletes, summaryDaysLeft } = await run(at(1));
  assert.equal(deletes.length, 0);
  assert.equal(summaryDeletes.length, 1);
  for (const t of TIERS) assert.equal(summaryDaysLeft(`u_${t}`), TIER_LIMITS[t].retentionDays, t);
});

test("an account with old rows in both tables, or in the summaries only, is judged once", async () => {
  const { judged, cutDays, summaryDaysLeft } = await run([
    anchor, known("both", "free", 70, { summaryDays: 70 }), known("only", "free", 5, { summaryDays: 70 }),
    { id: "gone", oldestDays: 5, summaryDays: 70, clerk: null, missing: true },
  ]);
  assert.deepEqual(judged.sort(), ["both", "only"]);
  assert.equal(cutDays("both"), 60);
  assert.equal(cutDays("only"), null);
  for (const id of ["both", "only", "gone"]) assert.equal(summaryDaysLeft(id), 60, id);
});

test("summaries follow the same fail-safe rules: unsure means keep, in both tables", async () => {
  const old = { summaryDays: 400 };
  const { outcome, deletes, summaryDeletes } = await run([
    anchor,
    { id: "tier", oldestDays: 400, doc: { tier: "enterprise" }, plans: ["free_user"], ...old },
    known("clerk", "free", 400, { plans: "fails", ...old }),
    known("plan", "free", 400, { plans: ["enterprise"], ...old }),
    known("notInClerk", "free", 400, { clerk: null, ...old }),
    { id: "unsure", oldestDays: 400, clerk: null, missing: "fails", ...old },
    known("grant", "free", 400, { clerk: { hasProGrant: true }, ...old }),
    known("paid", "free", 300, { plans: ["nanov2"], summaryDays: 300 }),
  ]);
  assert.equal(deletes.length, 0);
  assert.equal(summaryDeletes.length, 0);
  // Reported once each, though they are old in two tables.
  assert.deepEqual(outcome.status === "done" && outcome.kept.map((k) => k.userId).sort(), ["clerk", "notInClerk", "plan", "tier", "unsure"]);
});

for (const [broken, healthy] of [["history", "summaries"], ["summaries", "history"]] as const) {
  for (const step of ["listCandidates", "deleteRows"] as const) {
    test(`a failed ${step} on ${broken} leaves ${healthy} to be purged as usual`, async () => {
      const accounts = [anchor, known("f", "free", 70, { summaryDays: 70 }), known("i", "indie", 70, { summaryDays: 70 })];
      const fine = await run(accounts);
      const { outcome, deletes, summaryDeletes } = await run(accounts, {}, {
        [broken]: { [step]: async () => { throw new Error("bq down"); } },
      });
      assert.match(tableResult(outcome, broken)!.error!, /bq down/);
      assert.equal(tableResult(outcome, healthy)!.error, undefined);
      assert.equal(tableResult(outcome, healthy)!.deletedRows, 1);
      const [got, want] = healthy === "history" ? [deletes, fine.deletes] : [summaryDeletes, fine.summaryDeletes];
      assert.deepEqual(got, want);
      assert.deepEqual(got[0].groups.map((g) => [g.tier, g.userIds]), [["free", ["f"]]]);
    });
  }
}

// check_report_daily: error texts and addresses copied from the raw history.
const reportTable = (rows: Record<string, number>, over: Partial<PurgeTable> = {}) => {
  const deletes: PurgeRequest[] = [];
  const table: PurgeTable = {
    name: "reports", wholeDays: true, extraDays: REPORT_PURGE_EXTRA_DAYS,
    listCandidates: async (olderThan) => Object.entries(rows)
      .map(([userId, days]) => ({ userId, oldestMs: TODAY - days * DAY })).filter((c) => c.oldestMs < olderThan),
    deleteRows: async (r) => { deletes.push(r); return 2; },
    ...over,
  };
  return { table, deletes };
};

test("report facts follow the verdict of the account: cut by whole days, kept on hold or when unsure", async () => {
  const { table, deletes } = reportTable({ anchor: 100, f: 62, edge: 61, held: 800, unsure: 400, gone: 70 });
  const { outcome } = await run([
    anchor, known("f", "free", 5), known("edge", "free", 5), heldFree("held", NOW + DAY),
    known("unsure", "free", 5, { plans: "fails" }), { id: "gone", oldestDays: 5, clerk: null, missing: true },
  ], {}, {}, [table]);
  assert.deepEqual(deletes, [{
    floorMs: TODAY - 70 * DAY,
    groups: [{ tier: "free", cutoffMs: TODAY - (TIER_LIMITS.free.retentionDays + 1) * DAY, userIds: ["f", "gone"] }],
  }]);
  assert.equal(keptReason(outcome, "held"), "on_hold");
  assert.equal(keptReason(outcome, "unsure"), "clerk_lookup_failed");
});

test("the extra day of the report table leaves the raw history purge byte for byte as it was", async () => {
  const accounts = [anchor, ...TIERS.map((t) => known(`u_${t}`, t, TIER_LIMITS[t].retentionDays + 1, { summaryDays: TIER_LIMITS[t].retentionDays + 1 }))];
  const { table, deletes: reportDeletes } = reportTable(Object.fromEntries(TIERS.map((t) => [`u_${t}`, TIER_LIMITS[t].retentionDays + 2])));
  const { deletes, summaryDeletes } = await run(accounts, {}, {}, [table]);
  const cuts = (r: PurgeRequest) => Object.fromEntries(r.groups.map((g) => [g.tier, g.cutoffMs]));
  const expected = (from: number, extra: number) => Object.fromEntries(TIERS.map((t) => [t, from - (TIER_LIMITS[t].retentionDays + extra) * DAY]));
  assert.deepEqual(cuts(deletes[0]), expected(NOW, 0));
  assert.deepEqual(cuts(summaryDeletes[0]), expected(TODAY, 0));
  assert.deepEqual(cuts(reportDeletes[0]), expected(TODAY, 1));
  const { query } = buildPurgeStatement("p.d.t", { floorMs: 0, groups: [{ tier: "free", cutoffMs: 1, userIds: ["a"] }] });
  assert.equal(query, `
    DELETE FROM \`p.d.t\`
    WHERE timestamp >= @floor
      AND timestamp < @newestCutoff
      AND ((timestamp < @cutoff0 AND user_id IN UNNEST(@users0)))
  `);
});

test("a broken report table, or one without rows, changes nothing for the other tables", async () => {
  const accounts = [anchor, known("f", "free", 70, { summaryDays: 70 })];
  const fine = await run(accounts);
  const fail = async () => { throw new Error("bq down"); };
  for (const [table, error] of [
    [reportTable({}).table, undefined],
    [reportTable({}, { listCandidates: fail }).table, /bq down/],
    [reportTable({ f: 70 }, { deleteRows: fail }).table, /bq down/],
  ] as const) {
    const { outcome, deletes, summaryDeletes } = await run(accounts, {}, {}, [table]);
    assert.deepEqual([deletes, summaryDeletes], [fine.deletes, fine.summaryDeletes]);
    if (error) assert.match(tableResult(outcome, "reports")!.error!, error);
    else assert.equal(tableResult(outcome, "reports")!.error, undefined);
  }
});

test("the summaries statement compares days, bounded on both sides", () => {
  const { query, params } = buildPurgeStatement("p.d.s", {
    floorMs: TODAY - 61 * DAY,
    groups: [{ tier: "free", cutoffMs: TODAY - 60 * DAY, userIds: ["a"] }],
  }, "day");
  assert.match(query, /WHERE day >= DATE\(@floor\)\s+AND day < DATE\(@newestCutoff\)/);
  assert.match(query, /\(day < DATE\(@cutoff0\) AND user_id IN UNNEST\(@users0\)\)/);
  assert.doesNotMatch(query, /timestamp/);
  assert.deepEqual(params.cutoff0, new Date(TODAY - 60 * DAY));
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
