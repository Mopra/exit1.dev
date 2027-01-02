import test from "node:test";
import assert from "node:assert/strict";
import type { OutageFacts } from "../../api/account-report";
import type { Outage } from "../reports/model-types";
import { sixMonitors } from "../reports/__fixtures__/reports.ts";
import { changeRows, factsNote, heldHead, slowerHead } from "../report-facts.ts";
import { speedOf } from "../reports/speed.ts";
import { outageCause, withFacts } from "../replay-facts.ts";
import { lastFrame, outageUntil, replayTimeline, type ReplayTimeline } from "../replay-timeline.ts";
import { type AbsoluteSpan, HOUR, makeCheck, makeReport, MIN, utc } from "./reports-kit.ts";

const START = utc("2026-12-17 14:02");
const THROUGH = utc("2026-12-31 14:10");

/** One outage of 42 minutes, checked every minute. `at` and `firstFailure` are ms after its start. */
function play(facts: Partial<OutageFacts> & { leadMs?: number; every?: number; peerAfterMs?: number | null } | null, before: AbsoluteSpan[] = [], endMs = START + 42 * MIN, type = "website") {
  const report = makeReport({ through: THROUGH, spans: { a: [...before, ["d", START, endMs]] } });
  const offset = START - report.historyStartMs;
  const { leadMs, every = 1, peerAfterMs, ...own } = facts ?? {};
  const full: OutageFacts | undefined = facts ? {
    start: offset, firstFailure: leadMs === undefined ? null : offset - leadMs, cause: "timeout", statusCode: null, region: "vps-eu-1",
    peer: { region: "vps-us-1", agreed: true, at: peerAfterMs === null ? null : offset + (peerAfterMs ?? 2000) }, alertSent: true, ips: [], org: null, cdn: null, ...own,
  } : undefined;
  const outage: Outage = { id: `a:${START}`, checkId: "a", startMs: START, endMs, ongoing: endMs === THROUGH, ...(full ? { facts: full } : {}) };
  const check = makeCheck("a", { checkFrequency: every, type: type as "website" });
  const plain = replayTimeline(outage, check, report);
  return { outage, plain, t: withFacts(plain, outage, report, check) };
}

function assertWhole(t: ReplayTimeline): void {
  for (const { segments, mark } of t.lanes) {
    assert.equal(segments[0].fromMs, t.fromMs);
    assert.equal(segments[segments.length - 1].toMs, t.toMs);
    segments.forEach((s, i) => {
      assert.ok(s.toMs > s.fromMs);
      if (i) assert.equal(s.fromMs, segments[i - 1].toMs);
    });
    if (mark) assert.ok(mark.atMs >= t.fromMs && mark.atMs <= t.toMs);
  }
  t.steps.forEach((s, i) => assert.ok(s.atMs >= t.fromMs && s.atMs <= t.toMs && (!i || s.atMs >= t.steps[i - 1].atMs), s.title));
  assert.equal(new Set(t.steps.map((s) => s.key)).size, t.steps.length);
  assert.equal(lastFrame(t).step, t.steps.length - 1);
}
const titles = (t: ReplayTimeline): string[] => t.steps.map((s) => s.title);

test("without facts the replay is the same", () => {
  const { plain, t, outage } = play(null);
  assert.equal(t, plain);
  assert.equal(outageCause(outage), null);
});

test("confirmed right away: what the first saw, what the second said, then back up", () => {
  const { t, outage } = play({});
  assertWhole(t);
  assert.deepEqual(titles(t), ["First failure", "Confirmed, alert sent", "Back up"]);
  assert.equal(t.steps[0].text, "Frankfurt got no answer in time.");
  assert.equal(t.steps[1].text, "Boston tried too and saw it down.");
  assert.deepEqual(t.lanes.map((l) => l.label), ["Frankfurt", "Boston"]);
  assert.equal(t.lanes[1].mark!.label, "Failed too");
  assert.equal(outageCause(outage), "No answer in time");
});

test("no alert, or not known", () => {
  assert.equal(play({ alertSent: false }).t.steps[1].text, "Boston tried too and saw it down. No alert was delivered when it was confirmed.");
  const unknown = play({ alertSent: null }).t;
  assert.deepEqual(titles(unknown), ["First failure", "Confirmed", "Back up"]);
  assert.doesNotMatch(JSON.stringify(unknown.steps), /alert/i);
});

test("an earlier failure comes into view, and the time up to the outage is striped", () => {
  for (const [leadMs, every] of [[MIN, 1], [5 * MIN, 1], [20 * MIN, 10], [2 * HOUR, 60]]) {
    const { t } = play({ leadMs, every });
    assertWhole(t);
    assert.deepEqual(titles(t), ["First failure", "Confirmed, alert sent", "Back up"]);
    assert.equal(t.steps[0].atMs, START - leadMs);
    assert.equal(t.steps[1].atMs, START);
    const gap = t.lanes[0].segments.find((s) => s.kind === "gap")!;
    assert.deepEqual([gap.fromMs, gap.toMs], [START - leadMs - every * MIN, START]);
    assert.ok(t.hasGap);
  }
});

test("a failure too old to belong to the outage is left out", () => {
  for (const [leadMs, every] of [[5 * MIN + 1, 1], [3 * HOUR, 1], [21 * MIN, 10]]) {
    const { t, plain } = play({ leadMs, every });
    assertWhole(t);
    assert.equal(t.fromMs, plain.fromMs);
    assert.deepEqual(titles(t), ["Confirmed, alert sent", "Back up"], "it is not called the first one either");
    assert.equal(t.steps[0].text, "Frankfurt got no answer in time. Boston tried too and saw it down.");
  }
});

test("an earlier failure right after another outage does not draw over it", () => {
  const { t } = play({ leadMs: 10 * MIN, every: 5 }, [["d", START - HOUR, START - 10 * MIN]]);
  assertWhole(t);
  assert.ok(t.fromMs >= START - HOUR);
});

test("the second region disagreed, or was not asked", () => {
  const no = play({ peer: { region: "vps-us-1", agreed: false, at: null } }).t;
  assertWhole(no);
  assert.deepEqual(titles(no), ["Went down", "Back up"]);
  assert.equal(no.steps[0].text, "Frankfurt got no answer in time. Boston got a good answer when we asked. An alert was sent.");
  assert.equal(no.lanes[1].mark!.label, "Good answer");
  const none = play({ peer: null }).t;
  assert.equal(none.lanes.length, 1);
  assert.deepEqual(titles(none), ["Went down", "Back up"]);
});

test("a cause without words keeps the plain text", () => {
  const { t, outage } = play({ cause: "other", peer: null, alertSent: null });
  assert.equal(t.steps[0].text, "Our checks found it down.");
  assert.equal(outageCause(outage), null);
});

test("a start we did not see stays unknown", () => {
  const { t } = play({ leadMs: 5 * MIN }, [["n", START - 5 * HOUR, START]]);
  assertWhole(t);
  assert.equal(t.steps[0].title, "Already down");
  assert.ok(t.steps[0].text.startsWith("It was down when our data begins. The real start is earlier. Frankfurt"));
});

test("a second answer that came late or early stays inside the outage", () => {
  for (const peerAfterMs of [-5000, null, 30 * 24 * HOUR]) assertWhole(play({ peerAfterMs }).t);
  assertWhole(play({}, [], START + 1).t);
  assertWhole(play({}, [], THROUGH).t);
});

test("a heartbeat keeps its own words", () => {
  const { t } = play({ cause: "heartbeat", peer: null }, [], undefined, "heartbeat");
  assert.equal(t.lanes[0].label, "Its pings");
  assert.equal(t.steps[0].text, "No signal came in on time. An alert was sent.");
});

test("heads of the side panels", () => {
  const { model, report } = sixMonitors({ r2: true });
  assert.deepEqual(heldHead(model, report), { title: "4 alarms held back", text: "2 Dec to 31 Dec" });
  const head = slowerHead("portal", model, report)!;
  assert.equal(head.title, "Customer portal got slower");
  assert.match(head.text, /^Around 1[345] Dec$/);
  assert.equal(slowerHead("docs", model, report), null);
  assert.equal(slowerHead("gone", model, report), null);
  const change = speedOf(report, "portal", model.period)!.change;
  assert.ok(change.kind === "slower");
  assert.deepEqual(changeRows(change, model, report).map(([when]) => when), ["The 30 days before", "The last 7 days"]);
  const plain = sixMonitors();
  assert.equal(heldHead(plain.model, plain.report), null);
  assert.equal(slowerHead("portal", plain.model, plain.report), null);
});

test("facts that stopped are said to have stopped", () => {
  const { model, report } = sixMonitors({ r2: true });
  const note = (through: string): string | null => factsNote(model, { ...report, factsThroughMs: utc(through) });
  assert.equal(factsNote(model, report), null);
  assert.equal(note("2026-12-30 20:00"), null, "a few hours behind is normal");
  assert.equal(note("2026-12-19 00:00"), "Speed and causes are counted up to 18 Dec.");
  assert.equal(factsNote(model, sixMonitors().report), null, "no facts at all is the page without them");
  assert.equal(factsNote({ period: { ...model.period, toMs: utc("2026-12-10") } }, { ...report, factsThroughMs: utc("2026-12-19") }), null, "all of a past period is counted");
});

test("a failure on our side: what it was, no second region, and it only counts as down", () => {
  const { t, outage } = play({ cause: "target_not_allowed", leadMs: MIN });
  assertWhole(t);
  assert.deepEqual(titles(t), ["We do not check this address", "Back up"]);
  assert.equal(t.steps[0].text, "We do not check this address. It is not on the public internet, or it is one of our own servers. An alert was sent.");
  assert.equal(t.lanes.length, 1);
  assert.match(outageUntil(outage, makeReport({ through: THROUGH, spans: { a: [["d", START, START + 42 * MIN]] } })), /^Counted as down until /);
  const open = play({ cause: "our_error" }, [], THROUGH);
  assert.deepEqual(titles(open.t), ["Error in our monitoring", "Still counted as down"]);
  const early = play({ cause: "our_error" }, [["n", START - 5 * HOUR, START]]).t;
  assert.ok(early.steps[0].text.includes("It began before our data does."));
});

test("a code this tab does not know never shows a second region that failed too", () => {
  const { t } = play({ cause: "from_the_future" as OutageFacts["cause"] });
  assertWhole(t);
  assert.equal(t.lanes.length, 1);
  assert.equal(t.steps[0].text, "Our checks found it down. An alert was sent.");
});

test("an unclear cause shows that the second check failed too", () => {
  const { t } = play({ cause: "other" });
  assertWhole(t);
  assert.deepEqual(t.steps.map((s) => s.text).slice(0, 2), ["Our checks found it down.", "Boston's check failed too."]);
  assert.equal(t.lanes[1].mark!.label, "Failed too");
});
