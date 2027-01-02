import assert from "node:assert/strict";
import { test } from "node:test";

import { fiftyMonitors, manyMonitors, oddMonitors, oneMonitor, sixMonitors } from "../reports/__fixtures__/reports.ts";
import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import type { DayCell, MonitorRow } from "../reports/model-types";
import {
  axisTicks, countedShare, daysPerLine, daySegments, dayWords, downHeight, downTimeWords, groupByFolder, hourMarks, lastOutage, outageWords,
  monthBlocks, nextDay, outageTimes, partOfDay, ribbonSummary, runLabel, runsInFromBefore, shortDown, thinPaths, weekdayLead,
} from "../reports-ribbon.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

const cell = (state: DayCell["state"], index = 0, more: Partial<DayCell> = {}): DayCell =>
  ({ index, day: "2026-12-17", state, downMs: state === "x" ? 42 * MIN : 0, fresh: false, partial: false, ...more });
const cells = (states: string): DayCell[] => [...states].map((s, i) => cell(s as DayCell["state"], i));
const rowOf = (rows: MonitorRow[], id: string): MonitorRow => rows.find((r) => r.check.id === id)!;

test("a day with down time stands short, middle or full", () => {
  assert.deepEqual([1, 9.9 * MIN, 10 * MIN, 59 * MIN, HOUR, 24 * HOUR].map(downHeight), [1, 1, 2, 2, 3, 3]);
});

test("lines on a phone are even, and never leave one day alone", () => {
  assert.deepEqual([1, 7, 30, 31, 32, 45, 60, 62, 90].map(daysPerLine), [1, 7, 30, 31, 16, 23, 30, 31, 30]);
});

test("dates above the ribbon", () => {
  assert.deepEqual(axisTicks(7, 7), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(axisTicks(30, 7), [0, 5, 10, 15, 20, 25]);
  assert.deepEqual(axisTicks(30, 5), [0, 7, 14, 21]);
  assert.deepEqual(axisTicks(90, 7), [0, 14, 28, 42, 56, 70]);
  for (let n = 1; n <= 90; n++) {
    const ticks = axisTicks(n, 7);
    assert.ok(ticks.length >= 1 && ticks.length <= 7, `${n} days`);
  }
});

test("the longest run carries its length", () => {
  const best = (fromIndex: number, days: number) => ({ fromIndex, days, open: false });
  assert.deepEqual(runLabel(best(40, 14), 32, 30, 30), { line: 1, start: 9, end: 23 });
  assert.equal(runLabel(best(40, 3), 32, 30, 30), null); // too short to say
  assert.deepEqual(runLabel(best(95, 40), 90, 90, 30), { line: 1, start: 6, end: 31 }); // goes on in the next line
  assert.equal(runLabel(best(117, 40), 90, 90, 30), null); // three days before the line breaks: no room
  assert.deepEqual(runLabel(best(130, 20), 90, 90, 30), { line: 2, start: 11, end: 31 });
});

test("arrows, Home and End", () => {
  assert.equal(nextDay("ArrowLeft", 5, 30, 0), 4);
  assert.equal(nextDay("ArrowRight", 29, 30, 0), 29);
  assert.equal(nextDay("Home", 5, 30, 0), 0);
  assert.equal(nextDay("End", 5, 30, 0), 29);
  assert.equal(nextDay("ArrowDown", 5, 30, 7), 12);
  assert.equal(nextDay("ArrowUp", 5, 30, 7), 5);
  assert.equal(nextDay("ArrowDown", 5, 30, 0), null); // a ribbon leaves up and down to the page
  assert.equal(nextDay("Enter", 5, 30, 7), null);
});

test("months", () => {
  const { model } = oneMonitor({ days: 30 });
  assert.equal(monthBlocks(model.rows[0].cells).length, 1);
  const six = sixMonitors({ days: 90 }).model.rows[0].cells;
  const blocks = monthBlocks(six);
  assert.deepEqual(blocks.map((b) => b[0].day.slice(0, 7)), ["2026-10", "2026-11", "2026-12"]);
  assert.equal(blocks.flat().length, 90);
  assert.equal(weekdayLead("2026-12-28"), 0); // a Monday
  assert.equal(weekdayLead("2026-12-27"), 6);
});

test("words for a day", () => {
  assert.equal(dayWords(cell("x")), "Down for about 42 min");
  assert.equal(dayWords(cell("x", 0, { downMs: 1000 })), "Down for under 1 min");
  assert.equal(dayWords(cell("c", 0, { partial: true })), "No outage so far");
  assert.equal(dayWords(cell("o")), "No data");
  assert.equal(dayWords(cell("o", 0, { fresh: true })), "Not monitored yet");
  assert.equal(shortDown(95 * MIN), "1.6 h");
  assert.equal(shortDown(60 * MIN), "1 h");
  assert.equal(shortDown(59.8 * MIN), "1 h");
  assert.equal(shortDown(42 * MIN), "42 min");
  assert.equal(shortDown(24 * HOUR), "24 h");
});

test("the last column never calls an unmeasured monitor clean", () => {
  const { model } = oddMonitors();
  assert.deepEqual(downTimeWords(rowOf(model.rows, "blog")), { text: "Not measured", quiet: true });
  assert.deepEqual(downTimeWords(rowOf(model.rows, "partner")), { text: "Partly measured", quiet: true });
  assert.deepEqual(downTimeWords(rowOf(model.rows, "store")), { text: "about 55 min", quiet: false });
  const justBlocked = { ...rowOf(model.rows, "partner"), status: "clean" } as MonitorRow; // under 10% of a long period
  assert.equal(downTimeWords(justBlocked).text, "Partly measured");
  const store = rowOf(model.rows, "store");
  const carried: MonitorRow = { ...store, carried: { sinceMs: Date.UTC(2026, 10, 30, 20, 41), untilMs: null }, downAtLeast: true };
  assert.equal(downTimeWords(carried).text, "at least 55 min", "the same time the days show");
  assert.equal(outageWords(carried), "1 outage");
  assert.equal(outageWords(carried, "UTC"), "1 outage, began on 30 Nov");
  assert.equal(outageWords({ ...carried, outages: [...store.outages, ...store.outages], carried: { sinceMs: null, untilMs: null } }, "UTC"), "2 outages, the first began earlier");
  assert.equal(outageWords({ ...store, outages: [] }), null);
  assert.equal(downTimeWords({ ...store, downMs: 0, outages: [], uncounted: "down" }).text, "Not counted yet");
});

test("one line for a screen reader", () => {
  const { model } = sixMonitors();
  assert.equal(ribbonSummary(rowOf(model.rows, "shop")), "Shop, 30 days: 2 outages, down about 48 min. Arrow keys move between the days.");
  assert.equal(ribbonSummary(rowOf(model.rows, "mail")), "Mail server, 30 days: no outage, no data on 2 days. Arrow keys move between the days.");
});

test("a thin ribbon: one bar per run, and a shape per state", () => {
  const paths = Object.fromEntries(thinPaths(cells("ccmcxoobc"), 0.5).map((p) => [p.state, p.d]));
  assert.equal(paths.c, "M0 0H2v12H0zM3 0H4v12H3zM8 0H8.5v12H8z"); // half of today
  assert.equal(paths.m, "M2 0H3v3H2zM2 9H3v3H2z");
  assert.equal(paths.x, "M4.12 0H4.88v12H4.12z");
  assert.equal(paths.o.match(/M/g)?.length, 2); // days without data stay apart
  assert.equal(paths.b.match(/M/g)?.length, 2); // two lines
  assert.ok(!("c" in Object.fromEntries(thinPaths(cells("ooo"), 1).map((p) => [p.state, p.d])))); // no data is never green
});

test("quiet monitors by folder, in steps", () => {
  const { model } = fiftyMonitors();
  const all = groupByFolder(model.quiet, 1000);
  assert.deepEqual(all.map((g) => g.folder), ["Charities", "Clinics", "Restaurants", "Retail", "Trades"]);
  assert.equal(all.reduce((n, g) => n + g.rows.length, 0), model.quiet.length);
  const some = groupByFolder(model.quiet, 10);
  assert.equal(some.reduce((n, g) => n + g.rows.length, 0), 10);
  assert.equal(some[0].total, all[0].total);
  const loose = { ...model.quiet[0], check: { ...model.quiet[0].check, folder: null } };
  assert.equal(groupByFolder([loose, model.quiet[1]], 10)[1].folder, null);
  assert.deepEqual(groupByFolder(manyMonitors(300).model.quiet, 1000).map((g) => g.folder), [1, 2, 3, 4, 5, 6].map((n) => `Group ${n}`));
});

test("a run that began before the period has an open left end", () => {
  const { model, report } = sixMonitors({ days: 7 });
  assert.equal(runsInFromBefore(rowOf(model.rows, "shop"), model.period, report), true);
  const odd = oddMonitors({ days: 7 });
  assert.equal(runsInFromBefore(rowOf(odd.model.rows, "blog"), odd.model.period, odd.report), false); // no data at all
  assert.equal(runsInFromBefore(rowOf(odd.model.rows, "partner"), odd.model.period, odd.report), false); // blocked
  const all = oneMonitor({ days: 90 });
  assert.equal(runsInFromBefore(all.model.rows[0], all.model.period, all.report), false); // nothing loaded before
});

test("one day is cut out of the spans", () => {
  const { report, checks } = oddMonitors();
  const dayOf = (day: string): number => report.days.indexOf(day);
  const check = (id: string): Website => checks.find((c) => c.id === id)!;

  // Over midnight: cut to the day, but told in full.
  const [late] = daySegments(report, check("store"), dayOf("2026-12-12"));
  assert.equal(partOfDay(late, report, dayOf("2026-12-12")), "23:40 to 24:00");
  assert.equal(outageTimes(late, report, dayOf("2026-12-12")), "12 Dec, 23:40 to 13 Dec, 00:35, about 55 min");
  const [early] = daySegments(report, check("store"), dayOf("2026-12-13"));
  assert.equal(outageTimes(early, report, dayOf("2026-12-13")), "12 Dec, 23:40 to 13 Dec, 00:35, about 55 min");

  const today = report.days.length - 1;
  const now = daySegments(report, check("checkout"), today);
  assert.deepEqual(now.map((s) => s.state), ["d", "later"]);
  assert.equal(outageTimes(now[0], report, today), "Since 13:32, at least 38 min. Still down at 14:10");

  // Before it was added is not "no data".
  const first = daySegments(report, check("campaign"), dayOf("2026-12-26"));
  assert.deepEqual(first.map((s) => s.state), ["fresh"]);
  assert.equal(partOfDay(first[0], report, dayOf("2026-12-26")), "00:00 to 12:00");

  // No rows at all: the whole day is no data, today as far as it has come.
  assert.equal(partOfDay(daySegments(report, check("blog"), today - 1)[0], report, today - 1), "All day");
  assert.equal(partOfDay(daySegments(report, check("blog"), today)[0], report, today), "All day so far");
  assert.equal(Math.round(countedShare(report, today) * 100), 59);
  assert.equal(countedShare(report, today - 1), 1);
});

test("hour marks on the days the clocks change", () => {
  const share = (from: string, to: string, tz: string) => hourMarks(Date.parse(from), Date.parse(to), tz).map((m) => Math.round(m.share * 1000) / 1000);
  assert.deepEqual(share("2026-12-16T23:00Z", "2026-12-17T23:00Z", "Europe/Copenhagen"), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(share("2026-03-28T23:00Z", "2026-03-29T22:00Z", "Europe/Copenhagen"), [0, 5 / 23, 11 / 23, 17 / 23, 1].map((n) => Math.round(n * 1000) / 1000));
  assert.deepEqual(share("2026-10-24T22:00Z", "2026-10-25T23:00Z", "Europe/Copenhagen"), [0, 7 / 25, 13 / 25, 19 / 25, 1].map((n) => Math.round(n * 1000) / 1000));
});

test("the last outage may be from before the period", () => {
  const { model, report } = oneMonitor({ days: 7 });
  const [row] = model.rows;
  assert.deepEqual(lastOutage(row, model.period, report), { startMs: Date.UTC(2026, 10, 18, 6, 40), label: "Last outage", text: "18 Nov, about 15 min" });
  assert.equal(lastOutage(row, model.period, { ...report, checks: {} }).text, "None seen in the last 60 days");
  const failed = lastOutage({ ...row, uncounted: "failed" }, model.period, report);
  assert.deepEqual(failed, { ...lastOutage(row, model.period, report), label: "Last outage up to 14:10" });
  assert.equal(lastOutage({ ...row, uncounted: "down" }, model.period, report).text, "Down now, not counted yet");
});

/** The report of a chosen range that ended with 17 December: every span is cut there. */
function endedEarly(report: AccountReport, id: string, fromMs: number): AccountReport {
  const index = report.days.indexOf("2026-12-17");
  const end = report.dayStartsMs[index + 1];
  return {
    ...report, days: report.days.slice(0, index + 1), dayStartsMs: report.dayStartsMs.slice(0, index + 2),
    checks: { [id]: { spans: [["d", fromMs - report.historyStartMs, end - report.historyStartMs]] } },
  };
}

test("an outage cut by the end of a range never gets a final length", () => {
  const { report, model, checks } = sixMonitors();
  const startMs = Date.UTC(2026, 11, 17, 20, 0);
  const cut = endedEarly(report, "shop", startMs);
  const index = cut.days.length - 1;
  const shop = checks.find((c) => c.id === "shop")!;
  const endMs = cut.dayStartsMs[index + 1];
  const row: MonitorRow = { ...rowOf(model.rows, "shop"), downMs: endMs - startMs, downAtLeast: true, outages: [{ id: "x", checkId: "shop", startMs, endMs, ongoing: false }] };
  assert.equal(downTimeWords(row).text, "at least 4 h");
  assert.match(ribbonSummary(row), /down at least 4 h/);
  assert.equal(lastOutage(row, { ...model.period, to: index + 1, toMs: endMs }, cut).text, "17 Dec, at least 4 h");
  assert.equal(outageTimes(daySegments(cut, shop, index)[0], cut, index), "Since 20:00, at least 4 h");
});

test("an outage that was on before the first loaded day has no length either", () => {
  const { model, report, checks } = sixMonitors();
  const shop = checks.find((c) => c.id === "shop")!;
  const early: AccountReport = { ...report, checks: { shop: { spans: [["d", 0, 2 * HOUR]] } } };
  assert.equal(outageTimes(daySegments(early, shop, 0)[0], early, 0), "Until 02:00. It began before the first day we have");
  assert.equal(lastOutage(rowOf(model.rows, "shop"), model.period, early).text, "Began before 31 Oct");
});
