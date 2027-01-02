import test from "node:test";
import assert from "node:assert/strict";

import type { ReportCheckData, ReportSpan } from "../account-report-types";
import {
  HISTORY_DAYS,
  MAX_SPANS_PER_ACCOUNT,
  MAX_SPANS_PER_CHECK,
  buildAccountReport,
  isPastOrCurrentDay,
  keepNewest,
  readRange,
  spanLimit,
  closedEnd,
  joinReportRows,
  toReportHistory,
  type ReportRow,
  type ReportScope,
} from "../account-report-policy";
import { buildAccountReportSql } from "../account-report-sql";
import { aggregateCheck, type SlaDailyRow, type SlaSegmentState } from "../sla-math";
import { utcDay, utcDayStart } from "../sla-time";
import { packRow, unpackRow, type PackedRow } from "../account-report-pack";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(`${iso}Z`);

const scopeAt = (dataThroughMs: number, extra: Partial<ReportScope> = {}): ReportScope =>
  ({ history: "short", endDay: null, dataThroughMs, nowMs: dataThroughMs, planDays: 1095, ...extra });

/** Daily rows the way the query returns them: one row per check. Follows the SQL, also for a day stored twice. */
function group(rows: SlaDailyRow[]): ReportRow {
  const days = [...new Set(rows.map((r) => utcDayStart(r.day) / DAY))];
  const firstDay = Math.min(...days);
  const lastDay = Math.max(...days);
  return {
    checkId: rows[0].checkId,
    firstDay,
    lastDay,
    daysWithRows: days.length === lastDay - firstDay + 1 ? [] : days,
    partialDays: rows.filter((r) => r.coveredToMs < utcDayStart(r.day) + DAY).map((r) => ({ day: utcDayStart(r.day) / DAY, coveredToMs: r.coveredToMs })),
    segments: rows.flatMap((r) => r.segments),
    outages: [],
    held: [],
    speedDays: [],
  };
}

const daily = (day: string, segments: Array<[SlaSegmentState, string, string]> = [], coveredToMs = utcDayStart(day) + DAY, checkId = "c1"): SlaDailyRow =>
  ({ checkId, day, coveredToMs, segments: segments.map(([state, a, b]) => ({ state, startMs: at(a), endMs: at(b) })) });

const report = (rows: SlaDailyRow[], scope: ReportScope, timeZone = "UTC") =>
  buildAccountReport(rows.length ? toReportHistory([group(rows)], readRange(scope)!, null) : null, scope, timeZone);

const daysOf = (scope: ReportScope, timeZone: string) => {
  const r = buildAccountReport(null, scope, timeZone);
  return { ...r, hours: (day: string) => (r.dayStartsMs[r.days.indexOf(day) + 1] - r.dayStartsMs[r.days.indexOf(day)]) / HOUR };
};

// ── Joining closed and open days ────────────────────────────────────────────

test("closed and open rows joined give what one query gives, wherever they meet and in every zone", () => {
  const scope = scopeAt(at("2026-12-30T14:10"));
  const range = readRange(scope)!;
  const rows: SlaDailyRow[] = [];
  for (let d = range.startMs - 2 * DAY; d < scope.dataThroughMs; d += DAY) {
    const day = utcDay(d);
    if (day === "2026-12-10" || day === "2026-12-27") continue;
    const next = utcDay(d + DAY);
    rows.push(daily(day, day >= "2026-12-25" && day <= "2026-12-28"
      ? [["down", `${day}T00:00`, `${day}T01:00`], ["down", `${day}T22:00`, `${next}T00:00`]]
      : [], day === "2026-12-30" ? scope.dataThroughMs : day === "2026-12-15" ? at("2026-12-15T12:00") : undefined));
  }
  const inRange = rows.filter((r) => utcDayStart(r.day) >= range.startMs);
  const extra = (r: ReportRow): ReportRow => ({
    ...r,
    held: [r.firstDay! * DAY + HOUR],
    speedDays: Array.from({ length: r.lastDay! - r.firstDay! + 1 }, (_, i) => ({ day: r.firstDay! + i, typicalMs: i, slowMs: null, firstBytePercent: 50 })),
  });
  for (const seam of ["2026-12-11", "2026-12-25", "2026-12-26", "2026-12-28", "2026-12-30"]) {
    // The kept rows begin two days before the range.
    const closed = group(rows.filter((r) => r.day < seam));
    const open = extra(group(rows.filter((r) => r.day >= seam)));
    const full = { ...group(inRange), held: open.held, speedDays: open.speedDays };
    const joined = joinReportRows([closed].map((r) => unpackRow(JSON.parse(JSON.stringify(packRow(r))) as PackedRow)), [open], range);
    assert.deepEqual(toReportHistory(joined, range, 1), toReportHistory([full], range, 1), seam);
  }
});

test("a check whose days all lie before the range, or that only has facts, is no part of it", () => {
  const range = readRange(scopeAt(at("2026-12-30T14:10")))!;
  const old = group([daily(utcDay(range.startMs - DAY))]);
  const factsOnly: ReportRow = { ...old, checkId: "c2", firstDay: null, lastDay: null, daysWithRows: [], held: [range.startMs + HOUR] };
  assert.deepEqual(toReportHistory(joinReportRows([old], [factsOnly], range), range, 1).checks, {});
  // With days in the other half the facts count.
  const both = toReportHistory(joinReportRows([{ ...factsOnly, checkId: "c1" }], [group([daily("2026-12-30")])], range), range, 1);
  assert.deepEqual(both.checks.c1.held, [HOUR]);
});

test("the closed days end where the slower of the two rollups got", () => {
  assert.equal(closedEnd([{ completeThrough: "2026-12-29" }, { completeThrough: "2026-12-28" }]), at("2026-12-29T00:00"));
  assert.equal(closedEnd([{ completeThrough: "2026-12-29" }]), at("2026-12-30T00:00"));
  assert.equal(closedEnd([{ completeThrough: "2026-12-29" }, { completeThrough: null }]), null);
});

test("packing keeps every field", () => {
  const row: ReportRow = {
    checkId: "c1", firstDay: 20000, lastDay: 20003, daysWithRows: [20000, 20003], partialDays: [{ day: 20003, coveredToMs: 5 }],
    segments: [{ state: "blocked", startMs: 7, endMs: 19 }],
    outages: [{ startMs: 1, firstFailureMs: null, cause: "dns", statusCode: 0, region: null, peerRegion: null, peerStatus: null, peerCheckedMs: null, alertSent: null, ips: ["203.0.113.7"], org: null, cdn: null }],
    held: [3],
    speedDays: [{ day: 20000, typicalMs: 10, slowMs: 20, firstBytePercent: null }, { day: 20003, typicalMs: 0, slowMs: null, firstBytePercent: 50 }],
  };
  assert.deepEqual(unpackRow(JSON.parse(JSON.stringify(packRow(row))) as PackedRow), row);
});

// ── Local days ──────────────────────────────────────────────────────────────

test("local days: 23 and 25 hours in Copenhagen, half an hour in Lord Howe, 18:30 UTC in Kolkata", () => {
  assert.equal(daysOf(scopeAt(at("2026-04-10T12:00")), "Europe/Copenhagen").hours("2026-03-29"), 23);
  assert.equal(daysOf(scopeAt(at("2026-11-10T12:00")), "Europe/Copenhagen").hours("2026-10-25"), 25);
  assert.equal(daysOf(scopeAt(at("2026-04-20T12:00")), "Australia/Lord_Howe").hours("2026-04-05"), 24.5);
  assert.equal(daysOf(scopeAt(at("2026-10-20T12:00")), "Australia/Lord_Howe").hours("2026-10-04"), 23.5);
  const kolkata = daysOf(scopeAt(at("2026-12-30T14:10")), "Asia/Kolkata");
  assert.equal(new Date(kolkata.historyStartMs).toISOString().slice(11, 16), "18:30");
});

test("every zone gets the same number of days, in order and without gaps", () => {
  for (const zone of ["UTC", "Europe/Copenhagen", "America/New_York", "Australia/Lord_Howe", "Asia/Kolkata", "Pacific/Kiritimati", "Etc/GMT+12", "Pacific/Chatham", "America/Sao_Paulo"]) {
    for (const through of ["2026-12-30T14:10", "2026-12-30T00:10", "2026-12-30T00:00", "2026-04-05T02:10", "2026-11-01T20:10", "2026-10-25T23:59"]) {
      for (const history of ["short", "long"] as const) {
        const d = daysOf(scopeAt(at(through), { history }), zone);
        const name = `${zone} ${through} ${history}`;
        assert.equal(d.days.length, HISTORY_DAYS[history], name);
        assert.equal(d.limitedByPlan, false, name);
        assert.equal(d.dayStartsMs.length, d.days.length + 1, name);
        assert.ok(d.dayStartsMs.every((ms, i) => i === 0 || ms > d.dayStartsMs[i - 1]), name);
        assert.ok(d.days.every((day, i) => i === 0 || utcDayStart(day) - utcDayStart(d.days[i - 1]) === DAY), name);
        // The last day is the one the data ends in.
        assert.ok(d.dayStartsMs[d.days.length - 1] < at(through) && d.dayStartsMs[d.days.length] >= at(through), name);
        assert.ok(readRange(scopeAt(at(through), { history }))!.startMs <= d.historyStartMs, name);
      }
    }
  }
});

test("UTC+13: a local day that began after the data ends is not there", () => {
  // 30 December 14:10 UTC is the 31st in Tongatapu. The data ends before its midnight at 11:00 UTC.
  assert.equal(daysOf(scopeAt(at("2026-12-30T08:10")), "Pacific/Tongatapu").days.at(-1), "2026-12-30");
  assert.equal(daysOf(scopeAt(at("2026-12-30T14:10")), "Pacific/Tongatapu").days.at(-1), "2026-12-31");
});

const FREE = { planDays: 60 };

test("Free at 00:30 in Copenhagen, before the rollup: 60 whole days, and today has no data yet", () => {
  const d = daysOf(scopeAt(at("2026-12-30T20:10"), { ...FREE, nowMs: at("2026-12-30T23:30") }), "Europe/Copenhagen");
  assert.deepEqual([d.days.length, d.days[0], d.days.at(-1)], [60, "2026-11-01", "2026-12-30"]);
  // The same night after midnight UTC, when the plan's UTC day has moved on.
  const later = daysOf(scopeAt(at("2026-12-30T20:10"), { ...FREE, nowMs: at("2026-12-31T00:30") }), "Europe/Copenhagen");
  assert.deepEqual(later.days, d.days);
  assert.deepEqual([later.planDays, later.limitedByPlan], [60, true]);
});

test("Free at 00:30 in Los Angeles: 60 whole days and today", () => {
  const d = daysOf(scopeAt(at("2026-12-30T08:10"), { ...FREE, nowMs: at("2026-12-30T08:30") }), "America/Los_Angeles");
  assert.deepEqual([d.days.length, d.days[0], d.days.at(-1)], [61, "2026-10-31", "2026-12-30"]);
  assert.deepEqual([d.planDays, d.limitedByPlan], [60, true]);
});

test("Free in every zone at every hour: always 60 whole days before today, never one more", () => {
  const ROLLUPS = [2, 8, 14, 20].map((h) => h * HOUR + 10 * MIN);
  // Nights on which the clocks change today or at the far end of the 60 days.
  for (const start of ["2026-12-30", "2026-03-29", "2026-05-28", "2026-10-25", "2026-12-24", "2026-04-05"]) {
    for (let nowMs = at(`${start}T00:00`); nowMs < at(`${start}T00:00`) + DAY; nowMs += 30 * MIN) {
      const midnight = utcDayStart(utcDay(nowMs));
      const through = [...ROLLUPS.map((t) => midnight + t), midnight - DAY + ROLLUPS[3]].filter((t) => t <= nowMs).sort((a, b) => b - a)[0];
      for (const zone of ["UTC", "Europe/Copenhagen", "America/Los_Angeles", "Australia/Lord_Howe", "Asia/Kolkata", "Pacific/Kiritimati", "Etc/GMT+12"]) {
        for (const history of ["short", "long"] as const) {
          const scope = scopeAt(through, { ...FREE, nowMs, history });
          const d = daysOf(scope, zone);
          const name = `${zone} ${new Date(nowMs).toISOString()} ${history}`;
          const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(nowMs);
          assert.equal(d.days[0], utcDay(utcDayStart(today) - 60 * DAY), name);
          assert.equal(d.days.filter((day) => day < today).length, 60, name);
          assert.ok(readRange(scope)!.startMs <= d.historyStartMs, name);
          assert.equal(d.limitedByPlan, true, name);
        }
      }
    }
  }
});

test("a custom range in the slack before the plan shows nothing of it", () => {
  const scope = scopeAt(at("2026-12-30T14:10"), { ...FREE, endDay: "2026-10-30" });
  assert.ok(readRange(scope));
  assert.deepEqual(report([daily("2026-10-30", [["down", "2026-10-30T10:00", "2026-10-30T11:00"]])], scope).checks, {});
  assert.deepEqual(daysOf(scope, "UTC").days, []);
  assert.deepEqual(daysOf({ ...scope, endDay: "2026-10-31" }, "UTC").days, ["2026-10-31"]);
});

test("a custom range ends on its local day and keeps the real end of the data", () => {
  const through = at("2026-12-30T14:10");
  for (const zone of ["UTC", "Pacific/Kiritimati", "Etc/GMT+12", "Europe/Copenhagen"]) {
    const scope = scopeAt(through, { endDay: "2026-08-15" });
    const d = daysOf(scope, zone);
    const range = readRange(scope)!;
    assert.deepEqual([d.days.length, d.days[0], d.days.at(-1)], [62, "2026-06-15", "2026-08-15"], zone);
    assert.ok(range.startMs <= d.historyStartMs && range.endMs >= d.dayStartsMs.at(-1)!, zone);
    assert.equal(d.dataThroughMs, through);
  }
});

test("a custom range before the plan reads nothing and has no days", () => {
  const scope = scopeAt(at("2026-12-30T14:10"), { endDay: "2026-08-15", planDays: 60 });
  assert.equal(readRange(scope), null);
  const d = daysOf(scope, "UTC");
  assert.deepEqual([d.days, d.dayStartsMs, d.limitedByPlan, d.checks], [[], [at("2026-10-31T00:00")], true, {}]);
});

test("endDay: a real day that has begun where the reader is", () => {
  const now = at("2026-12-30T12:00");
  assert.equal(isPastOrCurrentDay("2026-12-30", "UTC", now), true);
  assert.equal(isPastOrCurrentDay("2026-12-31", "UTC", now), false);
  assert.equal(isPastOrCurrentDay("2026-12-31", "Pacific/Kiritimati", now), true);
  for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "", 20261230, null, {}]) assert.equal(isPastOrCurrentDay(bad, "UTC", now), false);
});

// ── Spans ───────────────────────────────────────────────────────────────────

const THROUGH = at("2026-12-30T14:10");
/** Every UTC day of the short range, all up. */
const allUp = (scope: ReportScope): Map<string, SlaDailyRow> => {
  const { startMs, endMs } = readRange(scope)!;
  const out = new Map<string, SlaDailyRow>();
  for (let d = startMs; d < endMs; d += DAY) out.set(utcDay(d), daily(utcDay(d), [], Math.min(d + DAY, endMs)));
  return out;
};
const absolute = (r: { historyStartMs: number }, spans: ReportSpan[]) =>
  spans.map(([s, a, b]) => [s, new Date(r.historyStartMs + a).toISOString().slice(0, 16), new Date(r.historyStartMs + b).toISOString().slice(0, 16)]);
const withDays = (...rows: SlaDailyRow[]) => {
  const all = allUp(scopeAt(THROUGH));
  for (const r of rows) all.set(r.day, r);
  return all;
};

test("all up is no span at all", () => {
  assert.deepEqual(report([...withDays().values()], scopeAt(THROUGH)).checks, { c1: { spans: [] } });
});

test("an outage over midnight is one span", () => {
  const r = report([...withDays(
    daily("2026-12-10", [["down", "2026-12-10T23:00", "2026-12-11T00:00"]]),
    daily("2026-12-11", [["down", "2026-12-11T00:00", "2026-12-11T00:30"]]),
  ).values()], scopeAt(THROUGH), "Europe/Copenhagen");
  assert.deepEqual(absolute(r, r.checks.c1.spans), [["d", "2026-12-10T23:00", "2026-12-11T00:30"]]);
});

test("touching outage and blocked time stay two spans, and each state keeps its code", () => {
  const r = report([...withDays(daily("2026-12-10", [
    ["down", "2026-12-10T10:00", "2026-12-10T11:00"],
    ["blocked", "2026-12-10T11:00", "2026-12-10T12:00"],
    ["maintenance", "2026-12-10T12:00", "2026-12-10T13:00"],
    ["no_data", "2026-12-10T13:00", "2026-12-10T14:00"],
  ])).values()], scopeAt(THROUGH));
  assert.deepEqual(r.checks.c1.spans.map(([s]) => s), ["d", "b", "m", "n"]);
});

test("a missing day, the time before the first row and the time after the last are no data", () => {
  const rows = withDays(daily("2026-12-20", [], at("2026-12-20T18:00")));
  rows.delete("2026-12-15");
  for (const day of rows.keys()) if (day < "2026-12-01" || day > "2026-12-25") rows.delete(day);
  const r = report([...rows.values()], scopeAt(THROUGH));
  assert.deepEqual(absolute(r, r.checks.c1.spans), [
    ["n", "2026-10-30T00:00", "2026-12-01T00:00"],
    ["n", "2026-12-15T00:00", "2026-12-16T00:00"],
    ["n", "2026-12-20T18:00", "2026-12-21T00:00"],
    ["n", "2026-12-26T00:00", "2026-12-30T14:10"],
  ]);
});

test("a day stored twice does not hide a missing day, and counts once", () => {
  const outage = daily("2026-12-10", [["down", "2026-12-10T10:00", "2026-12-10T11:00"]]);
  const rows = withDays(outage);
  rows.delete("2026-12-15");
  const r = report([...rows.values(), outage], scopeAt(THROUGH));
  assert.deepEqual(absolute(r, r.checks.c1.spans), [
    ["d", "2026-12-10T10:00", "2026-12-10T11:00"],
    ["n", "2026-12-15T00:00", "2026-12-16T00:00"],
  ]);
  // The SQL itself: group() above counts days, so must the query.
  const sql = buildAccountReportSql({ facts: false });
  assert.match(sql, /IF\(COUNT\(DISTINCT day\) = /);
  assert.match(sql, /ARRAY_AGG\(DISTINCT UNIX_DATE\(day\)\)/);
  assert.doesNotMatch(sql, /COUNT\(\*\)/);
});

test("rows further than the data counts are cut there", () => {
  const r = report([...withDays(daily("2026-12-30", [["down", "2026-12-30T14:00", "2026-12-30T15:00"]], at("2026-12-30T15:00"))).values()], scopeAt(THROUGH));
  assert.deepEqual(absolute(r, r.checks.c1.spans), [["d", "2026-12-30T14:00", "2026-12-30T14:10"]]);
});

test("the plan cuts an answer that was read for a longer plan", () => {
  const scope = scopeAt(THROUGH);
  const rows = [...withDays(
    daily("2026-11-05", [["down", "2026-11-05T10:00", "2026-11-05T11:00"]]),
    daily("2026-12-10", [["down", "2026-12-10T10:00", "2026-12-10T11:00"]]),
  ).values()];
  const history = toReportHistory([group(rows)], readRange(scope)!, null);
  const r = buildAccountReport(history, { ...scope, planDays: 29 }, "UTC");
  assert.equal(r.historyStartMs, at("2026-12-01T00:00"));
  assert.deepEqual(absolute(r, r.checks.c1.spans), [["d", "2026-12-10T10:00", "2026-12-10T11:00"]]);
});

// ── Caps ────────────────────────────────────────────────────────────────────

test("keepNewest: one span without data, then the newest", () => {
  const spans: ReportSpan[] = [["d", 1, 2], ["d", 3, 4], ["d", 5, 6], ["d", 7, 8]];
  assert.deepEqual(keepNewest(spans, 4, 10), { spans });
  assert.deepEqual(keepNewest(spans, 3, 10), { spans: [["n", 0, 5], ["d", 5, 6], ["d", 7, 8]], truncatedBefore: 5 });
  assert.deepEqual(keepNewest(spans, 1, 10), { spans: [["n", 0, 10]], truncatedBefore: 10 });
  assert.deepEqual(keepNewest([["d", 1, 2], ["d", 3, 4], ["n", 5, 6], ["d", 7, 8]], 3, 10), { spans: [["n", 0, 6], ["d", 7, 8]], truncatedBefore: 6 });
});

test("spanLimit: only the checks with the most spans lose some", () => {
  assert.equal(spanLimit([10, 9_999]), MAX_SPANS_PER_CHECK);
  const counts = [...Array.from({ length: 8 }, () => 5_000), ...Array.from({ length: 100 }, () => 10)];
  const limit = spanLimit(counts);
  const kept = counts.reduce((sum, n) => sum + Math.min(n, limit), 0);
  assert.ok(limit > 10 && limit < 5_000);
  assert.ok(kept <= MAX_SPANS_PER_ACCOUNT && kept > MAX_SPANS_PER_ACCOUNT - counts.length);
});

test("a check over the cap: the cut moves with the reader's first day", () => {
  const scope = scopeAt(THROUGH);
  const range = readRange(scope)!;
  const segments = Array.from({ length: 6_000 }, (_, i) => {
    const startMs = range.endMs - (i + 1) * 10 * MIN;
    return { state: "down" as const, startMs, endMs: startMs + MIN };
  });
  const row = { ...group([...allUp(scope).values()]), segments };
  const r = buildAccountReport(toReportHistory([row], range, null), scope, "Europe/Copenhagen");
  const { spans, truncatedBefore } = r.checks.c1;
  assert.equal(spans.length, MAX_SPANS_PER_CHECK);
  assert.deepEqual(spans[0], ["n", 0, truncatedBefore]);
  assert.equal(r.historyStartMs + truncatedBefore!, range.endMs - 4_999 * 10 * MIN);
  // Read only from a later day on, nothing visible was cut.
  const late = buildAccountReport(toReportHistory([row], range, null), { ...scope, planDays: 5 }, "UTC");
  assert.equal("truncatedBefore" in late.checks.c1, false);
});

// ── Random histories ────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One check's table rows: days missing, days covered in part, segments that often touch each other and midnight. */
function randomRows(random: () => number, startMs: number, endMs: number): SlaDailyRow[] {
  const states: Array<SlaSegmentState | "up"> = ["up", "up", "down", "maintenance", "blocked", "no_data"];
  const out: SlaDailyRow[] = [];
  const from = random() < 0.3 ? startMs + Math.floor(random() * 40) * DAY : startMs;
  for (let d = from; d < endMs; d += DAY) {
    if (random() < 0.1) continue;
    const full = Math.min(d + DAY, endMs);
    const coveredToMs = random() < 0.1 ? d + Math.ceil(random() * (full - d)) : full;
    const segments: SlaDailyRow["segments"] = [];
    let t = d;
    while (t < coveredToMs) {
      const end = random() < 0.5 ? coveredToMs : Math.min(coveredToMs, t + 1 + Math.floor(random() * 8 * HOUR));
      const state = states[Math.floor(random() * states.length)];
      if (state !== "up") segments.push({ state, startMs: t, endMs: end });
      t = end;
    }
    // BigQuery promises no order.
    out.push({ checkId: "c1", day: utcDay(d), coveredToMs, segments: segments.sort(() => random() - 0.5) });
  }
  return out.sort(() => random() - 0.5);
}

const KEYS = { d: "downMs", m: "maintenanceMs", b: "blockedMs", n: "noDataMs" } as const;

function sumSpans({ spans }: ReportCheckData, fromMs: number, toMs: number) {
  const t = { upMs: toMs - fromMs, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 };
  for (const [state, a, b] of spans) {
    const ms = Math.max(0, Math.min(b, toMs) - Math.max(a, fromMs));
    t[KEYS[state]] += ms;
    t.upMs -= ms;
  }
  return t;
}

test("random histories: sorted, never overlapping, and every local day adds up as SLA reporting counts it", () => {
  const random = mulberry32(20270101);
  const zones = ["UTC", "Europe/Copenhagen", "America/New_York", "Australia/Lord_Howe", "Pacific/Chatham", "America/Santiago", "Asia/Kolkata", "Pacific/Kiritimati"];
  let changedDays = 0;
  for (let run = 0; run < 400; run++) {
    const timeZone = zones[run % zones.length];
    // All over 2026, so most runs hold a change of the clocks.
    const through = at("2026-02-01T00:00") + Math.floor(random() * 330 * DAY / MIN) * MIN;
    const scope = scopeAt(through, {
      history: random() < 0.3 ? "long" : "short",
      planDays: random() < 0.3 ? 40 : 1095,
      endDay: random() < 0.2 ? utcDay(through - Math.floor(random() * 30 + 2) * DAY) : null,
    });
    const range = readRange(scope)!;
    const rows = randomRows(random, range.startMs, range.endMs);
    if (rows.length === 0) continue;
    const r = report(rows, scope, timeZone);
    const { spans } = r.checks.c1;
    const name = `run ${run} ${timeZone} ${new Date(through).toISOString()}`;
    const length = Math.min(r.dayStartsMs.at(-1)!, through) - r.historyStartMs;

    let end = 0;
    let previous: ReportSpan | null = null;
    for (const span of spans) {
      const [state, a, b] = span;
      assert.ok(a >= end && b > a && b <= length, name);
      assert.ok(!(previous && previous[0] === state && previous[2] === a), `${name}: a span is not stitched`);
      end = b;
      previous = span;
    }
    const byDay = new Map(rows.map((row) => [row.day, row]));
    const expected = (a: number, b: number) => {
      const { upMs, downMs, maintenanceMs, blockedMs, noDataMs } = aggregateCheck(byDay, a, b, { countBlockedAsDown: false, dataThroughMs: through });
      return { upMs, downMs, maintenanceMs, blockedMs, noDataMs };
    };
    const whole = sumSpans(r.checks.c1, 0, length);
    assert.deepEqual(whole, expected(r.historyStartMs, r.historyStartMs + length), name);
    assert.ok(whole.upMs >= 0);
    r.days.forEach((day, i) => {
      const a = r.dayStartsMs[i];
      const b = Math.min(r.dayStartsMs[i + 1], through);
      if (r.dayStartsMs[i + 1] - a !== DAY) changedDays++;
      assert.deepEqual(sumSpans(r.checks.c1, a - r.historyStartMs, b - r.historyStartMs), expected(a, b), `${name} ${day}`);
    });
  }
  assert.ok(changedDays > 100, `only ${changedDays} days with a clock change`);
});
