import test from "node:test";
import assert from "node:assert/strict";
import { hardToReach, heldIn, heldItem, heldLine, heldOf, heldOnDay, type HeldAlarm } from "../reports/held.ts";
import { reportFixtures } from "../reports/__fixtures__/reports.ts";
import { DAY, HOUR, makeCheck, makeReport, model, utc } from "./reports-kit.ts";

const through = utc("2026-12-31 14:10");
const spans = { a: [], b: [] };

test("counted by the moment it began, inside the period", () => {
  const report = { ...makeReport({ through, spans }), factsThroughMs: through };
  const last30 = { fromMs: report.dayStartsMs[32], toMs: through };
  const from = last30.fromMs - report.historyStartMs;
  report.checks.a.held = [-HOUR, 0, from - 1, from, from, from + DAY];
  report.checks.b.held = [from + 2 * DAY, through - report.historyStartMs];
  const checks = [makeCheck("a", { name: "" }), makeCheck("b"), makeCheck("gone")];
  const held = heldIn(report, checks, last30);
  assert.deepEqual(held.map((h) => [h.checkId, h.atMs - last30.fromMs]), [["b", 2 * DAY], ["a", DAY], ["a", 0]], "newest first, no double, nothing before or after");
  assert.equal(held[1].name, "https://a.example");
  assert.deepEqual(heldIn(report, checks, { fromMs: report.historyStartMs - DAY, toMs: last30.fromMs - 1 }).map((h) => h.atMs - report.historyStartMs), [0], "one that began before the report is left out");
  const cell = model({ through, spans }).rows[0].cells[1];
  assert.equal(heldOnDay(held, "a", cell, report).length, 1);
  assert.equal(heldOnDay(held, "b", cell, report).length, 0);
});

test("no data is not the same as none: no text at all", () => {
  const report = makeReport({ through, spans });
  report.checks.a.held = [DAY];
  assert.deepEqual(heldIn(report, [makeCheck("a")], { fromMs: 0, toMs: through }), [], "the job never ran");
  assert.equal(heldItem(0), undefined);
  assert.equal(heldLine([], 30), null);
});

const list = (n: number, id = "a"): HeldAlarm[] => Array.from({ length: n }, (_, i) => ({ checkId: id, name: id.toUpperCase(), atMs: i }));

test("many on one monitor is a pattern", () => {
  const hard = "It may be hard to reach from one region.";
  assert.equal(hardToReach(list(9), 30, false), null);
  assert.equal(hardToReach(list(10), 30, true), hard);
  assert.equal(hardToReach(list(29), 90, true), null, "one every third day at least");
  assert.equal(hardToReach([...list(200), ...list(5, "b")], 30, false), `A had 200 of them. ${hard}`);
  assert.equal(hardToReach([...list(12), ...list(10, "b")], 30, false), "2 monitors had 10 or more each. They may be hard to reach from one region.");
  const line = heldLine(list(214), 30)!;
  assert.equal(line.link + line.rest, `214 alarms held back. Each time one region saw a failure and the second got a good answer, so no alert was sent. A had all of them. ${hard}`);
});

test("the texts, for one and for more", () => {
  assert.equal(heldItem(1)?.text, "1 alarm held back. The second region got a good answer, so no alert was sent.");
  assert.equal(heldItem(3)?.text, "3 alarms held back. The second region got a good answer, so no alert was sent.");
  assert.deepEqual([heldItem(3)?.icon, heldItem(3)?.tone], ["bell-off", "muted"], "no green shield");
  const line = (n: number): string => `${heldLine(list(n), 90)!.link}${heldLine(list(n), 90)!.rest}`;
  assert.equal(line(1), "1 alarm held back. One region saw a failure and the second got a good answer, so no alert was sent.");
  assert.equal(line(4), "4 alarms held back. Each time one region saw a failure and the second got a good answer, so no alert was sent.");
  const { sixR2: f } = reportFixtures;
  assert.equal(heldOf(f.model, f.report).length, 4);
});
