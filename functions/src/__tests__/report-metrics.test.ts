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
/** Raw responses only for a read that names this day. */
let onlyFor: string | null = null;
let completeThrough: string | null = "2026-12-19";

const realQuery = BigQuery.prototype.query;
const realDoc = firestore.doc;
const realCollection = firestore.collection;
const realTransaction = firestore.runTransaction;
let cacheDoc: Record<string, unknown> | undefined;
let writes = 0;
let brokenCache = false;

beforeEach(() => {
  calls.length = 0;
  rows = {};
  failing = null;
  onlyFor = null;
  completeThrough = "2026-12-19";
  BigQuery.prototype.query = (async (q: Query) => {
    const kind = kindOf(q.query);
    calls.push({ kind, query: q.query, params: q.params });
    if (kind === failing) throw new Error("boom");
    if (kind === "rawResponse" && onlyFor && !(q.params.days as unknown[]).map(day).includes(onlyFor)) return [[]];
    const [first, last] = [q.params.firstDay, q.params.lastDay].map((d) => d && day(d));
    return [(rows[kind] ?? []).filter((r) => !first || ((r as { day: string }).day >= first && (r as { day: string }).day <= last!))];
  }) as unknown as typeof realQuery;
  cacheDoc = undefined;
  writes = 0;
  brokenCache = false;
  firestore.doc = (() => ({
    get: async () => ({ exists: completeThrough !== null, data: () => ({ dataThrough: NOW, completeThrough }) }),
  })) as unknown as typeof realDoc;
  const ref = (path: string) => ({
    path,
    get: async () => {
      if (brokenCache) throw new Error("no read");
      return path === "users/owner" ? { exists: true } : { exists: !!cacheDoc, data: () => cacheDoc };
    },
  });
  firestore.collection = ((name: string) => ({ doc: (id: string) => ref(`${name}/${id}`) })) as unknown as typeof realCollection;
  firestore.runTransaction = (async (fn: (tx: unknown) => Promise<unknown>) => fn({
    get: (r: { get: () => unknown }) => r.get(),
    set: (r: { path: string }, doc: Record<string, unknown>) => {
      assert.equal(r.path, "stats_cache/owner_report_metrics");
      writes++;
      cacheDoc = doc;
    },
  })) as unknown as typeof realTransaction;
});
afterEach(() => {
  BigQuery.prototype.query = realQuery;
  firestore.doc = realDoc;
  firestore.collection = realCollection;
  firestore.runTransaction = realTransaction;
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
  // Today has no answers yet.
  onlyFor = "2026-11-02";

  const r = await read(start);
  assert.deepEqual(kinds(), ["rawResponse", "rawResponse", "rawUptime", "sla", "summaries"]);
  for (const kind of ["sla", "summaries"] as const) {
    assert.deepEqual([day(params(kind).firstDay), day(params(kind).lastDay)], ["2026-09-21", "2026-12-19"], kind);
    assert.equal(params(kind).userId, "owner");
  }
  assert.deepEqual([params("rawUptime").dayStart, params("rawUptime").cut], [new Date("2026-12-20"), new Date(NOW)]);
  assert.deepEqual(calls.filter((c) => c.kind === "rawResponse").flatMap((c) => c.params.days as unknown[]).map(day).sort(), ["2026-11-02", "2026-12-20"]);

  assert.equal(r.outages.length, 1);
  assert.deepEqual([r.totals.upMs / HOUR, r.totals.downMs / HOUR], [23 + 15, 1]);
  assert.equal(r.response.avgMs, 150);
  assert.equal(r.response.skippedDays, 0);
});

// ── Kept days ───────────────────────────────────────────────────────────────

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** 90 days, each with its own average, and an outage on 2026-12-18. */
const fillTables = () => {
  const keys = Array.from({ length: 95 }, (_, i) => dayKey(NOW - (i + 1) * DAY)).reverse();
  rows.summaries = keys.map((key, i) => ({ day: key, total_checks: 24, online_checks: 24, offline_checks: 0, avg_response_time: 100 + i }));
  rows.sla = keys.map((key) => ({
    website_id: "c1", day: key, covered_to_ms: at(`${key}T00:00`) + DAY,
    segments: key === "2026-12-18" ? [{ state: "down", start_ms: at("2026-12-18T10:00"), end_ms: at("2026-12-18T11:00") }] : [],
  }));
  rows.rawUptime = [{ website_id: "c1", covered_to_ms: NOW, segments: [] }];
};
const tableDays = () => calls.filter((c) => c.kind === "sla").map((c) => [day(c.params.firstDay), day(c.params.lastDay)]);

test("the second call reads only the open days, also for a shorter range, with the same figures", async () => {
  fillTables();
  const first = await read(NOW - 90 * DAY);
  assert.equal(writes, 1);
  calls.length = 0;
  assert.deepEqual(await read(NOW - 90 * DAY), first);
  const week = await read(NOW - 7 * DAY, NOW, "Asia/Kolkata");
  assert.deepEqual([kinds(), writes], [["rawResponse", "rawResponse", "rawUptime", "rawUptime"], 1]);
  cacheDoc = undefined;
  assert.deepEqual(await read(NOW - 7 * DAY, NOW, "Asia/Kolkata"), week);
});

test("a longer range, another monitor and a newly closed day read their days again", async () => {
  fillTables();
  await read(NOW - 7 * DAY);
  await read(NOW - 30 * DAY);
  assert.deepEqual(tableDays(), [["2026-12-13", "2026-12-19"], ["2026-11-20", "2026-12-19"]]);
  calls.length = 0;
  await getReport("c2", "owner", { startMs: NOW - 7 * DAY, endMs: NOW, limitedBy: null }, { timeZone: "UTC", checkFrequency: 5, nowMs: NOW });
  assert.equal(tableDays().length, 1);
  // Both monitors are kept.
  await read(NOW - 30 * DAY);
  assert.equal(tableDays().length, 1);
  calls.length = 0;
  completeThrough = "2026-12-18";
  await read(NOW - 7 * DAY);
  assert.deepEqual(tableDays(), [["2026-12-13", "2026-12-18"]]);
});

test("a range in the past is answered from kept days but never stored", async () => {
  fillTables();
  await read(at("2026-12-01T00:00"), at("2026-12-08T00:00"));
  assert.equal(writes, 0);
  await read(NOW - 30 * DAY);
  calls.length = 0;
  await read(at("2026-12-01T00:00"), at("2026-12-08T00:00"));
  assert.deepEqual([kinds(), writes], [[], 1]);
});

test("a cache that cannot be read costs only the query, and an unknown rollup state keeps nothing", async () => {
  fillTables();
  const good = await read(NOW - 30 * DAY);
  brokenCache = true;
  assert.deepEqual(await read(NOW - 30 * DAY), good);
  brokenCache = false;
  completeThrough = null;
  cacheDoc = undefined;
  writes = 0;
  await read(NOW - 30 * DAY);
  assert.equal(writes, 0);
});

test("yesterday is read again once its summary was rewritten, and only yesterday", async () => {
  fillTables();
  const ask = (nowMs: number) => {
    calls.length = 0;
    return getReport("c1", "owner", { startMs: NOW - 30 * DAY, endMs: nowMs, limitedBy: null }, { timeZone: "UTC", checkFrequency: 5, nowMs });
  };
  await ask(at("2026-12-20T02:12"));
  await ask(at("2026-12-20T02:20"));
  assert.deepEqual(tableDays(), []);
  await ask(at("2026-12-20T03:12"));
  assert.deepEqual(tableDays(), [["2026-12-19", "2026-12-19"]]);
  await ask(at("2026-12-20T13:12"));
  assert.deepEqual(tableDays(), [["2026-12-19", "2026-12-19"]]);
  (rows.summaries as Array<Record<string, unknown>>).at(-1)!.avg_response_time = 5_000;
  const after = await ask(at("2026-12-20T15:12"));
  assert.deepEqual([tableDays(), after.slices.at(-2)!.avgResponseMs, writes], [[["2026-12-19", "2026-12-19"]], 5_000, 4]);
  await ask(at("2026-12-20T16:12"));
  assert.deepEqual(tableDays(), []);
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
