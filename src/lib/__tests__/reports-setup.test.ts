import test from "node:test";
import assert from "node:assert/strict";
import { manyMonitors } from "../reports/__fixtures__/reports.ts";
import { firstRows, troubledIn } from "../reports/setup.ts";
import { findInGroups, folderGroups } from "../scope-options.ts";
import { makeCheck, makeReport, utc, type AbsoluteSpan } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:00");
const down = (from: string, to: string): AbsoluteSpan => ["d", utc(from), utc(to)];
const ids = (list: { id: string }[]) => list.map((c) => c.id);

test("monitors that were down in the range come first, the latest at the top", () => {
  const spans = {
    fine: [], unknown: null, old: [down("2026-11-10 08:00", "2026-11-10 09:00")],
    early: [down("2026-12-05 08:00", "2026-12-05 09:00")], now: [down("2026-12-31 13:00", "2026-12-31 14:00")],
    runsIn: [down("2026-12-01 20:00", "2026-12-02 03:00")], blocked: [["b", utc("2026-12-20"), THROUGH] as AbsoluteSpan],
  };
  const report = makeReport({ through: THROUGH, spans });
  const checks = Object.keys(spans).map((id) => makeCheck(id));
  assert.deepEqual(ids(troubledIn(report, checks, { days: 30 })), ["now", "early", "runsIn"]);
  assert.deepEqual(ids(troubledIn(report, checks, { days: 7 })), ["now"]);
  assert.deepEqual(troubledIn(report, checks, { from: "2020-01-01", to: "2020-01-02" }), []);
  assert.deepEqual(ids(troubledIn(report, [makeCheck("fine")], { days: 30 })), [], "a monitor that is gone is not listed");
});

test("never more than five, also in a large account", () => {
  const { report, checks } = manyMonitors(700);
  assert.equal(troubledIn(report, checks, { days: 30 }).length, 5);
});

test("a long list starts with its first rows, and search still covers all of it", () => {
  const checks = Array.from({ length: 700 }, (_, i) => makeCheck(`m${i}`, { folder: i < 100 ? "A" : i < 101 ? "B" : null }));
  const groups = folderGroups(checks);
  const shape = (rows: number) => {
    const part = firstRows(groups, rows);
    return [part.groups.map((g) => g.checks.length), part.more];
  };
  assert.deepEqual(shape(50), [[49], true]);
  assert.deepEqual(shape(101), [[100], true]);
  assert.deepEqual(shape(120), [[100, 1, 16], true]);
  assert.deepEqual(shape(703), [[100, 1, 599], false]);
  assert.equal(firstRows(groups, 50).groups[0].count, 100, "the folder still says how many it has");
  assert.deepEqual(firstRows(findInGroups(groups, "m699"), 120).groups.map((g) => ids(g.checks)), [["m699"]]);
});
