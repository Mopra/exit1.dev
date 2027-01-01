import test from "node:test";
import assert from "node:assert/strict";
import type { DayCell } from "../reports/model-types";
import { dayCells } from "../reports/days.ts";
import { bestStreak, currentStreak } from "../reports/streak.ts";
import { type AbsoluteSpan, addDays, DAY, HOUR, makeReport, MIN, model, utc } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:10");

function cellOn(day: string, spans: AbsoluteSpan[] | null, o: { born?: number; through?: number; timeZone?: string } = {}): DayCell {
  const report = makeReport({ through: o.through ?? THROUGH, loaded: 40, timeZone: o.timeZone, spans: { a: spans } });
  return dayCells(report, "a", o.born ?? 0).find((c) => c.day === day)!;
}
const on = (state: AbsoluteSpan[0], from: string, ms: number): AbsoluteSpan => [state, utc(from), utc(from) + ms];

test("one day: down wins, then blocked, no data and maintenance, else clean", () => {
  const d = "2026-12-10";
  assert.equal(cellOn(d, []).state, "c");
  assert.deepEqual([cellOn(d, [on("d", `${d} 03:00`, 1000)]).state, cellOn(d, [on("d", `${d} 03:00`, 1000)]).downMs], ["x", 1000]);
  assert.equal(cellOn(d, [on("b", d, 12 * HOUR)]).state, "b");
  assert.equal(cellOn(d, [on("b", d, 12 * HOUR - 1)]).state, "c");
  assert.equal(cellOn(d, [on("n", d, 12 * HOUR)]).state, "o");
  assert.equal(cellOn(d, [on("n", d, 12 * HOUR - 1)]).state, "c");
  assert.equal(cellOn(d, [on("b", d, 12 * HOUR), on("n", `${d} 12:00`, 12 * HOUR)]).state, "b");
  assert.equal(cellOn(d, [on("m", `${d} 20:00`, MIN)]).state, "m");
  assert.equal(cellOn(d, [on("m", d, 11 * HOUR), on("n", `${d} 11:00`, 13 * HOUR)]).state, "o");
  assert.equal(cellOn(d, [on("b", d, 20 * HOUR), on("d", `${d} 21:00`, MIN)]).state, "x");
  assert.deepEqual([cellOn(d, null).state, cellOn(d, null).fresh], ["o", false]);
});

test("an outage over midnight colours both days with its own part", () => {
  const span = on("d", "2026-12-10 23:30", 90 * MIN);
  assert.equal(cellOn("2026-12-10", [span]).downMs, 30 * MIN);
  assert.equal(cellOn("2026-12-11", [span]).downMs, 60 * MIN);
  assert.equal(cellOn("2026-12-12", [span]).state, "c");
});

test("today at 02:00 is judged by two hours", () => {
  const through = utc("2026-12-31 02:00");
  const hour = cellOn("2026-12-31", [on("b", "2026-12-31 01:00", HOUR)], { through });
  assert.deepEqual([hour.state, hour.partial], ["b", true]);
  assert.equal(cellOn("2026-12-31", [on("b", "2026-12-31 01:30", HOUR)], { through }).state, "c");
  assert.equal(cellOn("2026-12-30", [], { through }).partial, false);
});

test("half of a 23 hour day is 11 and a half hours", () => {
  const o = { through: utc("2026-04-10 12:00"), timeZone: "Europe/Copenhagen" };
  const start = "2026-03-28 23:00";
  assert.equal(cellOn("2026-03-29", [on("b", start, 11.5 * HOUR)], o).state, "b");
  assert.equal(cellOn("2026-03-29", [on("b", start, 11.5 * HOUR - 1)], o).state, "c");
});

test("the day of creation counts from creation, days before it are fresh", () => {
  const born = utc("2026-12-10 12:00");
  const before: AbsoluteSpan = ["n", 0, born];
  assert.deepEqual([cellOn("2026-12-10", [before], { born }).state, cellOn("2026-12-10", [before], { born }).fresh], ["c", false]);
  assert.deepEqual([cellOn("2026-12-09", [before], { born }).state, cellOn("2026-12-09", [before], { born }).fresh], ["o", true]);
  assert.equal(cellOn("2026-12-10", [before, on("b", "2026-12-10 12:00", 6 * HOUR)], { born }).state, "b");
  assert.equal(cellOn("2026-12-31", [], { born: THROUGH + HOUR }).fresh, true);
});

test("down time from before createdAt is not lost", () => {
  const [row] = model({ through: THROUGH, spans: { a: [on("d", "2026-12-10 03:00", HOUR)] }, more: { a: { createdAt: utc("2026-12-20") } } }).rows;
  assert.equal(row.downMs, HOUR);
  assert.equal(row.cells.reduce((s, c) => s + c.downMs, 0), HOUR);
});

// ------------------------------------------------------------------ outages, clean, status

const one = (spans: AbsoluteSpan[] | null, more = {}) => model({ through: THROUGH, spans: { a: spans }, more: { a: more } }).rows[0];

test("an outage is counted where it began, and its down time where it was down", () => {
  const first = utc("2026-12-02");
  const inside = one([["d", first, first + 2 * HOUR]]);
  assert.deepEqual([inside.outages.length, inside.downMs, inside.outages[0].id], [1, 2 * HOUR, `a:${first}`]);
  const early = one([["d", first - 1, first + 2 * HOUR]]);
  assert.deepEqual([early.outages.length, early.downMs, early.status, early.cells[0].state], [0, 2 * HOUR, "down", "x"]);
  assert.equal(early.previousDownMs, 0, "the days before are cut at 14:10 on their last day");
  const counted = one([["d", utc("2026-12-01 14:09"), first + 2 * HOUR]]);
  assert.equal(counted.previousDownMs, MIN, "only the minute before the cut");
  const late = model({ through: THROUGH, spans: { a: [["d", utc("2026-12-10 23:00"), utc("2026-12-11 02:00")]] }, period: { from: "2026-12-04", to: "2026-12-10" } });
  assert.deepEqual([late.rows[0].downMs, late.rows[0].downAtLeast], [HOUR, true], "the two hours after midnight are not in the period");
});

test("ongoing means it runs to the end of the data", () => {
  assert.equal(one([["d", THROUGH - HOUR, THROUGH]]).outages[0].ongoing, true);
  assert.equal(one([["d", THROUGH - HOUR, THROUGH - 1]]).outages[0].ongoing, false);
});

test("an outage cut by the start of the history colours, but is not counted", () => {
  const r = model({ through: THROUGH, loaded: 10, spans: { a: [["d", 0, utc("2026-12-22 03:00")]] } });
  assert.deepEqual([r.rows[0].outages.length, r.rows[0].status, r.events.length, r.rows[0].cells[0].state], [0, "down", 0, "x"]);
});

test("clean: 90.0% measured is enough, 89.9% is not", () => {
  const lived = THROUGH - utc("2026-12-02");
  const gap = (share: number): AbsoluteSpan => ["b", utc("2026-12-05"), utc("2026-12-05") + lived * share];
  assert.equal(one([gap(0.1)]).status, "clean");
  assert.equal(one([gap(0.101)]).status, "unmeasured");
  const half = lived * 0.05;
  assert.equal(one([["b", utc("2026-12-05"), utc("2026-12-05") + half], ["n", utc("2026-12-12"), utc("2026-12-12") + half + 9]]).status, "unmeasured");
  assert.equal(one([["m", utc("2026-12-02"), THROUGH]]).status, "clean", "only maintenance");
  assert.equal(one([["n", utc("2026-12-20"), THROUGH]], { disabled: true }).status, "unmeasured", "paused");
  assert.equal(one(null).status, "unmeasured");
});

test("clean is judged from creation, and not at all in the first 24 hours", () => {
  const born = (ms: number, gone = 0) => one([["n", 0, ms], ["b", ms, ms + gone]], { createdAt: ms }).status;
  assert.equal(born(THROUGH - DAY), "clean");
  assert.equal(born(THROUGH - DAY + 1), "new");
  assert.equal(born(THROUGH - 10 * DAY, DAY), "clean");
  assert.equal(born(THROUGH - 10 * DAY, DAY + 1), "unmeasured");
  assert.equal(one([["d", THROUGH - HOUR, THROUGH - 30 * MIN]], { createdAt: THROUGH - 2 * HOUR }).status, "down");
});

// ------------------------------------------------------------------ streaks

/** One letter per day, the last one is today. */
const week = (states: string, from = 0): DayCell[] => [...states].map((s, i) => ({
  index: from + i, day: addDays("2026-12-01", i), state: s as DayCell["state"], downMs: 0, fresh: false, partial: i === states.length - 1,
}));

test("current streak: whole days only, ended by an outage today", () => {
  assert.deepEqual(currentStreak(week("xccmc"), true), { days: 3, fromIndex: 1, open: false });
  assert.equal(currentStreak(week("xcccx"), true).days, 0);
  assert.equal(currentStreak(week("xcccc"), true, true).days, 0, "down since the last count");
  assert.equal(currentStreak(week("xccco"), true).days, 3, "today has no data yet");
  assert.equal(currentStreak(week("ccbcc"), true).days, 1);
  assert.equal(currentStreak(week("ccocc"), true).days, 1);
  assert.equal(currentStreak(week("cccxc"), true).days, 0);
  assert.equal(currentStreak([], true).days, 0);
});

test("a run from the first loaded day is open, unless the monitor began there", () => {
  assert.deepEqual(currentStreak(week("ccccc"), true), { days: 4, fromIndex: 0, open: true });
  assert.deepEqual(currentStreak(week("ccccc"), false), { days: 4, fromIndex: 0, open: false });
  assert.deepEqual(bestStreak(week("ccccc"), true), { days: 4, fromIndex: 0, open: true });
  assert.equal(bestStreak(week("ccccc", 7), true).open, false, "the period begins later than the history");
});

test("best streak: the longest inside the period, the first of two equal ones", () => {
  assert.deepEqual(bestStreak(week("ccxccxc", 10), true), { days: 2, fromIndex: 10, open: false });
  assert.deepEqual(bestStreak(week("cxmccbc", 10), true), { days: 3, fromIndex: 12, open: false });
  assert.deepEqual(bestStreak(week("xxx", 10), true), { days: 0, fromIndex: 10, open: false });
});

test("in the model: best stays inside the period, current looks back further", () => {
  const [r] = model({ through: THROUGH, spans: { a: [] }, period: { days: 7 } }).rows;
  assert.deepEqual(r.best, { days: 6, fromIndex: 55, open: false });
  assert.deepEqual(r.current, { days: 61, fromIndex: 0, open: true });
  const born = utc("2026-12-20 09:00");
  const young = one([["n", 0, born]], { createdAt: born });
  assert.deepEqual([young.current.days, young.current.open], [11, false]);
  const atStart = model({ through: THROUGH, loaded: 12, spans: { a: [["n", 0, born]] }, more: { a: { createdAt: born } } }).rows[0];
  assert.deepEqual(atStart.current, { days: 11, fromIndex: 0, open: false });
});
