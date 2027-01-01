// Which tables a report reads, and over which days. BigQuery and Firestore are stubs.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

import { firestore } from "../init";
import { getReport } from "../report-metrics";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);
const NOW = at("2026-12-20T15:00");

type Query = { query: string; params: Record<string, unknown> };
type Kind = "sla" | "rawUptime" | "summaries" | "rawResponse";
const kindOf = (sql: string): Kind =>
  sql.includes("@slotMs") ? "rawResponse"
    : sql.includes("check_daily_summaries") ? "summaries"
      : sql.includes("check_sla_daily`") && !sql.includes("range_rows") ? "sla"
        : "rawUptime";

const calls: Array<{ kind: Kind } & Query> = [];
let rows: Partial<Record<Kind, unknown[]>> = {};
let failing: Kind | null = null;
let completeThrough: string | null = "2026-12-19";

const realQuery = BigQuery.prototype.query;
const realDoc = firestore.doc;

beforeEach(() => {
  calls.length = 0;
  rows = {};
  failing = null;
  completeThrough = "2026-12-19";
  BigQuery.prototype.query = (async (q: Query) => {
    const kind = kindOf(q.query);
    calls.push({ kind, query: q.query, params: q.params });
    if (kind === failing) throw new Error("boom");
    return [rows[kind] ?? []];
  }) as unknown as typeof realQuery;
  firestore.doc = (() => ({
    get: async () => ({ exists: completeThrough !== null, data: () => ({ dataThrough: NOW, completeThrough }) }),
  })) as unknown as typeof realDoc;
});
afterEach(() => {
  BigQuery.prototype.query = realQuery;
  firestore.doc = realDoc;
});

const read = (startMs: number, endMs = NOW, timeZone = "UTC") =>
  getReport("c1", "owner", { startMs, endMs, limitedBy: null }, { timeZone, checkFrequency: 5, nowMs: NOW });
const kinds = () => calls.map((c) => c.kind).sort();
const params = (kind: Kind) => calls.find((c) => c.kind === kind)!.params;
const day = (value: unknown) => (value as { value: string }).value;

test("90 days: closed days from the rollups, only today and the days with failures from raw history", async () => {
  rows.summaries = [
    { day: "2026-11-02", total_checks: 30, online_checks: 24, offline_checks: 6, avg_response_time: 9_000 },
    { day: "2026-11-03", total_checks: 24, online_checks: 24, offline_checks: 0, avg_response_time: 200 },
  ];
  rows.sla = [{
    website_id: "c1", day: "2026-11-02", covered_to_ms: at("2026-11-03T00:00"),
    segments: [{ state: "down", start_ms: at("2026-11-02T10:00"), end_ms: at("2026-11-02T11:00") }],
  }];
  rows.rawUptime = [{ website_id: "c1", covered_to_ms: NOW, segments: [] }];
  const start = NOW - 90 * DAY;
  rows.rawResponse = [{ slot: 0, total_checks: 30, online_checks: 24, offline_checks: 6, samples: 24, avg_response_time: 100 }];

  const r = await read(start);
  assert.deepEqual(kinds(), ["rawResponse", "rawUptime", "sla", "summaries"]);
  for (const kind of ["sla", "summaries"] as const) {
    assert.deepEqual([day(params(kind).firstDay), day(params(kind).lastDay)], ["2026-09-21", "2026-12-19"], kind);
    assert.equal(params(kind).userId, "owner");
  }
  assert.deepEqual([params("rawUptime").dayStart, params("rawUptime").cut], [new Date("2026-12-20"), new Date(NOW)]);
  assert.deepEqual((params("rawResponse").days as unknown[]).map(day), ["2026-11-02", "2026-12-20"]);

  assert.equal(r.outages.length, 1);
  assert.deepEqual([r.totals.upMs / HOUR, r.totals.downMs / HOUR], [23 + 15, 1]);
  assert.equal(r.response.avgMs, 150);
  assert.equal(r.response.skippedDays, 0);
});

test("a short range reads raw history alone, per hour", async () => {
  rows.rawUptime = [{ website_id: "c1", covered_to_ms: NOW, segments: [] }];
  rows.rawResponse = [{ slot: 2, total_checks: 1, online_checks: 1, offline_checks: 0, samples: 1, avg_response_time: 1400 }];
  const r = await read(NOW - DAY);
  assert.deepEqual(kinds(), ["rawResponse", "rawUptime"]);
  assert.equal(r.unit, "hour");
  assert.equal(r.slices.length, 24);
  assert.equal(r.slices[2].avgResponseMs, 1400);
});

test("a range in the past touches no raw history when its days are clean", async () => {
  await read(at("2026-10-01T00:00"), at("2026-10-15T00:00"));
  assert.deepEqual(kinds(), ["sla", "summaries"]);
  assert.equal(day(params("sla").lastDay), "2026-10-14");
});

test("an unknown rollup state reads yesterday from raw history too", async () => {
  completeThrough = null;
  await read(NOW - 7 * DAY);
  assert.deepEqual(params("rawUptime").dayStart, new Date("2026-12-19"));
  assert.equal(day(params("sla").lastDay), "2026-12-18");
});

test("an empty range asks nothing", async () => {
  const r = await read(NOW, NOW);
  assert.equal(calls.length, 0);
  assert.equal(r.uptimePercentage, null);
});

test("a failed query is an error, never a figure that misses days", async () => {
  for (const kind of ["sla", "rawUptime", "summaries", "rawResponse"] as const) {
    failing = kind;
    await assert.rejects(read(NOW - 30 * DAY), /boom/, kind);
  }
});

test("every query is bounded in time", async () => {
  await read(NOW - 30 * DAY);
  assert.equal(calls.length, 4);
  for (const c of calls) {
    // One part per table read, from its name to the next one.
    const reads = c.query.split("`exit1-dev.checks.").slice(1);
    assert.ok(reads.length > 0, c.kind);
    for (const part of reads) {
      assert.match(part, /(day|timestamp) >= /, `${c.kind} lower bound`);
      assert.match(part, /(day <= @|timestamp < @)/, `${c.kind} upper bound`);
    }
    // A named bound that is not sent would be NULL or an error.
    for (const [, name] of c.query.matchAll(/(?:day|timestamp) (?:>=|<=|<) @(\w+)/g)) assert.ok(c.params[name], `${c.kind} @${name}`);
  }
});
