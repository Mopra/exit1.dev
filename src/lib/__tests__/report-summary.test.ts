import test from "node:test";
import assert from "node:assert/strict";
import { oneMonitor, sixMonitors } from "../reports/__fixtures__/reports.ts";
import { countedUpTo, formatDayRange, periodDates, reportSummary, uptimeLines } from "../report-summary.ts";
import { dataStartsText } from "../report-notes.ts";
import { makeReport, model as makeModel, utc } from "./reports-kit.ts";

test("date ranges", () => {
  assert.equal(formatDayRange("2026-12-02", "2026-12-31"), "2 Dec to 31 Dec 2026");
  assert.equal(formatDayRange("2026-12-20", "2027-01-02"), "20 Dec 2026 to 2 Jan 2027");
  assert.equal(formatDayRange("2026-12-02", "2026-12-02"), "2 Dec 2026");
});

test("the summary is the headline, the lines below it, what is worth knowing and the dates", () => {
  const { model, report } = sixMonitors();
  const lines = reportSummary(model, report, { days: 30 }).split("\n");
  assert.equal(lines[0], model.headline.map((p) => p.text).join(""));
  assert.equal(lines.at(-1), periodDates(model, report, { days: 30 }));
  assert.deepEqual(lines.slice(2, -1), [...model.worthKnowing.map((w) => `* ${w.text}`), ...uptimeLines(model)]);
  assert.doesNotMatch(lines.join("\n"), /[<>–—]/);
});

test("nothing empty in the summary", () => {
  const { model, report } = oneMonitor();
  assert.ok(reportSummary({ ...model, sub: [] }, report, { days: 30 }).split("\n").every(Boolean));
});

test("counted up to", () => {
  const through = Date.UTC(2026, 11, 31, 14, 10);
  assert.equal(countedUpTo(through, through + 3_600_000, "UTC"), "14:10 today");
  assert.equal(countedUpTo(through, through + 20 * 3_600_000, "UTC"), "31 Dec, 14:10");
  assert.equal(countedUpTo(through, through + 3_600_000, "Asia/Kolkata"), "19:40 today");
});

test("the dates asked for stay, also when the monitors are younger", () => {
  const spans = { a: [["n", utc("2026-12-01"), utc("2026-12-12 09:00")], ["u", utc("2026-12-12 09:00"), utc("2026-12-31 14:00")]] } as never;
  const o = { through: utc("2026-12-31 14:00"), loaded: 62, spans, more: { a: { createdAt: utc("2026-12-12 09:00") } } };
  const report = makeReport(o);
  const thirty = makeModel(o);
  assert.equal(periodDates(thirty, report, { days: 30 }), "2 Dec to 31 Dec 2026");
  assert.equal(dataStartsText(thirty, report, { days: 30 }), "Data starts 12 Dec.");
  assert.equal(dataStartsText(makeModel({ ...o, period: { days: 7 } }), report, { days: 7 }), null);
  assert.ok(reportSummary(thirty, report, { days: 30 }).endsWith("2 Dec to 31 Dec 2026. Data starts 12 Dec."));
});

test("own dates from before the first monitor, in an earlier year", () => {
  const asked = { from: "2023-12-20", to: "2024-01-10" };
  const born = utc("2024-01-10 08:00");
  const o = { through: utc("2026-12-31 14:00"), loaded: 62, endDay: asked.to, period: asked, more: { a: { createdAt: born } }, spans: { a: [["n", utc("2023-11-01"), born]] } as never };
  const report = makeReport(o);
  assert.equal(periodDates(makeModel(o), report, asked), "20 Dec 2023 to 10 Jan 2024");
  assert.equal(dataStartsText(makeModel(o), report, asked), "Data starts 10 Jan 2024.");
});
