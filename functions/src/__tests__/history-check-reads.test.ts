// The Firestore reads of history.ts that go through checks-repo, users-repo and
// check-ownership: the ownership read of each history callable, the batch
// ownership query in chunks of 30, and the two reads of the nightly purge.
// Runs against a small recording client. BigQuery is replaced by stubs on the
// module's exports and Clerk by the in-process fake, so nothing leaves the box.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clerk, installFakeClerk, resetClerk } from "./fake-clerk";
import { PLAN_HOLD_FIELD } from "../plan-hold-policy";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const bigquery = require("../bigquery") as Record<string, unknown>;
const reportMetrics = require("../report-metrics") as typeof import("../report-metrics");
const { buildReport } = require("../report-policy") as typeof import("../report-policy");
const history = require("../history") as typeof import("../history");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Filter = [string, string, unknown];
type QueryState = { collection: string; filters: Filter[]; limit: number | null };

const DAY = 24 * 60 * 60 * 1000;

const store = new Map<string, Doc>();
/** Every read and write, in order, as one line each. */
const log: string[] = [];

const put = (collection: string, id: string, doc: Doc) => store.set(`${collection}/${id}`, doc);

const snapshotOf = (collection: string, id: string) => {
  const doc = store.get(`${collection}/${id}`);
  return {
    id,
    exists: !!doc,
    data: () => (doc ? { ...doc } : undefined),
    ref: { delete: async () => { log.push(`delete ${collection}/${id}`); } },
  };
};

const docRef = (collection: string, id: string) => ({
  id,
  collection,
  get: async () => {
    log.push(`get ${collection}/${id}`);
    return snapshotOf(collection, id);
  },
  set: async (data: Doc) => {
    log.push(`set ${collection}/${id}`);
    store.set(`${collection}/${id}`, data);
  },
});

const matches = (id: string, doc: Doc, [field, op, value]: Filter): boolean => {
  const stored = field === "__name__" ? id : doc[field];
  if (op === "==") return stored === value;
  if (op === "in") return (value as unknown[]).includes(stored);
  throw new Error(`operator ${op} is not expected here`);
};

const query = (state: QueryState): Record<string, unknown> => ({
  where: (field: string, op: string, value: unknown) => query({ ...state, filters: [...state.filters, [field, op, value]] }),
  limit: (limit: number) => query({ ...state, limit }),
  get: async () => {
    const prefix = `${state.collection}/`;
    let ids = [...store.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .filter((id) => state.filters.every((filter) => matches(id, store.get(prefix + id)!, filter)));
    if (state.limit !== null) ids = ids.slice(0, state.limit);
    log.push(`query ${state.collection} ${JSON.stringify(state.filters)} limit=${state.limit} returned=${ids.length}`);
    const docs = ids.map((id) => snapshotOf(state.collection, id));
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

Object.assign(firestore, {
  collection: (name: string) => ({
    doc: (id: string) => docRef(name, id),
    ...query({ collection: name, filters: [], limit: null }),
  }),
  // The tier lookup stores what it found. Not under test, but it must not reach a real project.
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
    get: (ref: { get: () => Promise<unknown> }) => ref.get(),
    set: (ref: { id: string; collection: string }) => { log.push(`tx.set ${ref.collection}/${ref.id}`); },
    update: (ref: { id: string; collection: string }) => { log.push(`tx.update ${ref.collection}/${ref.id}`); },
  }),
  getAll: async (...args: unknown[]) => {
    const last = args[args.length - 1] as { fieldMask?: string[] };
    const options = last && Array.isArray(last.fieldMask) ? last : null;
    const refs = (options ? args.slice(0, -1) : args) as Array<{ id: string; collection: string }>;
    if (refs.length === 0) throw new Error("getAll needs at least one document");
    log.push(`getAll ${refs[0].collection} x${refs.length} first=${refs[0].id} mask=${JSON.stringify(options?.fieldMask ?? null)}`);
    return refs.map((ref) => {
      const snap = snapshotOf(ref.collection, ref.id);
      if (!options) return snap;
      const full = snap.data();
      const masked = full ? Object.fromEntries(Object.entries(full).filter(([key]) => options.fieldMask!.includes(key))) : undefined;
      return { ...snap, data: () => masked };
    });
  },
});

/**
 * BigQuery never runs here. Every function history.ts calls is replaced once,
 * before the first call: the callables load the module with import(), which
 * copies the exports the first time and keeps that copy. A test sets the
 * answer; a call without one fails the test.
 */
const bigQueryCalls: Array<{ name: string; args: unknown[] }> = [];
const answers = new Map<string, unknown>();
for (const name of [
  "getCheckHistory", "getCheckHistoryTablePage", "getUptimeFromDailySummaries", "getPreAggregatedDailySummary",
  "getCheckHistoryForStats", "listAccountsWithOldHistory", "listAccountsWithOldSummaries", "purgeOldCheckHistory",
  "purgeOldDailySummaries", "listAccountsWithOldReports", "purgeOldReports",
]) {
  assert.equal(typeof bigquery[name], "function", `bigquery.${name} exists`);
  bigquery[name] = async (...args: unknown[]) => {
    if (!answers.has(name)) throw new Error(`BigQuery ${name} was not expected`);
    bigQueryCalls.push({ name, args });
    return answers.get(name);
  };
}
const stubBigQuery = (name: string, answer: unknown) => answers.set(name, answer);

/** What getCheckReportMetrics asked for: [websiteId, userId, window, options]. */
const reportReads: Parameters<typeof reportMetrics.getReport>[] = [];
(reportMetrics as Record<string, unknown>).getReport = async (...args: (typeof reportReads)[number]) => {
  reportReads.push(args);
  const [, , window, { timeZone, nowMs }] = args;
  return buildReport({ window, timeZone, nowMs, rows: [], points: [] });
};

beforeEach(() => {
  store.clear();
  log.length = 0;
  bigQueryCalls.length = 0;
  reportReads.length = 0;
  answers.clear();
  resetClerk();
});

type Callable = { run: (request: unknown) => Promise<unknown> };
const call = (fn: unknown, uid: string, data: Doc) => (fn as Callable).run({ auth: { uid }, data });
const checkReads = () => log.filter((line) => line.includes("checks"));

const RANGE = { startDate: Date.now() - 7 * DAY, endDate: Date.now() };

/** The five callables that read one check and compare its owner. */
const single: Array<{ name: string; fn: unknown; coded: boolean; prefix: string }> = [
  { name: "getCheckHistoryBigQuery", fn: history.getCheckHistoryBigQuery, coded: true, prefix: "" },
  { name: "getCheckStatsBigQuery", fn: history.getCheckStatsBigQuery, coded: true, prefix: "" },
  { name: "getCheckHistoryDailySummary", fn: history.getCheckHistoryDailySummary, coded: true, prefix: "" },
  { name: "getCheckReportMetrics", fn: history.getCheckReportMetrics, coded: true, prefix: "" },
  { name: "getCheckHistoryForStats", fn: history.getCheckHistoryForStats, coded: false, prefix: "Failed to get check history for stats: " },
];

for (const { name, fn, coded, prefix } of single) {
  test(`${name}: a missing check is one read and "Website not found"`, async () => {
    await assert.rejects(call(fn, `u-${name}`, { websiteId: "gone", ...RANGE }), (error: Error & { code?: string }) => {
      assert.equal(error.message, `${prefix}Website not found`);
      assert.equal(error.code, coded ? "not-found" : undefined);
      return true;
    });
    assert.deepEqual(log, ["get checks/gone"]);
    assert.equal(bigQueryCalls.length, 0);
  });

  test(`${name}: another account's check is one read and "Access denied"`, async () => {
    put("checks", "c1", { userId: "someone-else", createdAt: 5 });
    await assert.rejects(call(fn, `u-${name}`, { websiteId: "c1", ...RANGE }), (error: Error & { code?: string }) => {
      assert.equal(error.message, `${prefix}Access denied`);
      assert.equal(error.code, coded ? "permission-denied" : undefined);
      return true;
    });
    assert.deepEqual(log, ["get checks/c1"]);
    assert.equal(bigQueryCalls.length, 0);
  });
}

test("getCheckHistoryBigQuery: the owner passes after one read and BigQuery gets the account id", async () => {
  put("checks", "c1", { userId: "owner-a" });
  stubBigQuery("getCheckHistory", []);
  const result = await call(history.getCheckHistoryBigQuery, "owner-a", { websiteId: "c1" }) as { success: boolean };
  assert.equal(result.success, true);
  assert.deepEqual(log, ["get checks/c1"]);
  assert.equal(bigQueryCalls.length, 1);
  assert.deepEqual(bigQueryCalls[0].args.slice(0, 2), ["c1", "owner-a"]);
});

test("getCheckReportMetrics: the check's createdAt still bounds the start, and the check is read once", async () => {
  const createdAt = RANGE.endDate - 2 * DAY;
  put("checks", "c1", { userId: "owner-b", createdAt, checkFrequency: 1440 });
  await call(history.getCheckReportMetrics, "owner-b", { websiteId: "c1", ...RANGE, timeZone: "Europe/Copenhagen" });
  assert.deepEqual(checkReads(), ["get checks/c1"]);
  const [websiteId, userId, window, opts] = reportReads[0];
  assert.deepEqual([websiteId, userId, window.startMs, window.limitedBy], ["c1", "owner-b", createdAt, "created"]);
  assert.deepEqual([opts.timeZone, opts.checkFrequency], ["Europe/Copenhagen", 1440]);
});

test("getCheckReportMetrics: an old tab sends no time zone and gets every old field, in UTC", async () => {
  put("checks", "c1", { userId: "owner-c" });
  const result = await call(history.getCheckReportMetrics, "owner-c", { websiteId: "c1", ...RANGE }) as { data: Doc };
  assert.equal(reportReads[0][2].startMs, RANGE.startDate);
  assert.equal(reportReads[0][3].timeZone, "UTC");
  assert.deepEqual(Object.keys(result.data), ["stats", "incidents", "responseTimeBuckets", "bucketSizeMs", "report"]);
  await call(history.getCheckReportMetrics, "owner-c", { websiteId: "c1", ...RANGE, timeZone: "Mars/Base" });
  assert.equal(reportReads[1][3].timeZone, "UTC");
});

test("getCheckReportMetrics: the plan bounds the start, whatever the browser asks for", async () => {
  put("checks", "c1", { userId: "owner-h" });
  const now = Date.now();
  // Clerk knows this account and it has no paid plan: Free, 60 days.
  await call(history.getCheckReportMetrics, "owner-h", { websiteId: "c1", startDate: now - 900 * DAY, endDate: now });
  const { startMs, limitedBy } = reportReads[0][2];
  assert.equal(limitedBy, "plan");
  assert.equal(startMs, Math.floor((now - 60 * DAY) / DAY) * DAY);
});

test("getCheckReportMetrics: a team member gets the owner's plan limit, not their own", async () => {
  const now = Date.now();
  put("users", "pro-owner", { tier: "pro", tierUpdatedAt: now });
  put("users", "free-member", { tier: "free", tierUpdatedAt: now });
  put("teamMembers", "pro-owner_free-member", { ownerUid: "pro-owner", memberUid: "free-member", role: "viewer" });
  put("checks", "c1", { userId: "pro-owner" });
  put("checks", "c2", { userId: "free-member" });
  const range = { startDate: now - 900 * DAY, endDate: now };

  await call(history.getCheckReportMetrics, "free-member", { websiteId: "c1", accountId: "pro-owner", ...range });
  assert.deepEqual(reportReads[0].slice(0, 2), ["c1", "pro-owner"]);
  assert.deepEqual([reportReads[0][2].startMs, reportReads[0][2].limitedBy], [range.startDate, null]);

  // The same person in their own account is on Free.
  await call(history.getCheckReportMetrics, "free-member", { websiteId: "c2", ...range });
  assert.equal(reportReads[1][1], "free-member");
  assert.equal(reportReads[1][2].limitedBy, "plan");
});

test("getCheckStatsBigQuery: createdAt reaches the cache key, and the check is read once", async () => {
  const createdAt = RANGE.endDate - 2 * DAY;
  put("checks", "c1", { userId: "owner-d", createdAt });
  stubBigQuery("getUptimeFromDailySummaries", [{ websiteId: "c1", uptimePercentage: 99 }]);
  await call(history.getCheckStatsBigQuery, "owner-d", { websiteId: "c1", ...RANGE });
  assert.deepEqual(checkReads(), ["get checks/c1"]);
  assert.equal(log[0], "get checks/c1");
  assert.equal(bigQueryCalls.length, 1);
  assert.deepEqual(bigQueryCalls[0].args.slice(0, 3), [["c1"], "owner-d", createdAt]);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  assert.ok(log.includes(`get stats_cache/owner-d_c1_${day(createdAt)}_${day(RANGE.endDate)}`));
});

test("getCheckHistoryForStats: the owner passes after one check read", async () => {
  put("checks", "c1", { userId: "owner-e" });
  stubBigQuery("getCheckHistoryForStats", []);
  const result = await call(history.getCheckHistoryForStats, "owner-e", { websiteId: "c1", ...RANGE }) as { success: boolean };
  assert.equal(result.success, true);
  assert.deepEqual(checkReads(), ["get checks/c1"]);
  assert.equal(log[0], "get checks/c1");
  assert.deepEqual(bigQueryCalls[0].args.slice(0, 2), ["c1", "owner-e"]);
});

test("getCheckStatsBatchBigQuery: one ownership query per 30 ids, only owned ids go on", async () => {
  const ids = Array.from({ length: 65 }, (_, n) => `c${String(n).padStart(2, "0")}`);
  // Owned: one in each chunk. The rest belong to someone else or do not exist.
  put("checks", "c64", { userId: "owner-f" });
  put("checks", "c31", { userId: "owner-f" });
  put("checks", "c02", { userId: "owner-f" });
  put("checks", "c03", { userId: "someone-else" });
  put("checks", "zz", { userId: "owner-f" });
  stubBigQuery("getUptimeFromDailySummaries", []);

  await call(history.getCheckStatsBatchBigQuery, "owner-f", { websiteIds: ids, ...RANGE });

  const filters = (chunk: string[]) => JSON.stringify([["userId", "==", "owner-f"], ["__name__", "in", chunk]]);
  assert.deepEqual(log.slice(0, 3), [
    `query checks ${filters(ids.slice(0, 30))} limit=null returned=1`,
    `query checks ${filters(ids.slice(30, 60))} limit=null returned=1`,
    `query checks ${filters(ids.slice(60))} limit=null returned=1`,
  ]);
  assert.equal(checkReads().length, 3);
  assert.equal(bigQueryCalls.length, 1);
  // In chunk order, as the old loop pushed them.
  assert.deepEqual(bigQueryCalls[0].args.slice(0, 2), [["c02", "c31", "c64"], "owner-f"]);
});

test("getCheckStatsBatchBigQuery: no owned id returns an empty list after the ownership query alone", async () => {
  put("checks", "c1", { userId: "someone-else" });
  const result = await call(history.getCheckStatsBatchBigQuery, "owner-g", { websiteIds: ["c1", "c2"], ...RANGE });
  assert.deepEqual(result, { success: true, data: [] });
  assert.deepEqual(log, [`query checks ${JSON.stringify([["userId", "==", "owner-g"], ["__name__", "in", ["c1", "c2"]]])} limit=null returned=0`]);
  assert.equal(bigQueryCalls.length, 0);
});

test("the purge reads user docs in chunks of 300 with a field mask and asks for checks only without a user doc", async () => {
  const now = Date.now();
  const old = now - 1000 * DAY;
  // 302 candidates: three with rows past any plan, the rest too fresh to be due.
  const fillers = Array.from({ length: 299 }, (_, n) => `filler${n}`);
  const candidates = ["paid", ...fillers, "ghost", "ghost-with-checks"];

  put("users", "paid", { tier: "nano", email: "not-asked-for@example.com" });
  for (const id of fillers) put("users", id, { tier: "free" });
  put("checks", "k1", { userId: "ghost-with-checks" });
  clerk.userList = ["paid"];

  const rows = candidates.map((userId) => ({ userId, oldestMs: fillers.includes(userId) ? now - DAY : old }));
  stubBigQuery("listAccountsWithOldHistory", rows);
  stubBigQuery("listAccountsWithOldSummaries", []);
  stubBigQuery("listAccountsWithOldReports", []);
  stubBigQuery("purgeOldCheckHistory", 7);
  stubBigQuery("purgeOldDailySummaries", 0);

  await history.runBigQueryHistoryPurge();

  const mask = JSON.stringify(["tier", PLAN_HOLD_FIELD]);
  assert.deepEqual(log.filter((line) => line.startsWith("getAll")), [
    `getAll users x300 first=paid mask=${mask}`,
    `getAll users x2 first=ghost mask=${mask}`,
  ]);
  // One existence query per account without a user doc, none for the others.
  assert.deepEqual(checkReads().sort(), [
    `query checks ${JSON.stringify([["userId", "==", "ghost"]])} limit=1 returned=0`,
    `query checks ${JSON.stringify([["userId", "==", "ghost-with-checks"]])} limit=1 returned=1`,
  ]);
  assert.equal(log.length, 4);

  // The stored tier was found under the id that was asked for: only "paid" is purged.
  const deletes = bigQueryCalls.filter((c) => c.name === "purgeOldCheckHistory");
  assert.equal(deletes.length, 1);
  const request = deletes[0].args[0] as { groups: Array<{ tier: string; userIds: string[] }> };
  assert.deepEqual(request.groups.map((g) => [g.tier, g.userIds]), [["nano", ["paid"]]]);
});

type Refusal = Error & { code?: string; details?: { retryAfterSeconds?: number } };

test("getCheckReportMetrics: two tabs clicking through every range twice pass, a script does not", async () => {
  put("checks", "c1", { userId: "owner-rate" });
  const ask = () => call(history.getCheckReportMetrics, "owner-rate", { websiteId: "c1", ...RANGE });
  for (let i = 0; i < 30; i++) await ask();
  await assert.rejects(ask(), (error: Refusal) => {
    assert.equal(error.code, "resource-exhausted");
    const wait = error.details?.retryAfterSeconds ?? 0;
    assert.ok(wait >= 1 && wait <= 60);
    return true;
  });
  assert.equal(reportReads.length, 30);
});

test("getCheckReportMetrics: the hour and the day have a ceiling, without a short retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  put("checks", "c1", { userId: "owner-script" });
  const ask = () => call(history.getCheckReportMetrics, "owner-script", { websiteId: "c1", ...RANGE });
  /** One call every 10 seconds for an hour, which the minute limit lets through. */
  const hour = async () => {
    let passed = 0;
    let refused: Refusal | null = null;
    for (let i = 0; i < 360; i++) {
      await ask().then(() => passed++, (error: Refusal) => { refused ??= error; });
      t.mock.timers.tick(10_000);
    }
    return { passed, refused: refused as Refusal | null };
  };
  const first = await hour();
  assert.equal(first.passed, 120);
  assert.match(first.refused!.message, /too many reports\. Try again in \d+ minutes?\./);
  assert.equal(first.refused!.details?.retryAfterSeconds, undefined);
  t.mock.timers.tick(1);
  const second = await hour();
  assert.equal(second.passed, 80);
  assert.match(second.refused!.message, /Try again in \d+ hours\./);
});

type HistoryReply = { success: boolean; data: { data: Doc[]; pagination: { hasNext: boolean; limit: number } } };

test("getCheckHistoryBigQuery: an export asks for the region columns, is capped and stays inside the plan", async () => {
  put("checks", "c1", { userId: "owner-export" });
  put("users", "owner-export", { tier: "free", subscribedPlanKey: "free_user", tierSource: "clerk", tierUpdatedAt: Date.now() });
  stubBigQuery("getCheckHistory", [{
    id: "r1", website_id: "c1", user_id: "owner-export", timestamp: { value: new Date().toISOString() }, status: "offline",
    region: "vps-eu-1", peer_region: "vps-us-1", peer_status: "offline", peer_reachable: true,
  }]);

  const endDate = Date.now();
  const reply = await call(history.getCheckHistoryBigQuery, "owner-export", {
    websiteId: "c1", limit: 1_000_000, startDate: endDate - 900 * DAY, endDate, forExport: true,
  }) as HistoryReply;

  const { args } = bigQueryCalls[0];
  assert.equal(args[2], 10_001); // one extra row tells whether there is more
  assert.equal(args[8], "export");
  // Free keeps 60 days.
  assert.ok(Math.abs((args[4] as number) - (endDate - 60 * DAY)) < 60_000);
  assert.equal(reply.success, true);
  assert.equal(reply.data.pagination.hasNext, false);
  assert.equal(reply.data.data[0].region, "vps-eu-1");
  assert.equal(reply.data.data[0].peerRegion, "vps-us-1");
});

test("getCheckHistoryBigQuery: a page view passes its arguments on as before", async () => {
  put("checks", "c1", { userId: "owner-page" });
  stubBigQuery("getCheckHistory", []);
  await call(history.getCheckHistoryBigQuery, "owner-page", { websiteId: "c1", ...RANGE, includeFullDetails: true });
  assert.deepEqual(bigQueryCalls[0].args, ["c1", "owner-page", 26, 0, RANGE.startDate, RANGE.endDate, undefined, "", true]);
  // A caller cannot reach the export columns without the export's limits.
  await call(history.getCheckHistoryBigQuery, "owner-page", { websiteId: "c1", ...RANGE, includeFullDetails: "export" });
  assert.equal(bigQueryCalls[1].args[8], true);
});

test("getCheckHistoryBigQuery: the Logs table asks for its own columns, after the same ownership check", async () => {
  put("checks", "c1", { userId: "owner-table" });
  const row = (id: string) => ({
    id, website_id: "c1", user_id: "owner-table", timestamp: { value: new Date(RANGE.endDate).toISOString() },
    status: "online", target_ip: "192.0.2.1", confirmed: true,
  });
  // Three rows for a page of two: two of them share a timestamp, and both must be shown.
  stubBigQuery("getCheckHistoryTablePage", { rows: [row("a"), row("b"), row("c")], hasNext: true });
  const ask = { websiteId: "c1", ...RANGE, limit: 2, page: 3, statusFilter: "online", searchTerm: "x", includeFullDetails: true, columns: "table" };
  const reply = await call(history.getCheckHistoryBigQuery, "owner-table", ask) as HistoryReply;
  assert.deepEqual(bigQueryCalls.map(({ name }) => name), ["getCheckHistoryTablePage"]);
  assert.deepEqual(bigQueryCalls[0].args, ["c1", "owner-table", 2, 4, RANGE.startDate, RANGE.endDate, "online", "x"]);
  assert.deepEqual(reply.data.data.map((entry) => entry.id), ["a", "b", "c"]);
  assert.equal(reply.data.data[0].targetIp, "192.0.2.1");
  assert.equal(reply.data.pagination.hasNext, true);
  await assert.rejects(call(history.getCheckHistoryBigQuery, "stranger", ask), { code: "permission-denied" });
  assert.equal(bigQueryCalls.length, 1);
});

test("getCheckHistoryBigQuery: an export never gets the table's short rows", async () => {
  put("checks", "c1", { userId: "owner-both" });
  put("users", "owner-both", { tier: "free", subscribedPlanKey: "free_user", tierSource: "clerk", tierUpdatedAt: Date.now() });
  stubBigQuery("getCheckHistory", []);
  await call(history.getCheckHistoryBigQuery, "owner-both", { websiteId: "c1", ...RANGE, forExport: true, columns: "table" });
  assert.deepEqual(bigQueryCalls.map(({ name, args }) => [name, args[8]]), [["getCheckHistory", "export"]]);
});

test("getCheckHistoryBigQuery: exports have their own limit of 5 a minute per check", async () => {
  put("checks", "c1", { userId: "owner-many" });
  put("users", "owner-many", { tier: "free", subscribedPlanKey: "free_user", tierSource: "clerk", tierUpdatedAt: Date.now() });
  stubBigQuery("getCheckHistory", []);
  const ask = () => call(history.getCheckHistoryBigQuery, "owner-many", { websiteId: "c1", ...RANGE, forExport: true });
  for (let i = 0; i < 5; i++) await ask();
  await assert.rejects(ask(), { code: "resource-exhausted" });
});
