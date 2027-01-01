import test from "node:test";
import assert from "node:assert/strict";
import { oneMonitor, sixMonitors } from "../reports/__fixtures__/reports.ts";
import { countedUpTo, formatDayRange, periodDates, reportSummary, uptimeLines } from "../report-summary.ts";

test("date ranges", () => {
  assert.equal(formatDayRange("2026-12-02", "2026-12-31"), "2 Dec to 31 Dec 2026");
  assert.equal(formatDayRange("2026-12-20", "2027-01-02"), "20 Dec 2026 to 2 Jan 2027");
  assert.equal(formatDayRange("2026-12-02", "2026-12-02"), "2 Dec 2026");
});

test("the summary is the headline, the lines below it, what is worth knowing and the dates", () => {
  const { model, report } = sixMonitors();
  const lines = reportSummary(model, report).split("\n");
  assert.equal(lines[0], model.headline.map((p) => p.text).join(""));
  assert.equal(lines.at(-1), periodDates(model, report));
  assert.deepEqual(lines.slice(2, -1), [...model.worthKnowing.map((w) => `* ${w.text}`), ...uptimeLines(model)]);
  assert.doesNotMatch(lines.join("\n"), /[<>–—]/);
});

test("nothing empty in the summary", () => {
  const { model, report } = oneMonitor();
  assert.ok(reportSummary({ ...model, sub: [] }, report).split("\n").every(Boolean));
});

test("counted up to", () => {
  const through = Date.UTC(2026, 11, 31, 14, 10);
  assert.equal(countedUpTo(through, through + 3_600_000, "UTC"), "14:10 today");
  assert.equal(countedUpTo(through, through + 20 * 3_600_000, "UTC"), "31 Dec, 14:10");
  assert.equal(countedUpTo(through, through + 3_600_000, "Asia/Kolkata"), "19:40 today");
});
