import test from "node:test";
import assert from "node:assert/strict";
import {
  dayKeyAt, formatAbout, formatCount, formatDate, formatDateTime, formatDay, formatDayLong, formatDuration, formatResponseTime, formatTime,
  joinNames, monthName, weekdayShort,
} from "../reports/format.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

test("durations: minutes, whole hours, both, and days from 48 hours", () => {
  const cases: [number, string][] = [
    [0, "0 min"], [1, "under 1 min"], [59_999, "under 1 min"], [MIN, "1 min"], [59 * MIN, "59 min"], [59 * MIN + 29_999, "59 min"],
    [59 * MIN + 30_000, "1 h"], [HOUR, "1 h"], [65 * MIN, "1 h 5 min"], [47 * HOUR + 59 * MIN, "47 h 59 min"],
    [48 * HOUR, "2 days"], [123 * HOUR, "5 days 3 h"], [71 * HOUR + 40 * MIN, "3 days"],
  ];
  for (const [ms, text] of cases) assert.equal(formatDuration(ms), text, String(ms));
});

test("about: left out under a minute", () => {
  assert.equal(formatAbout(15 * MIN), "about 15 min");
  assert.equal(formatAbout(20_000), "under 1 min");
});

test("response times switch to seconds at 1,000 after rounding", () => {
  assert.equal(formatResponseTime(995), "995 ms");
  assert.equal(formatResponseTime(999.4), "999 ms");
  assert.equal(formatResponseTime(999.6), "1.0 s");
  assert.equal(formatResponseTime(1580), "1.6 s");
});

test("counts", () => {
  assert.equal(formatCount(1, "outage"), "1 outage");
  assert.equal(formatCount(0, "outage"), "0 outages");
  assert.equal(formatCount(1000, "monitor"), "1,000 monitors");
});

test("name lists, short and cut", () => {
  assert.equal(joinNames([]), "");
  assert.equal(joinNames(["A"]), "A");
  assert.equal(joinNames(["A", "B"]), "A and B");
  assert.equal(joinNames(["A", "B", "C"], 3), "A, B and C");
  assert.equal(joinNames(["A", "B", "C", "D", "E", "F", "G"], 3), "A, B, C and 4 more");
});

test("dates and times follow the zone, also over midnight, summer time and half hours", () => {
  const late = Date.UTC(2026, 11, 17, 23, 30);
  assert.equal(formatDateTime(late, "UTC"), "17 Dec, 23:30");
  assert.equal(formatDateTime(late, "Europe/Copenhagen"), "18 Dec, 00:30");
  assert.equal(dayKeyAt(late, "Europe/Copenhagen"), "2026-12-18");
  assert.equal(formatTime(Date.UTC(2026, 6, 1, 12), "Europe/Copenhagen"), "14:00");
  assert.equal(formatTime(Date.UTC(2026, 6, 1, 18, 30), "Asia/Kolkata"), "00:00");
  assert.equal(formatDate(Date.UTC(2026, 11, 31, 12), "Pacific/Auckland"), "1 Jan");
  assert.equal(formatTime(late, "Not/AZone"), "23:30");
});

test("calendar days need no zone", () => {
  assert.equal(formatDay("2026-12-07"), "7 Dec");
  assert.equal(formatDayLong("2026-12-17"), "Thursday 17 December");
  assert.equal(monthName("2026-05-01"), "May");
  assert.equal(weekdayShort("2027-01-01"), "Fri");
});
