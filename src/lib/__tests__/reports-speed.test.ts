import test from "node:test";
import assert from "node:assert/strict";
import type { AccountReport, ReportCheckData } from "../../api/account-report";
import type { PeriodChoice } from "../reports/model-types";
import { reportFixtures, oneMonitor } from "../reports/__fixtures__/reports.ts";
import { formatDate } from "../reports/format.ts";
import { buildReportModel } from "../reports/model.ts";
import { firstByteSentence, speedList, speedOf, speedSentences, speedSubtitle, type SpeedView } from "../reports/speed.ts";
import { addDays, HOUR, makeCheck, makeReport, utc } from "./reports-kit.ts";

const through = utc("2026-12-31 14:10");
type Values = (number | null)[];
type Speed = NonNullable<ReportCheckData["speed"]>;

/** 62 days up to today. `typical` fills the days from the end. */
function reportOf(typical: Record<string, Values>, more: { timeZone?: string; firstUtcDay?: string; firstByte?: Speed["firstByte"]; through?: number; loaded?: number } = {}): AccountReport {
  const end = more.through ?? through;
  const report = makeReport({ through: end, timeZone: more.timeZone, loaded: more.loaded, spans: Object.fromEntries(Object.keys(typical).map((id) => [id, []])) });
  report.factsThroughMs = end;
  for (const [id, values] of Object.entries(typical)) {
    const firstUtcDay = more.firstUtcDay ?? addDays("2026-12-31", 1 - values.length);
    report.checks[id].speed = { firstUtcDay, typicalMs: values, slowMs: values.map((v) => v && v * 2), firstByte: more.firstByte ?? { d7: null, d30: null, d90: null } };
  }
  return report;
}
const build = (report: AccountReport, period: PeriodChoice = { days: 30 }) =>
  buildReportModel({ report, checks: Object.keys(report.checks).map((id) => makeCheck(id)), period, scope: { kind: "all" }, nowMs: through });
const viewOf = (report: AccountReport, period?: PeriodChoice): SpeedView | null => speedOf(report, "a", build(report, period).period);
const fill = (n: number, v: number | null): Values => Array.from({ length: n }, () => v);

test("slower needs 30% and 100 ms more, and faster is the mirror of it", () => {
  const kind = (was: number, now: number): string => viewOf(reportOf({ a: [...fill(52, was), ...fill(10, now)] }))!.change.kind;
  assert.equal(kind(1000, 1299), "none");
  assert.equal(kind(1000, 1300), "slower");
  assert.equal(kind(100, 199), "none", "99% more, but nobody feels it");
  assert.equal(kind(100, 200), "slower");
  assert.equal(kind(1300, 1000), "faster");
  assert.equal(kind(1299, 1000), "none");
});

test("slower needs 4 measured days now and 7 before, otherwise nothing is said", () => {
  const kind = (before: Values, now: Values): string => viewOf(reportOf({ a: [...fill(32 - before.length, null), ...before, ...fill(30 - now.length, null), ...now] }))!.change.kind;
  assert.equal(kind(fill(7, 100), fill(4, 900)), "slower");
  assert.equal(kind(fill(7, 100), fill(3, 900)), "unknown");
  assert.equal(kind(fill(6, 100), fill(4, 900)), "unknown");
  const short = viewOf(reportOf({ a: fill(62, 300) }, { loaded: 40 }))!;
  assert.equal(short.change.kind, "unknown", "the days before are not loaded");
  assert.equal(viewOf(reportOf({ a: fill(62, 300) }), { from: "2026-12-29", to: "2026-12-31" })!.change.kind, "unknown", "3 days are too few");
});

test("the day it changed, also with a stray day and gaps", () => {
  const since = (values: Values): string => {
    const change = viewOf(reportOf({ a: values }))!.change;
    assert.ok(change.kind === "slower");
    return formatDate(change.sinceMs, "UTC");
  };
  assert.equal(since([...fill(44, 400), ...fill(18, 900)]), "14 Dec");
  assert.equal(since([...fill(20, 400), 5000, ...fill(23, 400), ...fill(18, 900)]), "14 Dec", "one bad day before");
  assert.equal(since([...fill(44, 400), ...fill(5, 900), 390, ...fill(12, 900)]), "14 Dec", "one good day after");
  assert.equal(since([...fill(40, 400), ...fill(4, null), ...fill(18, 900)]), "14 Dec", "the first day we saw it");
  assert.equal(since([...fill(28, 400), ...fill(34, 900)]), "28 Nov", "before the period began");
});

test("a UTC day belongs to the local day that holds its noon", () => {
  for (const [timeZone, at, shift] of [["UTC", "2026-04-08 09:13", 0], ["Europe/Copenhagen", "2026-04-08 09:13", 0], ["America/New_York", "2026-11-10 03:20", 0],
    ["Pacific/Kiritimati", "2026-06-30 10:00", 1], ["Pacific/Auckland", "2026-04-20 12:30", 1], ["Pacific/Pago_Pago", "2026-06-30 10:00", 0]] as const) {
    const end = utc(at);
    const firstUtcDay = addDays(at.slice(0, 10), -80);
    const values = Array.from({ length: 81 }, (_, i) => 1000 + i);
    const report = reportOf({ a: values }, { timeZone, through: end, firstUtcDay });
    const view = viewOf(report)!;
    let measured = 0;
    for (const d of view.days) {
      if (d.typicalMs === null) continue;
      measured++;
      assert.equal(addDays(firstUtcDay, d.typicalMs - 1000 + shift), d.day, timeZone);
    }
    assert.ok(measured >= 29, `${timeZone}: ${measured} of 30 days`);
  }
});

test("no value is a gap, never a zero", () => {
  const view = viewOf(reportOf({ a: [...fill(50, 300), null, null, ...fill(10, 320)] }))!;
  assert.equal(view.days.filter((d) => d.typicalMs === null).length, 2);
  assert.equal(view.typicalMs, 300);
  assert.equal(viewOf(reportOf({ a: fill(62, null) })), null);
  const late = viewOf(reportOf({ a: fill(20, 300) }, { firstUtcDay: "2026-12-10" }))!;
  assert.equal(late.days.filter((d) => d.typicalMs !== null).length, 20, "the job is two days behind");
});

test("the share of the first byte: the right days, and only up to now", () => {
  const report = reportOf({ a: fill(62, 300) }, { firstByte: { d7: 0.5, d30: 0.636, d90: 0 } });
  const line = (period: PeriodChoice): string | null => firstByteSentence(viewOf(report, period)!);
  assert.equal(line({ days: 7 }), "In the last 7 days, 50% of the wait was for the first byte.");
  assert.equal(line({ days: 30 }), "In the last 30 days, 64% of the wait was for the first byte.");
  assert.equal(line({ days: 90 }), null, "0 means we do not know");
  assert.equal(line({ from: "2026-11-20", to: "2026-12-10" }), null);
});

test("the card: order, title line and sentences", () => {
  const report = reportOf({ quick: fill(62, 100), slow: fill(62, 800), worse: [...fill(44, 420), ...fill(18, 760)] });
  const m = build(report);
  const list = speedList(m, report);
  assert.deepEqual(list.map((e) => e.row.check.id), ["worse", "slow", "quick"]);
  assert.equal(speedSubtitle(m, list), "Those that got slower come first.");
  assert.deepEqual(speedSentences(list[0], m, report), ["worse got slower around 14 Dec.", "A typical answer took 760 ms in the last 7 days, and 420 ms in the 30 days before.", "A new address or another region also shows up here."]);
  assert.deepEqual(speedSentences(list[1], m, report), ["A typical answer took 800 ms.", "On a typical day about 1 in 10 took longer than 1.6 s.", "No clear change from the 30 days before."]);
  assert.deepEqual(m.attention.map((r) => [r.check.id, r.attention[0].text]), [["worse", "Slower since about 14 Dec"]]);
  assert.deepEqual(m.worthKnowing.map((w) => w.text), ["worse got slower: 760 ms, was 420 ms"]);
});

test("'none got slower' only when we know it for all of them", () => {
  const line = (values: Record<string, Values>): string | null => {
    const report = reportOf(values);
    const m = build(report);
    return speedSubtitle(m, speedList(m, report));
  };
  assert.equal(line({ a: fill(62, 300), b: fill(62, 300) }), "No site got clearly slower. The slowest come first.");
  assert.equal(line({ a: fill(62, 300), b: fill(20, 300) }), "The slowest come first.");
  assert.equal(line({ a: fill(62, 300), b: fill(62, null) }), "The slowest come first.");
  assert.equal(line({ a: fill(62, null), b: fill(62, null) }), null);
  assert.equal(line({ a: fill(62, 300) }), null, "one monitor needs no order");
});

test("no R2 data: no card", () => {
  for (const f of [reportFixtures.one, reportFixtures.six]) assert.deepEqual(speedList(f.model, f.report), []);
  const f = oneMonitor({ r2: true });
  const report = { ...f.report };
  delete report.factsThroughMs;
  assert.deepEqual(speedList(f.model, report), []);
  const odd = reportFixtures.oddR2;
  assert.ok(!speedList(odd.model, odd.report).some((e) => e.row.check.type === "heartbeat"));
});

test("a clock change never loses or doubles a day", () => {
  const end = utc("2026-11-03 21:40");
  const report = reportOf({ a: fill(62, 300) }, { timeZone: "Europe/Copenhagen", through: end, firstUtcDay: addDays("2026-11-03", -61) });
  assert.ok(viewOf(report)!.days.every((d) => d.typicalMs === 300));
  assert.equal(report.dayStartsMs.filter((ms, i) => i && ms - report.dayStartsMs[i - 1] === 25 * HOUR).length, 1);
});
