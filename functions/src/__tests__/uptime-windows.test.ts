// The uptime and durations behind GET /v1/public/checks/:id/stats?ranges=.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

import { firestore } from "../init";
import { getCheckStatsMultiRange } from "../bigquery";
import { buildRollupSelectSql } from "../sla-rollup-sql";
import type { SlaDailyRow } from "../sla-math";
import {
  buildSegmentRowsSql,
  planUptimeRead,
  rawRowToDailyRows,
  sumUptimeWindow,
  toSlaDailyRow,
} from "../time-weighted-uptime-sql";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);
const iso = (ms: number) => new Date(ms).toISOString();
const span = (s: { startMs: number; endMs: number } | null) => s && [iso(s.startMs), iso(s.endMs)];

const day = (d: string, segments: SlaDailyRow["segments"] = [], coveredToMs = at(`${d}T00:00`) + DAY): SlaDailyRow =>
  ({ checkId: "a", day: d, coveredToMs, segments });

test("a short outage counts for the time it lasted", () => {
  const days = [day("2026-12-18"), day("2026-12-19", [{ state: "down", startMs: at("2026-12-19T10:00"), endMs: at("2026-12-19T10:05") }])];
  const r = sumUptimeWindow("a", days, at("2026-12-18T00:00"), at("2026-12-20T00:00"));
  assert.equal(r.downMs, 5 * MIN);
  assert.equal(r.upMs, 2 * DAY - 5 * MIN);
  assert.equal(r.uptimePercentage, (100 * (2 * DAY - 5 * MIN)) / (2 * DAY));
});

test("maintenance, blocked and no-data time are in neither figure", () => {
  const r = sumUptimeWindow("a", [day("2026-12-19", [
    { state: "maintenance", startMs: at("2026-12-19T00:00"), endMs: at("2026-12-19T05:00") },
    { state: "blocked", startMs: at("2026-12-19T05:00"), endMs: at("2026-12-19T11:00") },
    { state: "no_data", startMs: at("2026-12-19T11:00"), endMs: at("2026-12-19T14:00") },
    { state: "down", startMs: at("2026-12-19T14:00"), endMs: at("2026-12-19T15:00") },
  ])], at("2026-12-18T00:00"), at("2026-12-20T00:00"));
  assert.deepEqual(
    [r.upMs, r.downMs, r.maintenanceMs, r.blockedMs, r.noDataMs],
    [9 * HOUR, HOUR, 5 * HOUR, 6 * HOUR, 3 * HOUR],
  );
  assert.equal(r.uptimePercentage, 90);
});

test("nothing measured is unknown, not 0", () => {
  const blocked = [day("2026-12-19", [{ state: "blocked", startMs: at("2026-12-19T00:00"), endMs: at("2026-12-20T00:00") }])];
  assert.equal(sumUptimeWindow("a", blocked, at("2026-12-19T00:00"), at("2026-12-20T00:00")).uptimePercentage, null);
  assert.equal(sumUptimeWindow("a", [], at("2026-12-19T00:00"), at("2026-12-20T00:00")).uptimePercentage, null);
});

test("a window that starts inside a day and an outage over midnight are cut to the millisecond", () => {
  const days = [
    day("2026-12-18", [{ state: "down", startMs: at("2026-12-18T08:00"), endMs: at("2026-12-18T10:00") }, { state: "down", startMs: at("2026-12-18T23:00"), endMs: at("2026-12-19T00:00") }]),
    day("2026-12-19", [{ state: "down", startMs: at("2026-12-19T00:00"), endMs: at("2026-12-19T02:00") }]),
  ];
  const r = sumUptimeWindow("a", days, at("2026-12-18T09:00"), at("2026-12-19T09:00"));
  assert.equal(r.downMs, 4 * HOUR);
  assert.equal(r.upMs + r.downMs, DAY);
});

test("a raw row over several days adds up to the same as the days themselves", () => {
  const start = at("2026-12-18T00:00");
  const raw = {
    website_id: "a", covered_to_ms: at("2026-12-19T09:00"),
    segments: [{ state: "down", start_ms: at("2026-12-18T23:00"), end_ms: at("2026-12-19T02:00") }],
  };
  const r = sumUptimeWindow("a", rawRowToDailyRows(raw, start), start, at("2026-12-19T09:00"));
  assert.deepEqual([r.upMs, r.downMs], [30 * HOUR, 3 * HOUR]);
});

const NOW = at("2026-12-20T15:30");

test("closed days come from the table and today from raw history, meeting at midnight", () => {
  // Today's table row stops at 14:10, so it is not used.
  const { table, raw } = planUptimeRead([NOW - 30 * DAY, NOW - 7 * DAY], NOW, NOW, "2026-12-19");
  assert.deepEqual(span(table), ["2026-11-20T00:00:00.000Z", "2026-12-20T00:00:00.000Z"]);
  assert.deepEqual(span(raw), ["2026-12-20T00:00:00.000Z", "2026-12-20T15:30:00.000Z"]);
});

test("before the 02:10 rollup, and after a missed one, raw history starts at the first open day", () => {
  const night = at("2026-12-20T01:00");
  const rawStart = (completeThrough: string | null) => iso(planUptimeRead([night - 30 * DAY], night, night, completeThrough).raw!.startMs);
  assert.equal(rawStart("2026-12-18"), "2026-12-19T00:00:00.000Z");
  assert.equal(rawStart("2026-12-16"), "2026-12-17T00:00:00.000Z");
  // Rollup state unreadable: yesterday may be open.
  assert.equal(rawStart(null), "2026-12-19T00:00:00.000Z");
});

test("windows of a day or less are read from raw history only", () => {
  const { table, raw } = planUptimeRead([NOW - HOUR, NOW - DAY], NOW, NOW, "2026-12-19");
  assert.equal(table, null);
  assert.deepEqual(span(raw), ["2026-12-19T00:00:00.000Z", "2026-12-20T15:30:00.000Z"]);
  // Next to a long window, raw history takes over from the table at the day the short one starts.
  const both = planUptimeRead([NOW - DAY, NOW - 30 * DAY], NOW, NOW, "2026-12-19");
  assert.equal(both.table!.endMs, both.raw!.startMs);
  assert.equal(iso(both.raw!.startMs), "2026-12-19T00:00:00.000Z");
});

test("a window in the past needs no raw history, one in the future reads nothing past now", () => {
  const to = at("2026-12-10T12:00");
  const past = planUptimeRead([to - 7 * DAY], to, NOW, "2026-12-19");
  assert.deepEqual(span(past.table), ["2026-12-03T00:00:00.000Z", "2026-12-10T12:00:00.000Z"]);
  assert.equal(past.raw, null);

  const ahead = NOW + 2 * DAY;
  assert.equal(planUptimeRead([ahead - 7 * DAY], ahead, NOW, "2026-12-19").raw!.endMs, NOW);
  assert.deepEqual(planUptimeRead([ahead - DAY], ahead, NOW, "2026-12-19"), { table: null, raw: null });
});

test("the segment query is scoped to the owner and bounded on both sides", () => {
  assert.match(buildSegmentRowsSql(), /website_id IN UNNEST\(@ids\)\s+AND day >= @firstDay\s+AND day <= @lastDay\s+AND user_id = @userId$/);
});

// ---------------------------------------------------------------------------
// getCheckStatsMultiRange, with BigQuery and Firestore stubbed.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Query = { query: string; params: Record<string, unknown> };
let queries: Query[] = [];
let table: (q: Query) => Row[] = () => [];
let raw: (q: Query) => Row[] = () => [];

const isTable = (q: Query) => q.query.includes("check_sla_daily`");
const isRaw = (q: Query) => q.query.includes(buildRollupSelectSql());
const utcDayOf = (ms: number) => iso(ms).slice(0, 10);
const midnight = () => Math.floor(Date.now() / DAY) * DAY;

const real = { query: BigQuery.prototype.query, dataset: BigQuery.prototype.dataset, getAll: firestore.getAll, doc: firestore.doc };

beforeEach(() => {
  queries = [];
  table = () => [];
  raw = () => [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fs = firestore as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (BigQuery.prototype as any).query = async (q: Query) => {
    queries.push(q);
    if (isTable(q)) return [table(q)];
    if (isRaw(q)) return [raw(q)];
    // Row counts of a failing check: they must not reach the percentage.
    return [[{ totalChecks_7d: 200, onlineChecks_7d: 100, offlineChecks_7d: 100, avgResponseTime_7d: 50, minResponseTime_7d: 10, maxResponseTime_7d: 90 }]];
  };
  BigQuery.prototype.dataset = () => { throw new Error("offline"); };
  fs.getAll = async () => [];
  fs.doc = () => ({ get: async () => ({ get: () => utcDayOf(midnight() - DAY) }) });
});
afterEach(() => {
  BigQuery.prototype.query = real.query;
  BigQuery.prototype.dataset = real.dataset;
  firestore.getAll = real.getAll;
  firestore.doc = real.doc;
});

/** The table: every closed day fully up, but for one outage. */
const upDays = (downStart = 0, downEnd = 0) => (): Row[] => Array.from({ length: 95 }, (_, i) => {
  const start = midnight() - (i + 1) * DAY;
  const inDay = downStart >= start && downStart < start + DAY;
  return {
    website_id: "a", day: utcDayOf(start), covered_to_ms: start + DAY,
    segments: inDay ? [{ state: "down", start_ms: downStart, end_ms: downEnd }] : [],
  };
});
const rawUp = (q: Query): Row[] => [{ website_id: "a", covered_to_ms: (q.params.cut as Date).getTime(), segments: [] }];

test("ranges report measured time, whatever the row counts say", async () => {
  const outage = midnight() - 3 * DAY + 5 * HOUR;
  table = upDays(outage, outage + 5 * MIN);
  raw = rawUp;
  const { "7d": r } = await getCheckStatsMultiRange("a", "u1", ["7d"], undefined, 0);
  assert.equal(r.offlineDurationMs, 5 * MIN);
  assert.equal(r.totalDurationMs, 7 * DAY);
  assert.equal(r.onlineDurationMs, 7 * DAY - 5 * MIN);
  assert.equal(r.uptimePercentage, (100 * r.onlineDurationMs) / r.totalDurationMs);
  // Counts and response times keep their source.
  assert.deepEqual([r.totalChecks, r.onlineChecks, r.offlineChecks], [200, 100, 100]);
  assert.deepEqual([r.avgResponseTime, r.minResponseTime, r.maxResponseTime], [50, 10, 90]);

  const slaReads = queries.filter((q) => isTable(q) || isRaw(q));
  assert.equal(slaReads.length, 2);
  for (const q of slaReads) {
    assert.equal(q.params.userId, "u1");
    assert.deepEqual(q.params.ids, ["a"]);
  }
  // Every other read has both bounds too.
  for (const q of queries.filter((x) => !slaReads.includes(x))) assert.match(q.query, /(timestamp|day) >= [\s\S]*(timestamp|day) <=? /);
  const lastDay = (queries.find(isTable)!.params.lastDay as { value: string }).value;
  assert.equal(lastDay, utcDayOf(midnight() - DAY));
});

test("no data keeps the zeros clients already get", async () => {
  const { "7d": r } = await getCheckStatsMultiRange("a", "u1", ["7d"], undefined, 0);
  assert.deepEqual([r.uptimePercentage, r.totalDurationMs, r.onlineDurationMs, r.offlineDurationMs], [0, 0, 0, 0]);
});

test("uptime never reaches further back than the floor", async () => {
  table = upDays();
  raw = rawUp;
  const floor = Date.now() - 60 * DAY;
  const res = await getCheckStatsMultiRange("a", "u1", ["90d", "30d"], undefined, floor);
  assert.ok(Math.abs(res["90d"].totalDurationMs - 60 * DAY) < MIN);
  assert.equal(res["30d"].totalDurationMs, 30 * DAY);
  assert.equal((queries.find(isTable)!.params.firstDay as { value: string }).value, utcDayOf(floor));

  queries = [];
  const old = await getCheckStatsMultiRange("a", "u1", ["7d"], floor - DAY, floor);
  assert.equal(old["7d"].totalDurationMs, 0);
  assert.equal(queries.some((q) => isTable(q) || isRaw(q)), false);
});

test("check counts and response times stop at the same floor as the uptime", async () => {
  table = upDays();
  raw = rawUp;
  // The summary table answers here; offline, its reader falls back to raw history.
  BigQuery.prototype.dataset = (() => ({ table: () => ({ exists: async () => [true], getMetadata: async () => [{}] }) })) as never;
  const isSummary = (q: Query) => q.query.includes("check_daily_summaries");
  const isCounts = (q: Query) => !isTable(q) && !isRaw(q) && !isSummary(q);
  const floor = Date.now() - 60 * DAY;

  await getCheckStatsMultiRange("a", "u1", ["90d", "7d", "1d"], undefined, floor);
  const limited = queries.find(isSummary)!.params;
  assert.deepEqual([limited.widestStart, limited.start_90d], [new Date(floor), new Date(floor)]);
  assert.ok((limited.start_7d as Date).getTime() > floor);

  // A paid plan keeps the whole 90 days.
  queries = [];
  const before = Date.now();
  await getCheckStatsMultiRange("a", "u1", ["90d"], undefined, 0);
  const start = (queries.find(isSummary)!.params.widestStart as Date).getTime();
  assert.ok(start >= before - 90 * DAY && start < before - 90 * DAY + MIN);

  // A window from before the floor: no read of either table starts before it.
  queries = [];
  await getCheckStatsMultiRange("a", "u1", ["7d", "1h"], floor - DAY, floor);
  assert.equal((queries.find(isSummary)!.params.widestStart as Date).getTime(), floor);
  assert.ok(queries.filter(isCounts).length > 0);
  for (const q of queries.filter(isCounts)) assert.ok((q.params.widestStartDate as Date).getTime() >= floor);
});

for (const source of ["table", "raw"]) test(`a failed ${source} read fails the request instead of answering a wrong figure`, async () => {
  table = upDays();
  raw = rawUp;
  if (source === "table") table = () => { throw new Error("bq"); };
  else raw = () => { throw new Error("bq"); };
  await assert.rejects(getCheckStatsMultiRange("a", "u1", ["7d"], undefined, 0), /bq/);
});

test("a table row keeps its segments", () => {
  assert.deepEqual(
    toSlaDailyRow({ website_id: "a", day: "2026-12-19", covered_to_ms: 5, segments: [{ state: "down", start_ms: 1, end_ms: 2 }] }),
    { checkId: "a", day: "2026-12-19", coveredToMs: 5, segments: [{ state: "down", startMs: 1, endMs: 2 }] },
  );
});
