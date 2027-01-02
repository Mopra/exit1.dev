import test from "node:test";
import assert from "node:assert/strict";
import type { AccountReport, ReportSpan } from "../../api/account-report.ts";
import type { Website } from "../../types.ts";
import type { Outage, OutageEvent } from "../reports/model-types.ts";
import { oddMonitors, sixMonitors } from "../reports/__fixtures__/reports.ts";
import {
  axisTicks, countWord, eventLength, frameAt, jointTimeline, lastFrame, outageLength, outageUntil, percentAt, replayTimeline, toneAt,
  type ReplayTimeline, type Segment,
} from "../replay-timeline.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 1);
const THROUGH = 20 * DAY;

/** Spans and outages in ms after 1 December 2026, 00:00 UTC. */
function report(checks: Record<string, ReportSpan[]>, timeZone = "UTC"): AccountReport {
  return {
    v: 1, timeZone, historyStartMs: START, dataThroughMs: START + THROUGH, days: [], dayStartsMs: Array.from({ length: 21 }, (_, i) => START + i * DAY), planDays: 60, limitedByPlan: false,
    checks: Object.fromEntries(Object.entries(checks).map(([id, spans]) => [id, { spans }])),
  };
}
const outage = (checkId: string, from: number, to: number): Outage =>
  ({ id: `${checkId}:${from}`, checkId, startMs: START + from, endMs: START + to, ongoing: to === THROUGH });
const check = (id: string, minutes: number, more: Partial<Website> = {}) => ({ id, name: id, checkFrequency: minutes, ...more }) as Website;
const event = (...outages: Outage[]): OutageEvent => ({ id: outages[0].id, startMs: outages[0].startMs, outages, hidden: 0, longestMs: 0 });

/** One outage of a monitor whose history holds only the given spans. */
function one(from: number, to: number, minutes = 5, others: ReportSpan[] = [], more: Partial<Website> = {}) {
  const r = report({ a: [...others, ["d", from, to] as ReportSpan].sort((x, y) => x[1] - y[1]) });
  const o = outage("a", from, to);
  return { r, o, t: replayTimeline(o, check("a", minutes, more), r) };
}
const lengthOf = (segments: Segment[], kind: Segment["kind"]) => segments.filter((s) => s.kind === kind).map((s) => s.toMs - s.fromMs);

/** Segments must fill the view without a hole or an overlap. */
function assertWhole(segments: Segment[], view: { fromMs: number; toMs: number }) {
  assert.equal(segments[0].fromMs, view.fromMs);
  assert.equal(segments[segments.length - 1].toMs, view.toMs);
  for (let i = 1; i < segments.length; i++) assert.equal(segments[i].fromMs, segments[i - 1].toMs, `segment ${i}`);
}

test("a plain outage: up, gap, down, gap, up, and two steps", () => {
  const { t } = one(5 * DAY, 5 * DAY + 42 * MIN);
  const { segments } = t.lanes[0];
  assertWhole(segments, t);
  assert.deepEqual(segments.map((s) => s.kind), ["up", "gap", "down", "gap", "up"]);
  assert.deepEqual(lengthOf(segments, "gap"), [5 * MIN, 5 * MIN]);
  assert.deepEqual(lengthOf(segments, "down"), [37 * MIN]);
  assert.deepEqual(t.steps.map((s) => s.title), ["Went down", "Back up"]);
  assert.equal(t.steps[1].text, "First good check again, about 42 min later.");
  assert.equal(t.lanes[0].detail, "Every 5 minutes");
  assert.ok(t.hasGap);
  assert.ok(!t.showDate);
});

test("20 seconds with a check every 5 minutes: some of it stays solid", () => {
  const { t, o, r } = one(5 * DAY, 5 * DAY + 20_000);
  assertWhole(t.lanes[0].segments, t);
  assert.ok(lengthOf(t.lanes[0].segments, "down")[0] > 0);
  assert.ok(t.fromMs < t.steps[0].atMs - 5 * MIN, "the gap before it is in view");
  assert.equal(outageLength(o, r), "under 1 min");
  assert.equal(t.steps[1].text, "First good check again, in under 1 min.");
});

test("an unknown interval draws no gap", () => {
  const r = report({ a: [["d", DAY, DAY + HOUR]] });
  const t = replayTimeline(outage("a", DAY, DAY + HOUR), undefined, r);
  assert.ok(!t.hasGap);
  assert.deepEqual(t.lanes[0].segments.map((s) => s.kind), ["up", "down", "up"]);
  assert.equal(t.lanes[0].detail, "");
});

test("the gap never reaches back past the end of what came before", () => {
  const { t } = one(DAY, DAY + HOUR, 5, [["d", DAY - HOUR, DAY - 2 * MIN]]);
  assert.equal(lengthOf(t.lanes[0].segments, "gap")[0], 2 * MIN);
  assertWhole(t.lanes[0].segments, t);
});

test("still running: no end, nothing drawn after the last count", () => {
  const { t, o, r } = one(THROUGH - 38 * MIN, THROUGH);
  const { segments } = t.lanes[0];
  assertWhole(segments, t);
  assert.deepEqual(segments.map((s) => s.kind), ["up", "gap", "down", "none"]);
  assert.equal(t.steps[1].title, "Still down");
  assert.equal(toneAt(t, t.steps[1].atMs), "bad");
  assert.equal(outageLength(o, r), "at least 38 min");
  assert.equal(outageUntil(o, r), "Still down at 21 Dec, 00:00");
});

/** A range in the past: the same, but the server answered only up to the end of day 10. */
const past = (checks: Record<string, ReportSpan[]>): AccountReport => ({ ...report(checks), dataThroughMs: START + 60 * DAY, dayStartsMs: [START, START + 10 * DAY] });

/** All the loaded days as the period. */
const whole = (r: AccountReport) => ({ n: 20, from: 0, to: 20, fromMs: r.historyStartMs, toMs: Math.min(r.dataThroughMs, r.dayStartsMs[r.dayStartsMs.length - 1]) });

test("still down when a past range ends: never back up, and at least that long", () => {
  const r = past({ a: [["d", 10 * DAY - 2 * HOUR, 10 * DAY]], b: [["d", 10 * DAY - 2 * HOUR, 10 * DAY - HOUR]] });
  const o = outage("a", 10 * DAY - 2 * HOUR, 10 * DAY);
  const t = replayTimeline(o, check("a", 5), r);
  assertWhole(t.lanes[0].segments, t);
  assert.deepEqual(t.lanes[0].segments.map((s) => s.kind), ["up", "gap", "down", "none"]);
  assert.deepEqual([t.steps[1].title, t.steps[1].text], ["Still down", "Not back up by the end of this period."]);
  assert.equal(toneAt(t, o.endMs), "bad");
  assert.equal(outageLength(o, r), "at least 2 h");
  assert.equal(outageUntil(o, r), "Still down when this period ends");
  const other = outage("b", 10 * DAY - 2 * HOUR, 10 * DAY - HOUR);
  assert.equal(eventLength(event(o, other), r, whole(r)), "at least 2 h");
  const j = jointTimeline(event(o, other), new Map(), r);
  assert.equal(j.lanes[0].when, "22:00, still down when this period ends");
  for (const lane of j.lanes) assert.equal(lane.segments.at(-1)?.kind, "none", "nothing is known after the range");
  assert.equal(outageLength(other, r), "about 1 h");
});

test("days long: dates beside the times", () => {
  const { t, o, r } = one(2 * DAY + 14 * HOUR, 5 * DAY + 19 * HOUR);
  assert.ok(t.showDate);
  assert.equal(outageLength(o, r), "about 3 days 5 h");
  assert.equal(outageUntil(o, r), "Down until 6 Dec, 19:00");
  assert.ok(!one(2 * DAY, 6 * DAY, 1).t.hasGap, "a gap nobody can see needs no explanation");
  const ticks = axisTicks(t, "UTC", 8);
  assert.ok(ticks.length >= 3 && ticks.length <= 8);
  assert.ok(ticks.some((x) => / Dec$/.test(x.label)));
});

test("down when the history begins: the start is not known", () => {
  const { t, o, r } = one(0, 3 * HOUR);
  assert.equal(t.steps[0].title, "Already down");
  assert.equal(t.before, undefined);
  assert.equal(outageLength(o, r), "at least 3 h");
  assert.deepEqual(t.lanes[0].segments.map((s) => s.kind), ["none", "down", "gap", "up"]);
  assert.equal(outageLength(outage("a", 0, 20_000), r), "an unknown time", "20 seconds seen says nothing about the rest");
});

test("next to time we did not measure we never say it was up", () => {
  const after = (state: ReportSpan[0]) => one(DAY, DAY + HOUR, 5, [[state, DAY + HOUR, DAY + 9 * HOUR]]);
  assert.equal(after("n").t.steps[1].title, "No more data");
  assert.equal(after("b").t.steps[1].title, "Blocked our checks");
  assert.equal(after("m").t.steps[1].title, "Maintenance began");
  assert.equal(toneAt(after("b").t, START + DAY + HOUR), "none");
  assert.equal(after("b").t.lanes[0].segments.at(-1)?.kind, "none");
  assert.equal(outageUntil(after("n").o, after("n").r), "Down, then no data from 01:00");
  const before = one(DAY, DAY + HOUR, 5, [["n", DAY - HOUR, DAY]]);
  assert.equal(before.t.steps[0].title, "Already down");
  assert.equal(before.t.lanes[0].segments[0].kind, "none");
});

test("a heartbeat speaks of pings", () => {
  const { t } = one(DAY, DAY + HOUR, 60, [], { type: "heartbeat" });
  assert.equal(t.lanes[0].label, "Its pings");
  assert.equal(t.lanes[0].detail, "Expected every hour");
  assert.equal(t.steps[1].text, "The pings came in again, about 1 h later.");
});

test("ticks stand on round local times, also in half hour zones and over a clock change", () => {
  const view = { fromMs: Date.UTC(2026, 11, 17, 13, 50), toMs: Date.UTC(2026, 11, 17, 14, 56) };
  assert.deepEqual(axisTicks(view, "UTC", 8).map((t) => t.label), ["14:00", "14:10", "14:20", "14:30", "14:40", "14:50"]);
  assert.ok(axisTicks(view, "UTC", 4).length <= 4);
  const day = { fromMs: Date.UTC(2026, 11, 17, 1), toMs: Date.UTC(2026, 11, 17, 21) };
  for (const t of axisTicks(day, "Asia/Kolkata", 8)) assert.match(t.label, /:00$| Dec$/);
  // 25 October 2026 has 25 hours in Copenhagen: both midnights are still midnights.
  const change = { fromMs: Date.UTC(2026, 9, 24, 12), toMs: Date.UTC(2026, 9, 26, 12) };
  const dates = axisTicks(change, "Europe/Copenhagen", 2).map((t) => [t.label, new Date(t.atMs).toISOString()]);
  assert.deepEqual(dates, [["25 Oct", "2026-10-24T22:00:00.000Z"], ["26 Oct", "2026-10-25T23:00:00.000Z"]]);
});

test("the motion: before, went down, back up, and it ends there", () => {
  const { t } = one(DAY, DAY + 42 * MIN);
  assert.deepEqual(frameAt(t, 0), { atMs: t.fromMs, step: -1, done: false });
  assert.equal(toneAt(t, t.fromMs), "ok");
  let last = frameAt(t, 0);
  const seen = new Set<number>();
  for (let ms = 0; ms < 12_000 && !last.done; ms += 50) {
    const next = frameAt(t, ms);
    assert.ok(next.atMs >= last.atMs && next.step >= last.step, `forward at ${ms}`);
    last = next;
    seen.add(next.step);
  }
  assert.deepEqual([...seen], [-1, 0, 1]);
  assert.deepEqual(last, lastFrame(t));
  assert.equal(last.atMs, t.steps[1].atMs);
});

test("the motion and the drawing take more steps and lanes without a change", () => {
  const { t, o } = one(DAY, DAY + 42 * MIN);
  const more: ReplayTimeline = {
    ...t, before: undefined,
    steps: [{ key: "good", atMs: o.startMs - 5 * MIN, title: "", text: "", tone: "ok" }, t.steps[0], { key: "confirmed", atMs: o.startMs + 36_000, title: "", text: "", tone: "bad" }, t.steps[1]],
  };
  const seen = new Set<number>();
  for (let ms = 0; ms < 12_000; ms += 50) seen.add(frameAt(more, ms).step);
  assert.deepEqual([...seen], [0, 1, 2, 3]);
  assert.equal(toneAt(more, o.startMs - MIN), "ok");
});

test("several on one axis: longest first, and a band where all were surely down", () => {
  const r = report({ a: [["d", DAY, DAY + 42 * MIN]], b: [["d", DAY + MIN, DAY + 41 * MIN]], c: [["d", DAY, DAY + 38 * MIN]] });
  const list = [outage("c", DAY, DAY + 38 * MIN), outage("a", DAY, DAY + 42 * MIN), outage("b", DAY + MIN, DAY + 41 * MIN)];
  const checks = new Map(["a", "b", "c"].map((id) => [id, check(id, 1)]));
  const j = jointTimeline(event(...list), checks, r);
  assert.deepEqual(j.lanes.map((l) => l.name), ["a", "b", "c"]);
  assert.deepEqual(j.band, { fromMs: START + DAY + MIN, toMs: START + DAY + 37 * MIN, label: "All three down" });
  for (const lane of j.lanes) assertWhole(lane.segments, j);
  assert.equal(j.lanes[0].when, "00:00 to 00:42");
  assert.equal(eventLength(event(...list), r, whole(r)), "up to 42 min");
  assert.equal(jointTimeline(event(...list.slice(0, 2)), checks, r).band?.label, "Both down");
});

test("the band never says all when they were not down at once", () => {
  const spans = { a: [["d", DAY, DAY + 2 * MIN]], b: [["d", DAY + MIN, DAY + 60 * MIN]], c: [["d", DAY + 4 * MIN, DAY + 30 * MIN]] } as Record<string, ReportSpan[]>;
  const list = Object.entries(spans).map(([id, [[, from, to]]]) => outage(id, from, to));
  assert.equal(jointTimeline(event(...list), new Map(), report(spans)).band?.label, "2 of 3 down");
  const apart = { a: [["d", DAY, DAY + MIN]], b: [["d", DAY + 2 * MIN, DAY + 9 * MIN]] } as Record<string, ReportSpan[]>;
  const two = Object.entries(apart).map(([id, [[, from, to]]]) => outage(id, from, to));
  assert.equal(jointTimeline(event(...two), new Map(), report(apart)).band, null);
});

test("one of several still running", () => {
  const spans = { a: [["d", THROUGH - HOUR, THROUGH]], b: [["d", THROUGH - HOUR, THROUGH - 40 * MIN]] } as Record<string, ReportSpan[]>;
  const list = Object.entries(spans).map(([id, [[, from, to]]]) => outage(id, from, to));
  const j = jointTimeline(event(...list), new Map(), report(spans));
  assert.equal(j.lanes[0].when, "23:00, still down at 21 Dec, 00:00");
  assert.equal(eventLength(event(...list), report(spans), whole(report(spans))), "at least 1 h");
});

test("count words", () => {
  assert.equal(countWord(3), "Three");
  assert.equal(countWord(12), "12");
});

test("with facts and without, the first release draws the same", () => {
  for (const make of [sixMonitors, oddMonitors]) {
    const [plain, facts] = [make(), make({ r2: true })];
    plain.model.events.forEach((e, i) => {
      e.outages.forEach((o, k) => {
        const c = plain.checks.find((x) => x.id === o.checkId);
        const t = replayTimeline(o, c, plain.report);
        assert.deepEqual(replayTimeline(facts.model.events[i].outages[k], c, facts.report), t);
        assertWhole(t.lanes[0].segments, t);
        for (const s of t.steps) assert.ok(percentAt(t, s.atMs) > 5 && percentAt(t, s.atMs) < 95);
      });
    });
  }
});
