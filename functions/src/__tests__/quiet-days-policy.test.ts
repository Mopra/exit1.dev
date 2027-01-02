import test from "node:test";
import assert from "node:assert/strict";
import {
  combineStats,
  exactResponseSum,
  planOfflineScan,
  planStatsScan,
  rangeCondition,
  worthReadingFacts,
  type ClosedDay,
  type ScanRange,
} from "../quiet-days-policy";
import { buildClosedDaysSql, buildOfflineHistorySql, buildPlannedStatsSql } from "../bigquery-quiet-days";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1);
const at = (day: number, hours = 0) => T0 + day * DAY + hours * 60 * 60 * 1000;
const key = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const quiet = (day: number, over: Partial<ClosedDay> = {}): ClosedDay => ({
  day: key(at(day)), total: 24, online: 24, samples: 24, avgMs: 100, minMs: 90, maxMs: 110, ...over,
});
const days = (ranges: ScanRange[]) => ranges.map((r) => [(r.startMs - T0) / DAY, (r.endMs - T0) / DAY]);

test("offline history reads only the days that are not known to be all online", () => {
  const facts = [quiet(1), quiet(2, { online: 23 }), quiet(3), quiet(5), quiet(6)];
  // Day 0 is the first, day 4 has no fact, day 7 is today.
  assert.deepEqual(days(planOfflineScan(at(0, 12), at(7, 12), facts)), [[0.5, 1], [2, 3], [4, 5], [7, 8]]);
});

test("a fact without rows proves nothing, and no facts means the whole window", () => {
  assert.deepEqual(days(planOfflineScan(at(0), at(4, 1), [quiet(1, { total: 0, online: 0 })])), [[0, 5]]);
  assert.deepEqual(days(planOfflineScan(at(0), at(2), [])), [[0, 3]], "a row at the last millisecond counts");
});

test("facts are read for windows of at least three whole days", () => {
  assert.equal(worthReadingFacts(at(0, 12), at(4)), true);
  assert.equal(worthReadingFacts(at(0, 12), at(3, 23)), false);
  assert.equal(worthReadingFacts(at(5), at(1)), false);
});

test("stats scan the day after a day with failures: the outage can run past midnight", () => {
  const facts = [quiet(-1), quiet(0), quiet(1), quiet(2, { online: 20 }), quiet(3), quiet(4)];
  const plan = planStatsScan(at(0, 12), at(5, 6), facts, 0);
  assert.deepEqual(days(plan!.ranges), [[0, 1], [2, 4], [5, 6]]);
  assert.deepEqual(plan!.skipped.map((d) => d.day), [key(at(1)), key(at(4))]);
  assert.deepEqual(plan!.onlineAtMs, [at(0), at(1), at(4)]);
});

test("the state before a stats window comes from the day before, or from 7 days of history", () => {
  const rest = [quiet(0), quiet(1), quiet(2)];
  assert.deepEqual(days(planStatsScan(at(0, 12), at(3, 1), [quiet(-1, { online: 3 }), ...rest], 0)!.ranges), [[-1, 1], [3, 4]]);
  assert.deepEqual(days(planStatsScan(at(0, 12), at(3, 1), rest, 0)!.ranges), [[-6.5, 1], [3, 4]]);
});

test("stats do not use facts of days whose raw rows may be purged", () => {
  const facts = [quiet(-1), quiet(0), quiet(1), quiet(2), quiet(3)];
  assert.deepEqual(planStatsScan(at(0, 12), at(4, 1), facts, at(1, 1))!.skipped.map((d) => d.day), [key(at(3))]);
  assert.equal(planStatsScan(at(0, 12), at(4, 1), facts, at(9)), null);
});

test("a response time sum is taken from the facts only when it is exact", () => {
  assert.equal(exactResponseSum(quiet(0, { avgMs: 2401 / 24 })), 2401);
  assert.equal(exactResponseSum(quiet(0, { avgMs: 2401.37 / 24 })), null, "fractions: ping");
  assert.equal(exactResponseSum(quiet(0, { samples: 23 })), null, "a row without a response time");
  assert.equal(exactResponseSum(quiet(0, { samples: null })), null);
  assert.equal(exactResponseSum(quiet(0, { samples: 0, avgMs: null })), null);
});

test("no data reads as zeros", () => {
  const none = {
    totalChecks: 0, onlineChecks: 0, offlineChecks: 0, responseSampleCount: 0, responseSum: 0,
    minResponseTime: null, maxResponseTime: null, totalDurationMs: 0, offlineDurationMs: 0,
  };
  assert.ok(Object.values(combineStats(none, [])).every((v) => v === 0));
});

test("every query is bounded below, by user and by check", () => {
  const { sql, params } = rangeCondition([{ startMs: at(0), endMs: at(1) }, { startMs: at(3), endMs: at(4) }]);
  assert.equal(sql, "((timestamp >= @from0 AND timestamp < @until0) OR (timestamp >= @from1 AND timestamp < @until1))");
  assert.deepEqual(Object.keys(params), ["from0", "until0", "from1", "until1"]);
  for (const query of [buildOfflineHistorySql(sql, false), buildPlannedStatsSql(sql)]) {
    assert.match(query, /website_id = @websiteId\s+AND user_id = @userId\s+AND timestamp >= @/);
    assert.ok(query.includes(sql));
  }
  const facts = buildClosedDaysSql(true);
  assert.equal(facts.match(/website_id = @websiteId AND user_id = @userId AND day >= DATE\(@startDate\)/g)?.length, 2);
  assert.match(facts, /aggregated_at >= TIMESTAMP_ADD/);
  assert.match(facts, /computed_at >= TIMESTAMP_ADD/);
  assert.ok(buildOfflineHistorySql(sql, true).includes("@searchTerm"));
  assert.ok(!buildOfflineHistorySql(sql, false).includes("@searchTerm"));
});

// ---------------------------------------------------------------------------
// The same rows, read in full and read by plan, must give the same answers.
// `fullStats` follows getCheckStats, `plannedStats` follows buildPlannedStatsSql.
// ---------------------------------------------------------------------------

interface Probe { t: number; status: "online" | "offline" | "disabled"; rt: number | null; confirmed: boolean }
const isDown = (p: { status: string; confirmed: boolean }) => p.status === "offline" && p.confirmed;

function measure(rows: Array<{ t: number; down: boolean }>, start: number, end: number) {
  let total = 0;
  let down = 0;
  rows.forEach((r, i) => {
    const ms = Math.max(0, (rows[i + 1]?.t ?? end) - Math.max(r.t, start));
    total += ms;
    if (r.down) down += ms;
  });
  return { totalDurationMs: total, offlineDurationMs: down };
}

function countRows(rows: Probe[]) {
  const times = rows.flatMap((r) => (r.rt !== null && r.rt > 0 ? [r.rt] : []));
  return {
    totalChecks: rows.length,
    onlineChecks: rows.filter((r) => r.status === "online").length,
    offlineChecks: rows.filter(isDown).length,
    responseSampleCount: times.length,
    responseSum: times.reduce((a, b) => a + b, 0),
    minResponseTime: times.length ? Math.min(...times) : null,
    maxResponseTime: times.length ? Math.max(...times) : null,
  };
}

function fullStats(rows: Probe[], start: number, end: number) {
  const inside = rows.filter((r) => r.t >= start && r.t <= end);
  const seed = rows.filter((r) => r.t < start && r.t >= start - 7 * DAY).slice(-1);
  const timeline = [...seed, ...inside].map((r) => ({ t: Math.max(r.t, start), down: isDown(r) }));
  return combineStats({ ...countRows(inside), ...measure(timeline, start, end) }, []);
}

function plannedStats(rows: Probe[], start: number, end: number, facts: ClosedDay[]) {
  const plan = planStatsScan(start, end, facts, 0);
  if (!plan) return null;
  const read = rows.filter((r) => r.t <= end && plan.ranges.some((x) => r.t >= x.startMs && r.t < x.endMs));
  const timeline = [
    ...plan.onlineAtMs.map((t) => ({ t, down: false, tie: 0 })),
    ...read.map((r) => ({ t: r.t, down: isDown(r), tie: 1 })),
  ].sort((a, b) => a.t - b.t || a.tie - b.tie);
  const scan = { ...countRows(read.filter((r) => r.t >= start)), ...measure(timeline, start, end) };
  return { result: combineStats(scan, plan.skipped), skipped: plan.skipped.length };
}

test("random histories: planned reads equal full reads", () => {
  let state = 7;
  const random = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
  let skippedStats = 0;
  let skippedOffline = 0;

  for (let round = 0; round < 400; round++) {
    const rows: Probe[] = [];
    let down = false;
    for (let t = at(-9) + Math.floor(random() * DAY); t < at(14); ) {
      if (random() < (down ? 0.15 : 0.01)) down = !down;
      const missed = !down && random() < 0.005;
      rows.push({
        t,
        status: down || missed ? "offline" : random() < 0.002 ? "disabled" : "online",
        rt: random() < 0.003 ? null : 1 + Math.floor(random() * 500),
        confirmed: !missed,
      });
      // Now and then silence for days, and a row exactly at midnight.
      const next = t + Math.floor((random() < 0.004 ? 9 * DAY : 3 * 60 * 60 * 1000) * random()) + 1;
      const midnight = Math.ceil(next / DAY) * DAY;
      t = random() < 0.05 ? midnight : next;
    }

    const facts: ClosedDay[] = [];
    for (let d = -9; d < 14; d++) {
      const own = rows.filter((r) => r.t >= at(d) && r.t < at(d + 1));
      if (own.length === 0 || random() < 0.03) continue; // a gap in the daily table
      const c = countRows(own);
      facts.push({
        day: key(at(d)), total: c.totalChecks, online: c.onlineChecks,
        samples: own.filter((r) => r.status === "online" && (r.rt ?? 0) > 0).length,
        avgMs: c.responseSampleCount ? c.responseSum / c.responseSampleCount : null,
        minMs: c.minResponseTime, maxMs: c.maxResponseTime,
      });
    }

    const start = random() < 0.2 ? at(0) : at(0) + Math.floor(random() * DAY);
    const end = random() < 0.2 ? at(12) : at(12) + Math.floor(random() * DAY);

    const ranges = planOfflineScan(start, end, facts);
    const offline = rows.filter((r) => r.status === "offline" && r.t >= start && r.t <= end);
    assert.deepEqual(offline.filter((r) => ranges.some((x) => r.t >= x.startMs && r.t < x.endMs)), offline);
    if (ranges.length > 1) skippedOffline++;

    // A row in the very millisecond the window opens ties with its own seed; getCheckStats leaves that open too.
    if (rows.some((r) => r.t === start)) continue;
    const planned = plannedStats(rows, start, end, facts);
    if (!planned) continue;
    skippedStats += planned.skipped;
    assert.deepEqual(planned.result, fullStats(rows, start, end));
  }
  assert.ok(skippedStats > 500 && skippedOffline > 100, `the rounds must skip days: ${skippedStats}, ${skippedOffline}`);
});
