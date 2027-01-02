import assert from "node:assert/strict";
import { test } from "node:test";

import { oneMonitor } from "../reports/__fixtures__/reports.ts";
import {
  chosenUnit, dayFit, daysBefore, defaultUnit, downStep, frameDays, gridGaps, gridSpan, hourCells, hourFit, hourTitle, hourWords, monthMarks, weekPlaces,
  DAY_COLUMNS, DAY_FIT, GRID_DAYS, HOUR_FIT, SUMMARY_GAP, SUMMARY_WIDTH,
} from "../reports/day-grid.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

test("the grid opens on hours up to 14 chosen days, and the reader's own choice wins", () => {
  assert.deepEqual([1, 7, 14, 15, 30, 60, 90].map(defaultUnit), ["hour", "hour", "hour", "day", "day", "day", "day"]);
  assert.equal(defaultUnit(0), "day");
  assert.equal(chosenUnit("hour", 90), "hour");
  assert.equal(chosenUnit("day", 7), "day");
  assert.equal(chosenUnit(null, 7), "hour");
  assert.equal(chosenUnit("weeks", 30), "day"); // not ours: ignored
});

test("the grid covers the last 90 loaded days, whatever period is chosen", () => {
  const DAY = 86_400_000;
  const history = (total: number, planDays = 365) => ({
    days: Array.from({ length: total }, (_, i) => String(i)), dayStartsMs: Array.from({ length: total + 1 }, (_, i) => i * DAY), planDays,
  });
  const last = (n: number, total: number) => ({ n, from: total - n, to: total });
  const old = -1;
  for (const n of [7, 30, 60, 90]) assert.deepEqual(gridSpan(history(181), last(n, 181), old), { from: 181 - GRID_DAYS, to: 181 });
  // Less is loaded, or the plan keeps less: all there is.
  assert.deepEqual(gridSpan(history(62), last(30, 62), old), { from: 0, to: 62 });
  assert.deepEqual(gridSpan(history(181, 60), last(30, 181), old), { from: 121, to: 181 });
  // Chosen days from before the last 90: the window moves back and still holds them.
  assert.deepEqual(gridSpan(history(181), { n: 20, from: 40, to: 60 }, old), { from: 40, to: 130 });
  assert.deepEqual(gridSpan(history(181), { n: 90, from: 0, to: 90 }, old), { from: 0, to: 90 });
  // A monitor of 10 days: nothing from before it. The chosen days stay, as the page cut them.
  assert.deepEqual(gridSpan(history(181), last(7, 181), 171 * DAY + 5), { from: 171, to: 181 });
  assert.deepEqual(gridSpan(history(181), last(7, 181), 178 * DAY), { from: 174, to: 181 });
  // Nothing of the chosen days is counted: still the last 90.
  assert.deepEqual(gridSpan(history(181), { n: 0, from: 181, to: 181 }, old), { from: 91, to: 181 });
});

test("the day view frames 26 weeks and takes all the history that is loaded", () => {
  const DAY = 86_400_000;
  const history = (total: number, planDays = 365) => ({
    days: Array.from({ length: total }, (_, i) => String(i)), dayStartsMs: Array.from({ length: total + 1 }, (_, i) => i * DAY), historyStartMs: 0, planDays,
  });
  const old = -1000 * DAY;
  // 2 January 2027 is a Saturday: 25 whole weeks and six days.
  assert.equal(frameDays("2027-01-02", DAY_COLUMNS), 181);
  assert.equal(frameDays("2027-01-04", DAY_COLUMNS), 176); // a Monday
  assert.equal(frameDays("2027-01-03", DAY_COLUMNS), 182); // a Sunday
  const last30 = { n: 30, from: 151, to: 181 };
  // Pro, 181 days loaded: all of them, and nothing to fill.
  assert.deepEqual(gridSpan(history(181), last30, old, 181), { from: 0, to: 181 });
  assert.deepEqual(gridGaps(history(181), 0, 181, old, 181), []);
  // A Monday: the frame is five days shorter than the history.
  assert.deepEqual(gridSpan(history(181), last30, old, 176), { from: 5, to: 181 });
  // Free keeps 60 days: the weeks before are not kept on the plan.
  const free = history(60, 60);
  assert.deepEqual(gridSpan(free, { n: 30, from: 30, to: 60 }, old, 181), { from: 0, to: 60 });
  const notKept = gridGaps(free, 0, 60, old, 181);
  assert.equal(notKept.length, 121);
  assert.ok(notKept.every((g) => g === "plan"));
  // A monitor of ten days on Pro: the days before it are its own, loaded or not.
  const born = 171 * DAY + 5;
  assert.deepEqual(gridSpan(history(181), { n: 7, from: 174, to: 181 }, born, 181), { from: 171, to: 181 });
  const young = gridGaps(history(181), 171, 10, born, 181);
  assert.equal(young.length, 171);
  assert.ok(young.every((g) => g === "young"));
  // A monitor of 100 days on Free: first the days before it, then those the plan does not keep.
  const mixed = gridGaps(free, 0, 60, -40 * DAY, 181);
  assert.deepEqual([mixed.filter((g) => g === "young").length, mixed.filter((g) => g === "plan").length], [81, 40]);
  assert.equal(mixed.indexOf("plan"), 81);
  // Pro, while only the short history is loaded: empty, without a reason.
  assert.ok(gridGaps(history(62), 0, 62, old, 181).every((g) => g === null));
  assert.deepEqual(daysBefore("2027-01-01", 3), ["2026-12-29", "2026-12-30", "2026-12-31"]);
  assert.deepEqual(daysBefore("2027-01-01", 0), []);
});

test("the squares fill the card, and the summary stands beside them while they stay readable", () => {
  const besideRoom = (width: number) => width - SUMMARY_WIDTH - SUMMARY_GAP;
  // Wide: all 26 weeks, the squares stop growing at the cap.
  assert.deepEqual(dayFit(1700), { beside: true, columns: DAY_COLUMNS, square: DAY_FIT.cap });
  const mid = dayFit(1100);
  assert.deepEqual([mid.beside, mid.columns], [true, DAY_COLUMNS]);
  assert.ok(mid.square >= DAY_FIT.min && mid.square < DAY_FIT.cap);
  assert.ok(DAY_FIT.label + DAY_COLUMNS * (mid.square + DAY_FIT.gap) <= besideRoom(1100));
  // Narrower: the summary goes under the grid, which takes the whole width.
  const under = dayFit(700);
  assert.deepEqual([under.beside, under.columns], [false, DAY_COLUMNS]);
  assert.ok(under.square >= DAY_FIT.min);
  // A phone: the newest weeks that fit at 12px.
  const phone = dayFit(250);
  assert.deepEqual([phone.beside, phone.columns], [false, 14]);
  assert.ok(phone.square >= DAY_FIT.min);
  assert.deepEqual(dayFit(0), { beside: true, columns: DAY_COLUMNS, square: DAY_FIT.cap }); // not measured yet

  // Hours: 90 day columns beside the summary from 8px squares on.
  const wide = hourFit(90, 1370);
  assert.deepEqual([wide.beside, wide.columns], [true, 90]);
  assert.ok(wide.square >= HOUR_FIT.beside);
  const below = hourFit(90, 970);
  assert.deepEqual([below.beside, below.columns], [false, 90]);
  assert.ok(below.square >= HOUR_FIT.beside);
  const small = hourFit(90, 250);
  assert.deepEqual([small.beside, small.columns], [false, Math.floor((250 - HOUR_FIT.label) / (HOUR_FIT.min + HOUR_FIT.gap))]);
  assert.ok(small.square >= HOUR_FIT.min);
  // A young monitor: its few days are beside the summary at any width.
  assert.deepEqual(hourFit(10, 700), { beside: true, columns: 10, square: HOUR_FIT.cap });
  assert.equal(hourFit(90, 0).columns, 90);
});

test("the red has three steps, and an hour fills sooner than a day", () => {
  assert.deepEqual([1, 9 * MIN, 10 * MIN, 59 * MIN, HOUR].map((ms) => downStep(ms, "day")), [1, 1, 2, 2, 3]);
  assert.deepEqual([1, 4 * MIN, 5 * MIN, 29 * MIN, 30 * MIN, HOUR].map((ms) => downStep(ms, "hour")), [1, 1, 2, 2, 3, 3]);
});

test("days stand in weeks that start on Monday", () => {
  // 1 December 2026 is a Tuesday.
  const days = Array.from({ length: 31 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
  const { weeks, places } = weekPlaces(days);
  assert.equal(weeks, 5);
  assert.deepEqual(places[0], { column: 0, row: 1 });
  assert.deepEqual(places[6], { column: 1, row: 0 }); // Monday the 7th
  assert.deepEqual(places[30], { column: 4, row: 3 }); // Thursday the 31st
  assert.deepEqual(weekPlaces([]), { weeks: 0, places: [] });
});

test("a month is named where it starts, and labels never run into each other", () => {
  const range = (from: string, n: number): string[] =>
    Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
  const marksOf = (days: string[]) => monthMarks(days, weekPlaces(days).places).map((m) => `${m.column}:${m.day.slice(5)}`);
  assert.deepEqual(marksOf(range("2026-12-02", 30)), ["0:12-02"]);
  assert.deepEqual(marksOf(range("2026-10-03", 90)), ["0:10-03", "4:11-01", "9:12-01"]);
  // The period starts three days before a new month: only the new month is named.
  assert.deepEqual(marksOf(range("2026-11-28", 30)), ["1:12-01"]);
  // A column per day, and a label that needs five of them.
  const narrow = (days: string[]) => monthMarks(days, days.map((_, column) => ({ column })), 5).map((m) => `${m.column}:${m.day.slice(5)}`);
  assert.deepEqual(narrow(range("2026-10-05", 90)), ["0:10-05", "27:11-01", "57:12-01", "88:01-01"]);
  assert.deepEqual(narrow(range("2026-11-28", 30)), ["3:12-01"]);
});

test("the hours of a day add up to the day", () => {
  const { report, checks, model } = oneMonitor({ days: 30 });
  const [row] = model.rows;
  let down = 0;
  for (const cell of row.cells) {
    const hours = hourCells(report, checks[0], cell.index);
    assert.equal(hours[0].startMs, report.dayStartsMs[cell.index]);
    assert.equal(hours[hours.length - 1].endMs, report.dayStartsMs[cell.index + 1]);
    const ms = hours.reduce((sum, h) => sum + h.downMs, 0);
    assert.equal(ms, cell.downMs, cell.day);
    assert.equal(hours.some((h) => h.state === "x"), cell.state === "x", cell.day);
    down += ms;
  }
  assert.equal(down, row.downMs);
});

test("today: the running hour is partly counted, the rest is not counted yet", () => {
  const { report, checks, model } = oneMonitor({ days: 7 });
  const hours = hourCells(report, checks[0], model.period.to - 1);
  const running = hours.findIndex((h) => h.share > 0 && h.share < 1);
  assert.ok(running >= 0);
  assert.ok(hours.slice(0, running).every((h) => h.share === 1));
  assert.ok(hours.slice(running + 1).every((h) => h.state === "later" && h.share === 0));
  assert.equal(hourWords(hours[hours.length - 1]), "Not counted yet");
  assert.match(hourWords({ ...hours[running], state: "c" }), /so far$/);
});

test("an hour says its day and its times", () => {
  const { report, checks, model } = oneMonitor({ days: 7, timeZone: "UTC" });
  const index = model.period.from;
  const hours = hourCells(report, checks[0], index);
  assert.equal(hours.length, 24);
  const end = report.dayStartsMs[index + 1];
  assert.match(hourTitle(hours[14], report.days[index], end, "UTC"), /, 14:00 to 15:00$/);
  assert.match(hourTitle(hours[23], report.days[index], end, "UTC"), /, 23:00 to 24:00$/);
  assert.equal(hourWords({ startMs: 0, endMs: HOUR, state: "x", downMs: 12 * MIN, share: 1 }), "Down for about 12 min");
});
