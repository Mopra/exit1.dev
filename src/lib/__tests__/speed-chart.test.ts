import test from "node:test";
import assert from "node:assert/strict";
import type { SpeedChange, SpeedDay } from "../reports/speed";
import { fiftyMonitors, manyMonitors, sixMonitors } from "../reports/__fixtures__/reports.ts";
import { speedList } from "../reports/speed.ts";
import { measuredRuns, placeAt, speedChart, speedDayLabel, speedWords } from "../speed-chart.ts";

const DAY = 86_400_000;
const NONE: SpeedChange = { kind: "none" };
const starts = Array.from({ length: 200 }, (_, i) => i * DAY);
/** Each entry is the typical time; the slow one is twice that. Null is a day without a value. */
const days = (...values: (number | null)[]): SpeedDay[] =>
  values.map((v, i) => ({ index: i, day: `2026-12-${String(i + 1).padStart(2, "0")}`, typicalMs: v, slowMs: v === null ? null : v * 2 }));
const chart = (d: SpeedDay[], change: SpeedChange = NONE, width = 600) => speedChart(d, change, starts, width, 228)!;
const moves = (path: string): number => path.match(/M/g)?.length ?? 0;
const ys = (path: string): number[] => [...path.matchAll(/[ML][\d.-]+ ([\d.-]+)/g)].map((m) => Number(m[1]));

test("a day without a value is a hole, and never touches the floor", () => {
  const c = chart(days(100, 110, null, null, 120, 130));
  assert.equal(moves(c.typical), 2);
  assert.equal(moves(c.slow), 2);
  assert.equal(moves(c.area), 2);
  for (const y of [...ys(c.typical), ...ys(c.slow), ...ys(c.area)]) assert.ok(y < c.bottom);
  assert.deepEqual(measuredRuns(days(null, 1, 2, null, 3), (d) => d.typicalMs !== null), [[1, 2], [4]]);
});

test("one measured day between holes is a dot", () => {
  const c = chart(days(100, 110, null, 120, null, 130, 140));
  assert.equal(c.lone.typical.length, 1);
  assert.equal(c.lone.slow.length, 1);
  assert.equal(c.lone.typical[0].x, c.xOf(3));
});

test("a typical time without a slow one draws its own line only", () => {
  const d = days(100, 110, 120, 130);
  d[1].slowMs = d[2].slowMs = null;
  const c = chart(d);
  assert.equal(moves(c.typical), 1);
  assert.equal(c.slow, "");
  assert.equal(c.lone.slow.length, 2);
  assert.equal(c.area, "");
  d[3].slowMs = null;
  assert.deepEqual(chart(d).ends.map((e) => e.name), ["Typical"]);
});

test("nothing measured, or no room: no chart", () => {
  assert.equal(speedChart(days(null, null), NONE, starts, 600, 228), null);
  assert.equal(speedChart(days(1, 2), NONE, starts, 0, 228), null);
});

test("the scale is round, starts at 0 and holds the highest value", () => {
  for (const most of [1, 3, 38, 430, 995, 1480, 9000, 61_000, 900_000]) {
    const c = chart(days(most / 4, most / 2));
    assert.equal(c.grid[0].label, "0 ms");
    assert.ok(c.grid.length >= 2 && c.grid.length <= 6, `${most}: ${c.grid.length}`);
    assert.ok(c.yOf(most) >= c.top - 0.01, String(most));
  }
  assert.deepEqual(chart(days(200, 700)).grid.map((g) => g.label), ["0 ms", "500 ms", "1 s", "1.5 s"]);
});

test("close names are pushed apart", () => {
  const flat = days(100, 100);
  flat[1].slowMs = 101;
  const [slow, typical] = chart(flat).ends;
  assert.ok(typical.y - slow.y >= 32);
});

test("the change is marked before its first day, or not at all when it lies earlier", () => {
  const slower = (sinceMs: number): SpeedChange => ({ kind: "slower", nowMs: 900, wasMs: 400, sinceMs });
  const d = days(...Array.from({ length: 30 }, () => 400));
  const c = chart(d, slower(20.5 * DAY));
  assert.ok(c.change!.x > c.xOf(19) && c.change!.x < c.xOf(20));
  assert.deepEqual([c.change!.label, c.change!.before], ["Slower from here", true]);
  assert.equal(chart(d, slower(2.5 * DAY)).change!.before, false);
  assert.equal(chart(d, slower(0.5 * DAY)).change, null);
  assert.equal(chart(d.map((x) => ({ ...x, index: x.index + 50 })), slower(20.5 * DAY)).change, null);
  assert.equal(chart(d).change, null);
});

test("pointing at a day, and its words", () => {
  const c = chart(days(1, 2, 3));
  assert.deepEqual([-50, c.xOf(0), c.xOf(1) + 5, 900].map((x) => placeAt(c, 3, x)), [0, 0, 1, 2]);
  assert.equal(placeAt(chart(days(5)), 1, 300), 0);
  assert.equal(speedWords({ typicalMs: 480, slowMs: 1200 }), "Typical 480 ms, slow 1.2 s");
  assert.equal(speedWords({ typicalMs: 480, slowMs: null }), "Typical 480 ms");
  assert.equal(speedDayLabel(days(null)[0]), "Tuesday 1 December: Too few good answers to say");
});

test("every monitor of the fixtures can be drawn", () => {
  for (const f of [sixMonitors({ r2: true, days: 90 }), fiftyMonitors({ r2: true, days: 7 }), manyMonitors(200, { r2: true })]) {
    const list = speedList(f.model, f.report);
    assert.ok(list.length);
    for (const { view } of list) {
      const c = speedChart(view.days, view.change, f.report.dayStartsMs, 320, 228)!;
      assert.doesNotMatch(c.typical + c.slow + c.area, /NaN|undefined|Infinity/);
      assert.ok(c.typical || c.lone.typical.length);
    }
  }
});
