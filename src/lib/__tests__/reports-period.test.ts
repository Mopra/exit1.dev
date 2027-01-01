import test from "node:test";
import assert from "node:assert/strict";
import { formatDateTime } from "../reports/format.ts";
import { choosePeriod, isComparable, periodBefore } from "../reports/period.ts";
import { addDays, DAY, HOUR, makeReport, MIN, model, utc } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:10");
const OLD = [utc("2025-01-01")];
const report = makeReport({ through: THROUGH, loaded: 181, spans: {} });

test("7, 30 and 90 days count today and stop where the data stops", () => {
  for (const days of [7, 30, 90] as const) {
    const p = choosePeriod(report, { days }, OLD);
    assert.deepEqual([p.n, p.from, p.to], [days, 181 - days, 181]);
    assert.equal(report.days[p.from], addDays("2026-12-31", 1 - days));
    assert.equal(p.fromMs, report.dayStartsMs[p.from]);
    assert.equal(p.toMs, THROUGH);
  }
});

test("chosen dates: whole days, both included, in either order, never outside what is loaded", () => {
  const p = choosePeriod(report, { from: "2026-12-01", to: "2026-12-10" }, OLD);
  assert.deepEqual([p.n, report.days[p.from], p.toMs], [10, "2026-12-01", utc("2026-12-11")]);
  assert.deepEqual(choosePeriod(report, { from: "2026-12-10", to: "2026-12-01" }, OLD), p);
  assert.equal(choosePeriod(report, { from: "2026-12-30", to: "2027-02-01" }, OLD).toMs, THROUGH);
  assert.equal(choosePeriod(report, { from: "2020-01-01", to: "2026-12-31" }, OLD).n, 181);
  assert.equal(choosePeriod(report, { from: "2020-01-01", to: "2020-01-02" }, OLD).n, 0, "never another day than the one asked for");
  assert.equal(choosePeriod(report, { from: "2030-01-01", to: "2030-01-02" }, OLD).n, 0);
});

test("a young account starts at its oldest monitor", () => {
  const births = [utc("2026-12-29 08:00"), utc("2026-12-27 12:00")];
  const p = choosePeriod(report, { days: 30 }, births);
  assert.deepEqual([p.n, report.days[p.from]], [5, "2026-12-27"]);
  assert.equal(choosePeriod(report, { days: 30 }, [...births, ...OLD]).n, 30);
  assert.equal(choosePeriod(report, { days: 30 }, [THROUGH + HOUR]).n, 1);
  assert.equal(choosePeriod(report, { days: 30 }, [utc("2026-12-27")]).n, 5, "created at midnight");
  assert.equal(choosePeriod(report, { days: 30 }, []).n, 30);
});

test("no loaded day at all gives an empty period, and the model still builds", () => {
  const empty = { ...report, days: [], dayStartsMs: [THROUGH], historyStartMs: THROUGH };
  assert.equal(choosePeriod(empty, { days: 30 }, OLD).n, 0);
  assert.equal(periodBefore(empty, choosePeriod(empty, { days: 30 }, OLD)), null);
  assert.equal(model({ through: THROUGH, loaded: 0, spans: { a: [] } }).rows.length, 1);
});

test("the days before stop at the same time of day", () => {
  const b = periodBefore(report, choosePeriod(report, { days: 30 }, OLD))!;
  assert.deepEqual([b.n, b.to - b.from], [30, 30]);
  assert.equal(b.fromMs, utc("2026-11-02"));
  assert.equal(b.toMs, utc("2026-12-01 14:10"));
  const whole = periodBefore(report, choosePeriod(report, { from: "2026-12-01", to: "2026-12-10" }, OLD))!;
  assert.equal(whole.toMs, utc("2026-12-01"), "a finished period is compared with whole days");
  assert.equal(periodBefore(makeReport({ through: THROUGH, loaded: 59, spans: {} }), choosePeriod(report, { days: 30 }, OLD))?.n, 30);
  const short = makeReport({ through: THROUGH, loaded: 59, spans: {} });
  assert.equal(periodBefore(short, choosePeriod(short, { days: 30 }, OLD)), null);
});

test("the cut keeps the clock time when one of the days has 23 or 25 hours", () => {
  const cut = (through: number, timeZone: string): string => {
    const r = makeReport({ through, timeZone, spans: {} });
    return formatDateTime(periodBefore(r, choosePeriod(r, { days: 7 }, OLD))!.toMs, timeZone);
  };
  const cph = "Europe/Copenhagen";
  // The day of the cut is the short one (29 March) or the long one (25 October).
  assert.equal(cut(utc("2026-04-05 12:10"), cph), "29 Mar, 14:10");
  assert.equal(cut(utc("2026-04-05 21:30"), cph), "29 Mar, 23:30");
  assert.equal(cut(utc("2026-11-01 13:10"), cph), "25 Oct, 14:10");
  assert.equal(cut(utc("2026-11-01 22:30"), cph), "25 Oct, 23:30");
  // Today is the short or the long one.
  assert.equal(cut(utc("2026-03-29 21:30"), cph), "22 Mar, 23:30");
  assert.equal(cut(utc("2026-10-25 22:30"), cph), "18 Oct, 23:30");
  // Half an hour, in Lord Howe. Back on 5 April, forward on 4 October.
  assert.equal(cut(utc("2026-04-12 04:00"), "Australia/Lord_Howe"), "5 Apr, 14:30");
  assert.equal(cut(utc("2026-10-11 03:30"), "Australia/Lord_Howe"), "4 Oct, 14:30");
});

test("comparable: nine in ten existed, and nine tenths of both periods measured", () => {
  const before = { n: 10, from: 0, to: 10, fromMs: 0, toMs: 10 * DAY };
  const now = { n: 10, from: 10, to: 20, fromMs: 10 * DAY, toMs: 20 * DAY };
  const m = (bornMs = -1, before = { goneMs: 0, downMs: 0 }, now = { goneMs: 0, downMs: 0 }) => ({ bornMs, before, now });
  const gone = (goneMs: number, downMs = 0) => ({ goneMs, downMs });
  const many = (n: number, one = m()) => Array.from({ length: n }, () => one);
  const fair = (...all: ReturnType<typeof m>[]) => isComparable(before, now, all);
  assert.equal(fair(), false);
  assert.equal(fair(m(0)), true);
  assert.equal(fair(m(1)), false);
  assert.equal(fair(...many(9), m(5 * DAY)), true, "90%");
  assert.equal(fair(...many(8), m(5 * DAY)), false, "under 90%");
  assert.equal(fair(...many(9), m(5 * DAY, gone(0), gone(0, MIN))), false, "the new one has an outage");
  assert.equal(fair(m(-1, gone(DAY))), true, "90% measured");
  assert.equal(fair(m(-1, gone(DAY + 1))), false);
  assert.equal(fair(m(-1, gone(0), gone(DAY))), true, "the same for the period itself");
  assert.equal(fair(m(-1, gone(0), gone(DAY + 1))), false);
  const paused = m(-1, gone(10 * DAY), gone(10 * DAY));
  assert.equal(fair(m(), paused, paused), true, "never measured, so no say");
  assert.equal(fair(paused), false);
  assert.equal(fair(...many(50), m(-1, gone(0), gone(5 * DAY))), true, "one in many that had no outage");
  assert.equal(fair(...many(50), m(-1, gone(0, MIN), gone(5 * DAY))), false, "it was down before, and now we hardly looked");
  assert.equal(fair(...many(50), m(-1, gone(5 * DAY), gone(0, MIN))), false, "and the other way around");
});

test("a monitor paused all along keeps the comparison, one paused for only the first period does not", () => {
  const before = utc("2026-12-02");
  const run = (spans: [["n", number, number]] | null, more = {}) => model({ through: THROUGH, spans: { a: [], b: [], c: spans }, more: { c: more } });
  assert.ok(run(null, { disabled: true }).previous);
  assert.ok(run([["n", 0, THROUGH]], { disabled: true }).previous);
  assert.equal(run([["n", 0, before]]).previous, null);
  assert.equal(model({ through: THROUGH, spans: { a: null } }).previous, null);
});

test("plans: Free has a comparison at 30 days and none at 90, Indie none at 90", () => {
  const at = (loaded: number, days: 30 | 90) => model({ through: THROUGH, loaded, spans: { a: [] }, period: { days } });
  assert.ok(at(60, 30).previous);
  assert.equal(at(60, 30).rows[0].previousDownMs, 0);
  const free = model({ through: THROUGH, loaded: 60, spans: { a: [] }, period: { from: "2026-11-02", to: "2026-12-31" } });
  assert.deepEqual([free.period.n, free.previous, free.rows[0].previousDownMs], [60, null, null]);
  assert.deepEqual([at(60, 90).period.n, at(60, 90).previous], [60, null]);
  assert.equal(at(179, 90).previous, null);
  assert.ok(at(181, 90).previous);
});

test("a new monitor with an outage takes the comparison away everywhere", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);
  const run = (spans: [["d", number, number]] | []) => model({
    through: THROUGH, spans: { ...Object.fromEntries(ids.map((id) => [id, []])), m9: [["n", 0, utc("2026-12-10")], ...spans] },
    more: { m9: { createdAt: utc("2026-12-10") } },
  });
  assert.ok(run([]).previous);
  const without = run([["d", utc("2026-12-12"), utc("2026-12-12") + 9 * MIN]]);
  assert.equal(without.previous, null);
  assert.ok(without.rows.every((r) => r.previousDownMs === null));
  assert.doesNotMatch([...without.headline, ...without.sub].map((p) => p.text).join(""), /before/);
});
