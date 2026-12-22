// check_daily_summaries: how long the live table keeps its days, what the daily
// job writes, and how far back each plan reads through the callables.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

import { aggregateDailySummaries, backfillDailySummaries } from "../bigquery";
import { TIER_LIMITS, type Tier } from "../config";
import { buildDailySummaryMergeSql, buildDailySummarySelectSql } from "../daily-summary-sql";
import { getCheckHistoryDailySummary, getCheckStatsBatchBigQuery } from "../history";
import { firestore } from "../init";
import { ensurePartitionExpiry, expiryChange } from "../partition-expiry";

const DAY = 24 * 60 * 60 * 1000;
const PRO_MS = TIER_LIMITS.pro.retentionDays * DAY;

type Row = Record<string, unknown>;
type Query = { query: string; params: Record<string, unknown> };

const real = {
  query: BigQuery.prototype.query,
  createQueryJob: BigQuery.prototype.createQueryJob,
  dataset: BigQuery.prototype.dataset,
  collection: firestore.collection,
};
let queries: Query[] = [];
let metadataWrites: Row[] = [];
/** The live table as it was found: 60 days. */
let livePartitioning: Row = {};
/** Plan per user; "down" makes the lookup fail. */
let tiers: Record<string, string> = {};

beforeEach(() => {
  queries = [];
  metadataWrites = [];
  livePartitioning = { type: "DAY", field: "day", expirationMs: String(60 * DAY) };
  tiers = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bq = BigQuery.prototype as any;
  bq.query = async (q: Query) => {
    queries.push(q);
    return [[]];
  };
  bq.createQueryJob = async (q: Query) => {
    queries.push(q);
    return [{ getQueryResults: async () => [[]], getMetadata: async () => [{ statistics: { query: { numDmlAffectedRows: "3" } } }] }];
  };
  bq.dataset = () => ({
    table: (id: string) => ({
      id,
      exists: async () => [true],
      getMetadata: async () => [{ timePartitioning: livePartitioning }],
      setMetadata: async (m: Row) => { metadataWrites.push(m); return [m]; },
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).collection = (name: string) => {
    const doc = (id: string) => ({
      id,
      set: async () => undefined,
      get: async () => {
        if (name === "checks") return { exists: true, data: () => ({ userId: id.replace("check-", "") }) };
        if (name !== "users") return { exists: false, data: () => undefined };
        if (tiers[id] === "down") throw new Error("firestore down");
        return { exists: true, data: () => ({ tier: tiers[id], tierUpdatedAt: Date.now() }) };
      },
    });
    const query = {
      where: () => query,
      get: async () => ({ docs: [{ id: "check-1" }] }),
    };
    return { doc, where: () => query };
  };
});
afterEach(() => {
  Object.assign(BigQuery.prototype, { query: real.query, createQueryJob: real.createQueryJob, dataset: real.dataset });
  firestore.collection = real.collection;
});

// This one must run first: the check happens once per process.
test("the daily job gives the live table the longest plan's retention, once", async () => {
  assert.equal(await aggregateDailySummaries(new Date("2026-12-21T15:00:00Z")), 3);
  assert.deepEqual(metadataWrites, [{ timePartitioning: { type: "DAY", field: "day", expirationMs: String(PRO_MS) } }]);
  assert.equal(queries[0].query, buildDailySummaryMergeSql());
  assert.deepEqual(queries[0].params, { dayStart: new Date("2026-12-21T00:00:00Z"), dayEnd: new Date("2026-12-22T00:00:00Z") });

  await aggregateDailySummaries();
  assert.equal(metadataWrites.length, 1);
});

test("expiry: only ever raised, and a refusal is not an error", async () => {
  const at = (expirationMs?: unknown) => ({ type: "DAY", field: "day", ...(expirationMs === undefined ? {} : { expirationMs }) });
  assert.deepEqual(expiryChange(at(String(PRO_MS - 1)), PRO_MS), at(String(PRO_MS)));
  // Already there, longer, or never expiring: left alone.
  for (const kept of [String(PRO_MS), PRO_MS, String(PRO_MS + DAY), undefined, null, "0"]) {
    assert.equal(expiryChange(at(kept), PRO_MS), null, String(kept));
  }
  assert.equal(expiryChange(undefined, PRO_MS), null);
  assert.equal(expiryChange({ type: "DAY", expirationMs: "1" }, PRO_MS), null);

  const table = { id: "t", setMetadata: async () => { throw new Error("denied"); } };
  await ensurePartitionExpiry(table as never, { timePartitioning: livePartitioning }, PRO_MS);
});

test("the daily MERGE reads one partition of the target and three of the history", () => {
  const sql = buildDailySummaryMergeSql();
  assert.match(sql, /ON target\.day = DATE\(@dayStart\)/);
  assert.ok(sql.includes(buildDailySummarySelectSql()));
  const reads = buildDailySummarySelectSql().split("check_history_new").slice(1);
  assert.equal(reads.length, 3);
  for (const read of reads) assert.match(read, /^`\s+WHERE timestamp >= [^;]*?AND timestamp < @day/);
});

test("the admin rebuild leaves days alone whose raw history is partly purged", async () => {
  const today = Math.floor(Date.now() / DAY) * DAY;
  const oldest = today - TIER_LIMITS.free.retentionDays * DAY;
  const { daysProcessed, message } = await backfillDailySummaries(new Date(today - 400 * DAY), new Date(oldest + DAY - 1));
  assert.equal(daysProcessed, 0);
  assert.equal(queries.length, 0);
  assert.match(message!, new RegExp(`Nothing rebuilt: .* is too old.*from ${new Date(oldest + DAY).toISOString().slice(0, 10)}`));

  // Partly too old: the whole days are rebuilt, and it says what was left out.
  const part = await backfillDailySummaries(new Date(today - 400 * DAY), new Date(oldest + DAY));
  assert.equal(part.daysProcessed, 1);
  assert.deepEqual(queries[0].params.dayStart, new Date(oldest + DAY));
  assert.match(part.message!, /were left alone/);
});

test("the admin rebuild includes the last day whatever the times of day are", async () => {
  const day = Math.floor(Date.now() / DAY) * DAY - 5 * DAY;
  // From 15:00 to 02:00 on the same day used to be nothing at all.
  const res = await backfillDailySummaries(new Date(day + 15 * 3_600_000), new Date(day + 2 * 3_600_000));
  assert.deepEqual(res, { daysProcessed: 1, totalRows: 3 });
  assert.deepEqual(queries.map((q) => q.params.dayStart), [new Date(day)]);
});

const call = (fn: unknown, uid: string, data: Row) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (fn as any).run({ auth: { uid, token: {} }, data, rawRequest: { headers: {} } });
const daysBack = (value: unknown) => Math.round((Date.now() - (value as Date).getTime()) / DAY);
const summaryStart = () => queries.find((q) => q.query.includes("check_daily_summaries"))!.params.startDate;

for (const [tier, days] of [...Object.entries(TIER_LIMITS).map(([t, l]) => [t, l.retentionDays] as [Tier, number]), ["down", TIER_LIMITS.pro.retentionDays] as [string, number]]) {
  test(`Reports and the timeline read ${days} days back for ${tier === "down" ? "a failed plan lookup" : tier}`, async () => {
    const start = Date.now() - 2000 * DAY;
    tiers = { [`r-${tier}`]: tier, [`t-${tier}`]: tier };
    await call(getCheckStatsBatchBigQuery, `r-${tier}`, { websiteIds: ["check-1"], startDate: start, endDate: Date.now() });
    assert.equal(daysBack(summaryStart()), days);

    queries = [];
    await call(getCheckHistoryDailySummary, `t-${tier}`, { websiteId: `check-t-${tier}`, startDate: start, endDate: Date.now() });
    assert.equal(daysBack(summaryStart()), days);
  });
}

test("a report without a start keeps its 90 days, and a window before the plan's limit reads nothing old", async () => {
  tiers = { pro1: "pro", free1: "free" };
  await call(getCheckStatsBatchBigQuery, "pro1", { websiteIds: ["check-1"] });
  assert.equal(daysBack(summaryStart()), 90);

  queries = [];
  const res = await call(getCheckHistoryDailySummary, "free1", {
    websiteId: "check-free1", startDate: Date.now() - 100 * DAY, endDate: Date.now() - 80 * DAY,
  });
  assert.equal(queries.length, 0);
  assert.ok(res.data.data.length >= 20);
  assert.ok(res.data.data.every((d: { status: string }) => d.status === "unknown"));
});
