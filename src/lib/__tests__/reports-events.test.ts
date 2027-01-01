import test from "node:test";
import assert from "node:assert/strict";
import type { Outage } from "../reports/model-types";
import { groupOutages, isCalm, toEvents } from "../reports/events.ts";
import { DAY, HOUR, MIN, model, utc } from "./reports-kit.ts";

/** Starts and lengths in minutes. */
const o = (checkId: string, start: number, minutes = 30): Outage =>
  ({ id: `${checkId}:${start * MIN}`, checkId, startMs: start * MIN, endMs: (start + minutes) * MIN, ongoing: false });
const busy = (...ids: string[]) => (id: string) => !ids.includes(id);
const group = (list: Outage[], calm = busy()) => groupOutages(list, calm).map((g) => g.map((x) => x.checkId).join("+")).sort();

test("starts at 0, 4 and 8 minutes: a pair and a single, since the first one is the anchor", () => {
  assert.deepEqual(group([o("a", 0), o("b", 4), o("c", 8)]), ["a+b", "c"]);
  assert.deepEqual(group([o("c", 8), o("b", 4), o("a", 0)]), ["a+b", "c"], "in any order");
});

test("exactly 5:00 joins, a moment later does not", () => {
  assert.deepEqual(group([o("a", 0), o("b", 5)]), ["a+b"]);
  const late = { ...o("b", 5), startMs: 5 * MIN + 1 };
  assert.deepEqual(group([o("a", 0), late]), ["a", "b"]);
});

test("they must overlap a member", () => {
  assert.deepEqual(group([o("a", 0, 2), o("b", 3)]), ["a", "b"]);
  assert.deepEqual(group([o("a", 0, 3), o("b", 3)]), ["a", "b"], "touching is no overlap");
  assert.deepEqual(group([o("a", 0, 2), o("b", 1, 5), o("c", 4)]), ["a+b+c"], "through another member");
});

test("one monitor is in a group only once", () => {
  assert.deepEqual(group([o("a", 0, 1), o("b", 0, 9), o("a", 3)]), ["a", "a+b"]);
});

test("equal starts go by id", () => {
  assert.equal(groupOutages([o("b", 0), o("a", 0)], busy())[0][0].checkId, "a");
});

test("busy monitors never make a joint event, but may join one", () => {
  assert.deepEqual(group([o("x", 0), o("y", 1)], busy("x", "y")), ["x", "y"]);
  assert.deepEqual(group([o("a", 0), o("x", 1)], busy("x")), ["a", "x"]);
  assert.deepEqual(group([o("a", 0), o("b", 1), o("x", 2), o("y", 5)], busy("x", "y")), ["a+b+x+y"]);
  assert.deepEqual(group([o("a", 0), o("b", 1), o("x", 6)], busy("x")), ["a+b", "x"]);
  assert.deepEqual(group([o("x", 0), o("a", 1), o("b", 2)], busy("x")), ["a+b", "x"], "before the anchor");
  assert.deepEqual(group([o("a", 0), o("b", 1), o("x", 2, 1), o("x", 4)], busy("x")), ["a+b+x", "x"]);
});

test("calm is at most 10 outages in the 60 days before the end", () => {
  const end = 100 * DAY;
  const list = (n: number, at = end - DAY) => Array.from({ length: n }, (_, i) => o("a", at / MIN + i));
  assert.equal(isCalm(list(10), end), true);
  assert.equal(isCalm(list(11), end), false);
  assert.equal(isCalm([...list(10), o("a", (end - 60 * DAY) / MIN - 1)], end), true, "61 days ago does not count");
  assert.equal(isCalm([...list(10), o("a", (end - 60 * DAY) / MIN)], end), false);
  assert.equal(isCalm([...list(10), o("a", end / MIN)], end), true, "after the period");
});

test("the filter hides members, never the event, and keeps its id", () => {
  const groups = groupOutages([o("a", 0, 60), o("b", 1, 20), o("c", 2, 40)], busy());
  const [all] = toEvents(groups, () => true);
  assert.deepEqual(all.outages.map((x) => x.checkId), ["a", "c", "b"], "longest first");
  assert.deepEqual([all.id, all.hidden, all.longestMs, all.startMs], ["a:0", 0, 60 * MIN, 0]);
  const [two] = toEvents(groups, (id) => id !== "a");
  assert.deepEqual([two.id, two.hidden, two.longestMs, two.startMs, two.outages.length], ["a:0", 1, 40 * MIN, MIN, 2]);
  assert.deepEqual(toEvents(groups, () => false), []);
});

test("most down time together first, then the newest", () => {
  const groups = groupOutages([o("a", 0, 10), o("b", 100, 30), o("c", 200, 10), o("d", 300, 20), o("e", 301, 20)], busy());
  assert.deepEqual(toEvents(groups, () => true).map((e) => e.outages[0].checkId), ["d", "b", "c", "a"]);
});

test("in the model: grouped over the whole account, then filtered", () => {
  const at = utc("2026-12-10 03:00");
  const spans = { a: [["d", at, at + HOUR]], b: [["d", at + MIN, at + HOUR]] } satisfies Parameters<typeof model>[0]["spans"];
  const through = utc("2026-12-31 14:10");
  const m = model({ through, spans, scope: { kind: "check", id: "b" } });
  assert.deepEqual([m.events.length, m.events[0].hidden, m.events[0].id, m.events[0].startMs], [1, 1, `a:${at}`, at + MIN]);
  const other = model({ through, spans, scope: { kind: "folder", path: "Shops" }, more: { a: { folder: "Shops" }, b: { folder: "Shops/Old" } } });
  assert.equal(other.rows.length, 2, "a folder holds its subfolders");
  assert.equal(model({ through, spans, scope: { kind: "folder", path: "Shop" }, more: { a: { folder: "Shops" } } }).rows.length, 0);
});
