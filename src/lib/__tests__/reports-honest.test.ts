// Cases in which the page once said something that was not true.

import test from "node:test";
import assert from "node:assert/strict";
import type { Website } from "../../types";
import { beganBefore, eventLength, jointTimeline, outageLength, outageUntil, partNote, replayTimeline } from "../replay-timeline.ts";
import { reportSummary } from "../report-summary.ts";
import { daySegments, downTimeWords, lastOutage, outageTimes, ribbonSummary, streakWords } from "../reports-ribbon.ts";
import { formatExact } from "../reports/format.ts";
import { atLeast } from "../reports/words.ts";
import { noneComingUpText, unknownExpiryText } from "../reports/coming-up.ts";
import { buildReportModel } from "../reports/model.ts";
import { nameOf } from "../reports/spans.ts";
import { type AbsoluteSpan, DAY, HOUR, makeCheck, makeReport, MIN, type ModelOptions, text, utc } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:10");
const down = (from: string, to: string | number): AbsoluteSpan => ["d", utc(from), typeof to === "number" ? to : utc(to)];
const NAMES: Record<string, string> = { a: "Acme", b: "Shop", c: "Blog" };

/** The model, and the two lines at the top. `nowMs` is an hour after the last count. */
function look(o: Partial<ModelOptions> & Pick<ModelOptions, "spans">) {
  const report = makeReport({ through: THROUGH, ...o });
  const checks = Object.keys(o.spans).map((id) => makeCheck(id, { name: NAMES[id], ...o.more?.[id] }));
  const m = buildReportModel({ report, checks, period: o.period ?? { days: 30 }, scope: { kind: "all" }, nowMs: o.nowMs ?? THROUGH + HOUR });
  return { m, report, checks, headline: text(m.headline), sub: text(m.sub), row: (id: string) => m.rows.find((r) => r.check.id === id)! };
}

test("1. down at the last count, up again since: a lower limit everywhere", () => {
  const spans = { a: [down("2026-12-31 14:00", THROUGH)], b: [], c: [] };
  const solo = look({ spans: { a: spans.a } });
  assert.equal(solo.headline, "Acme was down for at least 10 min on 31 Dec.");
  assert.match(solo.sub, /^It was still down at 14:10, when we last counted\./);
  const { headline, row, report, m, checks } = look({ spans });
  assert.equal(headline, "2 of 3 sites had a clean month. Acme was down for at least 10 min.");
  assert.equal(downTimeWords(row("a")).text, "at least 10 min");
  assert.match(ribbonSummary(row("a")), /down at least 10 min/);
  assert.equal(lastOutage(row("a"), m.period, report).text, "31 Dec, at least 10 min");
  const [outage] = row("a").outages;
  assert.equal(outageLength(outage, report), "at least 10 min");
  assert.equal(eventLength(m.events[0], report, m.period), "at least 10 min");
  assert.equal(jointTimeline(m.events[0], new Map(checks.map((c) => [c.id, c])), report).lanes[0].when, "14:00, still down at 14:10");
  const joint = look({ spans: { a: spans.a, b: [down("2026-12-31 14:01", THROUGH)], c: [] } });
  assert.match(joint.headline, /Acme and Shop went down together on 31 Dec, for at least 10 min\.$/);
  assert.match(joint.sub, /^All down time added up is at least 19 min/);
});

test("2. checks that failed after the last count are named, but not called an outage", () => {
  const after: Partial<Website> = { lastDowntime: THROUGH + 20 * MIN };
  const solo = look({ spans: { a: [] }, more: { a: after } });
  assert.deepEqual([solo.headline, solo.sub], ["Acme had a clean month up to 14:10.", "Our checks failed after 14:10, not counted yet."]);
  const two = look({ spans: { a: [], b: [] }, more: { a: after } });
  assert.deepEqual([two.headline, two.sub], ["Both sites had a clean month up to 14:10.", "There was no outage in the 30 days before. Our checks of Acme failed after 14:10, not counted yet."]);
  assert.deepEqual([two.row("a").noOutage, two.row("a").status, two.row("a").current.days], [true, "clean", 0]);
  assert.equal(two.row("a").attention[0].text, "Our checks failed after 14:10, not counted yet");
  assert.equal(downTimeWords(two.row("a")).text, "None counted");
  assert.match(ribbonSummary(two.row("a")), /: no outage counted\./);
  assert.match(look({ spans: { a: [], b: [] }, more: { a: after, b: after } }).sub, /Our checks of 2 sites failed after 14:10/);
  const other = look({ spans: { a: [down("2026-12-18 06:40", "2026-12-18 06:55")], b: [] }, more: { a: after } });
  assert.equal(other.headline, "1 of 2 sites had a clean month. Acme was down for about 15 min.", "the clean one had no failed check");
  assert.match(look({ spans: { a: [down("2026-12-18 06:40", "2026-12-18 06:55")] }, more: { a: after } }).sub, /^Our checks also failed after 14:10, not counted yet\./);
  assert.equal(look({ spans: { a: [["n", 0, utc("2026-12-20 08:00")]] }, more: { a: { ...after, createdAt: utc("2026-12-20 08:00") } } }).headline, "Acme has had no outage up to 14:10 in the 11 days we have watched it.");
  assert.equal(look({ spans: { a: [] }, more: { a: after }, nowMs: THROUGH + 12 * HOUR }).headline, "Acme had a clean month up to 31 Dec, 14:10.");
  const now = look({ spans: { a: [], b: [] }, more: { a: { ...after, status: "offline" } } });
  assert.deepEqual([now.headline, now.row("a").noOutage, now.row("a").uncounted], ["Acme is down right now.", false, "down"]);
  assert.doesNotMatch(now.sub, /Our checks/);

  const clean = (more: Partial<Website>, spans: AbsoluteSpan[] = [], period?: ModelOptions["period"]) => look({ spans: { a: spans }, more: { a: more }, period }).row("a").uncounted;
  assert.equal(clean({ lastDowntime: THROUGH - MIN }), null, "that one is counted");
  assert.equal(clean(after, [["b", utc("2026-12-22"), THROUGH]]), null, "a block by a firewall sets the same field");
  assert.equal(clean(after, [["b", utc("2026-11-05"), utc("2026-11-06")]]), null, "it was blocked before, so this may be a block too");
  assert.equal(clean({ ...after, status: "offline", lastError: "Blocked by Cloudflare firewall (HTTP 403)" }), null);
  assert.equal(clean(after, [down("2026-12-31 14:00", THROUGH)]), null, "the same outage, which was on at the last count");
  assert.equal(clean(after, [], { from: "2026-12-01", to: "2026-12-10" }), null, "a past period");
});

test("3. an outage that ran in counts for the days it lasted", () => {
  const { headline, sub, row } = look({ spans: { a: [down("2026-11-20", "2026-12-13")], b: [down("2026-12-20 08:00", "2026-12-20 09:00")], c: [] } });
  assert.equal(headline, "1 of 3 sites had a clean month. Acme was down longest, about 11 days.");
  assert.equal(sub, "All down time added up is about 11 days 1 h, 13 h 10 min less than in the 30 days before. Acme was already down when these 30 days began, since 20 Nov.");
  assert.equal(downTimeWords(row("a")).text, "about 11 days");
  assert.equal(row("a").previousDownMs, 11 * DAY + 14 * HOUR + 10 * MIN, "the other part is in the period before, up to the same time of day");
  assert.deepEqual([row("a").outages.length - 1, row("a").noOutageBefore, row("b").noOutageBefore], [0, false, true]);
  assert.equal(row("a").attention[0].text, "Down about 11 days, in an outage that began on 20 Nov");
  const solo = look({ spans: { a: [down("2026-11-20", "2026-12-13"), down("2026-12-20 08:00", "2026-12-20 09:00")] } });
  assert.equal(solo.headline, "Acme was down for about 11 days 1 h, in 2 outages.");
  assert.equal(solo.sub, "The first of them began on 20 Nov, before these days. That is 13 h 10 min less than in the 30 days before.");
});

test("3b. a joint outage that runs out of the days is cut where they end", () => {
  const spans = { a: [down("2026-12-07 23:00", "2026-12-09 01:00")], b: [down("2026-12-07 23:01", "2026-12-09 01:00")], c: [] };
  const past = look({ spans, period: { from: "2026-12-01", to: "2026-12-07" } });
  assert.match(past.headline, /Acme and Shop went down together on 7 Dec, for at least 1 h\.$/);
  assert.match(past.sub, /^All down time added up is at least 1 h 59 min/);
  assert.match(look({ spans }).headline, /together on 7 Dec, for up to 26 h\.$/, "these days hold all of it");
});

test("4. a range that ends in the past says nothing about now", () => {
  const spans = { a: [down("2026-03-01", "2026-03-02"), down("2026-05-20", "2026-05-21")] };
  const older = look({ spans, loaded: 181, endDay: "2026-05-10", period: { from: "2026-04-11", to: "2026-05-10" } });
  const row = older.row("a");
  assert.equal(row.current.days, 0);
  assert.equal(streakWords(row, older.m.period, older.report)?.text, "The longest run in these 30 days. It began before them.");
  assert.deepEqual(lastOutage(row, older.m.period, older.report), { startMs: utc("2026-03-01"), label: "Last outage up to 10 May", text: "1 Mar, about 24 h" });
  const loaded = look({ spans, through: utc("2026-06-01 10:00"), loaded: 181, period: { from: "2026-04-11", to: "2026-05-10" } });
  assert.match(lastOutage(loaded.row("a"), loaded.m.period, loaded.report).text, /^1 Mar/, "not the one after these days");
  const none = look({ spans: { a: [] }, loaded: 62, endDay: "2026-05-10", period: { from: "2026-04-11", to: "2026-05-10" } });
  assert.equal(lastOutage(none.row("a"), none.m.period, none.report).text, "None seen since 10 Mar");
  const now = look({ spans: { a: [down("2026-12-04 08:00", "2026-12-04 09:00")] } });
  assert.deepEqual(streakWords(now.row("a"), now.m.period, now.report), { days: "26", label: "days without an outage", text: "Still running. It began on 5 Dec." });
  const all = look({ spans: { a: [] } });
  assert.equal(streakWords(all.row("a"), all.m.period, all.report)?.text, "Still running. It began before 31 Oct, the first day we have.");
  assert.equal(look({ spans: { a: [] }, more: { a: { disabled: true } } }).row("a").current.days, 0, "a paused one is not running");
});

test("5. a monitor added after the range is left out of it", () => {
  const late = { createdAt: utc("2026-12-20") };
  const born: AbsoluteSpan[] = [["n", 0, utc("2026-12-20")]];
  const period = { from: "2026-12-01", to: "2026-12-10" };
  const three = look({ spans: { a: [], b: [], c: born }, more: { c: late }, period });
  assert.deepEqual([three.headline, three.m.rows.length, three.m.addedLater], ["Both sites had no outage in 10 days.", 2, 1]);
  assert.match(three.sub, /1 other site was added later\.$/);
  const only = look({ spans: { b: born, c: born }, more: { b: late, c: late }, period });
  assert.equal(only.headline, "We were not watching these 2 sites yet at that time.");
  assert.deepEqual(only.m.rows.map((r) => r.status), ["later", "later"]);
});

test("6. no comparison when one of the two periods was hardly measured", () => {
  const before = down("2026-11-12 02:10", "2026-11-12 05:10");
  const blocked: AbsoluteSpan = ["b", utc("2026-12-10"), THROUGH];
  assert.equal(look({ spans: { a: [before, blocked] } }).m.previous, null);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`m${i}`, [] as AbsoluteSpan[]]));
  const { sub } = look({ spans: { ...many, a: [before, blocked], b: [down("2026-12-20 08:00", "2026-12-20 08:30")] } });
  assert.doesNotMatch(sub, /less|before/);
  assert.match(look({ spans: { ...many, a: [before], b: [down("2026-12-20 08:00", "2026-12-20 08:30")] } }).sub, /2 h 30 min less than in the 30 days before/);
});

test("12. an outage next to time we did not measure has no exact length", () => {
  for (const state of ["n", "b"] as const) {
    const end = look({ spans: { a: [down("2026-12-13 08:00", "2026-12-13 09:00"), [state, utc("2026-12-13 09:00"), utc("2026-12-14 09:00")]] } });
    assert.equal(end.headline, "Acme was down for at least 1 h on 13 Dec.");
    assert.match(end.sub, /^We did not see all of it, so it may have been longer\./);
    assert.equal(downTimeWords(end.row("a")).text, "at least 1 h");
    assert.equal(outageLength(end.row("a").outages[0], end.report), "at least 1 h");
    const start = look({ spans: { a: [[state, utc("2026-12-12"), utc("2026-12-13 08:00")], down("2026-12-13 08:00", "2026-12-13 09:00")] } });
    assert.equal(start.headline, "Acme was down for at least 1 h on 13 Dec.");
    assert.equal(outageLength(start.row("a").outages[0], start.report), "at least 1 h");
    const ranIn = look({ spans: { a: [down("2026-11-20", "2026-12-13"), [state, utc("2026-12-13"), utc("2026-12-14")]] } });
    assert.equal(ranIn.headline, "Acme was down for at least 11 days, in an outage that began on 20 Nov.");
    assert.doesNotMatch(ranIn.sub, /ended on/);
  }
  const seen = look({ spans: { a: [down("2026-11-20", "2026-12-13")] } });
  assert.match(seen.sub, /^It ended on 13 Dec\./);
});

test("14. today, chosen just after midnight, is not yesterday", () => {
  const through = utc("2026-12-30 20:10");
  const today = { from: "2026-12-31", to: "2026-12-31" };
  const { m, report, headline, sub } = look({ spans: { a: [], b: [] }, through, nowMs: utc("2026-12-31 00:20"), period: today });
  assert.deepEqual([m.period.n, headline, sub], [0, "Nothing is counted for this day yet.", "We have counted up to 30 Dec, 20:10."]);
  assert.equal(m.rows[0].cells.length, 0);
  assert.equal(reportSummary(m, report, { days: 30 }).split("\n").slice(0, 2).join(" "), `${headline} ${sub}`);
  assert.match(look({ spans: { a: [] }, through, period: today, more: { a: { status: "offline" } } }).sub, /Acme is down right now\.$/);
  assert.equal(look({ spans: { a: [] }, period: { from: "2020-01-01", to: "2020-01-02" } }).headline, "We have no history for these days.");
});

test("17. 'not one outage' is only for a monitor we watched all the time", () => {
  const gap = (days: number): AbsoluteSpan => ["n", utc("2026-12-05"), utc("2026-12-05") + days * DAY];
  const partly = look({ spans: { a: [gap(2)] } });
  assert.deepEqual([partly.headline, partly.sub], ["Acme had a clean month.", "We saw no outage, same as in the 30 days before. 28 of 30 days were measured."]);
  const hours = Array.from({ length: 30 }, (_, d): AbsoluteSpan => ["n", utc("2026-12-02") + d * DAY, utc("2026-12-02") + d * DAY + 2 * HOUR]);
  assert.match(look({ spans: { a: hours } }).sub, /^We saw no outage, .* We could not measure it all the time\.$/);
  assert.equal(look({ spans: { a: [] } }).sub, "Not one outage, same as the 30 days before.");
});

test("18. a date we could not look up lately is said to be missing", () => {
  const cert = (lastChecked: number) => ({ sslCertificate: { valid: true, validFrom: THROUGH - 80 * DAY, validTo: THROUGH + 5 * DAY, lastChecked } });
  const { m } = look({ spans: { a: [], b: [] }, more: { a: cert(THROUGH - 20 * DAY) } });
  assert.deepEqual([m.comingUp.length, m.expiryUnknown], [0, 1]);
  assert.equal(noneComingUpText(m.expiryUnknown), "Nothing we looked up lately expires soon. We have no recent date for 1 monitor, so something may expire soon without showing here.");
  assert.equal(noneComingUpText(0), "No certificate or domain we know of expires soon.");
  assert.equal(unknownExpiryText(0), null);
  assert.equal(look({ spans: { a: [] }, more: { a: cert(THROUGH) } }).m.expiryUnknown, 0);
});

test("8. the address of a heartbeat is a secret, also when it was saved as its name", () => {
  const token = "s3cr3t";
  for (const name of ["", " ", `heartbeat://${token}`, `https://vps.exit1.dev/heartbeat/${token}`, token]) {
    const more = { name, type: "heartbeat" as const, url: `heartbeat://${token}`, heartbeatToken: token };
    assert.equal(nameOf(makeCheck("a", more)), "Heartbeat");
    const { m, report, row, checks } = look({ spans: { a: [down("2026-12-20 08:00", "2026-12-20 12:00")], b: [] }, more: { a: more } });
    const o = row("a").outages[0];
    const all = [reportSummary(m, report, { days: 30 }), ribbonSummary(row("a")), JSON.stringify(jointTimeline(m.events[0], new Map(checks.map((c) => [c.id, c])), report)), JSON.stringify(replayTimeline(o, checks[0], report)),
      JSON.stringify([m.headline, m.sub, m.worthKnowing, m.comingUp, m.attention.map((r) => r.attention)])].join();
    assert.doesNotMatch(all, /s3cr3t/);
  }
  assert.equal(nameOf(makeCheck("a", { name: "Nightly backup", type: "heartbeat" })), "Nightly backup");
  assert.equal(nameOf(makeCheck("a", { name: "Heartbeat: nightly backup", type: "heartbeat", url: `heartbeat://${token}`, heartbeatToken: token })), "Heartbeat: nightly backup");
  assert.equal(nameOf(makeCheck("a", { name: `https://vps.exit1.dev/heartbeat/${token}`, type: "heartbeat", url: `heartbeat://${token}` })), "Heartbeat", "the token is also known from the url");
  assert.equal(nameOf(makeCheck("a", { name: "" })), "https://a.example");
});

test("9. one status for 'no outage', false in every way a monitor can be down", () => {
  const none = (spans: AbsoluteSpan[], more: Partial<Website> = {}) => look({ spans: { a: spans }, more: { a: more } }).row("a").noOutage;
  assert.equal(none([]), true);
  assert.equal(none([], { status: "offline" }), false, "down now");
  assert.equal(none([down("2026-11-20", "2026-12-03")]), false, "down since before");
  assert.equal(none([], { lastDowntime: THROUGH + MIN }), true, "failed checks after the last count can be a block");
});

test("the replay does not say that checks were fine before a confirmed outage", () => {
  const { row, report, checks } = look({ spans: { a: [down("2026-12-20 08:00", "2026-12-20 09:00")] } });
  const t = replayTimeline(row("a").outages[0], checks[0], report);
  assert.equal(t.before?.text, "No outage was confirmed up to here.");
});

// ------------------------------------------------------------------ found on real data

test("an outage that was on when the days began is counted and listed", () => {
  const spans = { a: [down("2026-12-20 20:41", "2026-12-30 09:00"), down("2026-12-31 08:00", "2026-12-31 09:00")], b: [] };
  const week = look({ spans, period: { days: 7 } });
  assert.deepEqual([week.row("a").outages.length, week.m.events.length], [2, 2]);
  const [event] = week.m.events;
  assert.equal(eventLength(event, week.report, week.m.period), "about 5 days 9 h", "only the time in these days");
  assert.equal(event.longestMs, 5 * DAY + 9 * HOUR);
  assert.equal(beganBefore(event, week.report, week.m.period), "Began 20 Dec, before these days.");
  assert.equal(beganBefore(week.m.events[1], week.report, week.m.period), null);
  assert.equal(partNote(event, week.report, week.m.period), "This shows the whole outage. Only the time in these days counts here: about 5 days 9 h.");
  assert.equal(partNote(week.m.events[1], week.report, week.m.period), null);
  const solo = look({ spans: { a: spans.a }, period: { days: 7 } });
  assert.equal(solo.headline, "Acme was down for about 5 days 10 h, in 2 outages.");
  assert.equal(solo.sub.split(". ")[0], "The first of them began on 20 Dec, before these days");
});

test("outages that began together before these days, and one from before the history", () => {
  const two = look({ spans: { a: [down("2026-12-20 20:41", "2026-12-26 09:00")], b: [down("2026-12-20 20:42", "2026-12-26 09:00")], c: [] }, period: { days: 7 } });
  assert.match(two.headline, /Acme and Shop went down together on 20 Dec, before these days, and were down in them for up to 33 h\.$/);
  const old = look({ spans: { a: [["d", 0, utc("2026-12-26 09:00")]], b: [["d", 0, utc("2026-12-26 09:00")]] }, loaded: 7, period: { days: 7 } });
  assert.deepEqual(old.m.events.map((e) => e.outages.length), [1, 1], "nobody knows that these went down together");
  assert.equal(beganBefore(old.m.events[0], old.report, old.m.period), "Began before these days.");
});

test("just after midnight the last counted day is not today", () => {
  const at = (nowMs: number, period?: ModelOptions["period"]) => look({ spans: { a: [] }, nowMs, period }).m.partDay;
  assert.equal(at(THROUGH + HOUR), "Today, so far");
  assert.equal(at(utc("2027-01-01 00:20")), "31 Dec, so far");
  assert.equal(at(THROUGH + HOUR, { from: "2026-12-01", to: "2026-12-10" }), null);
});

test("the day panel gives both dates, and short ones get seconds", () => {
  const { report, checks } = look({ spans: { a: [down("2026-11-30 20:41", "2026-12-30 20:41"), ["n", utc("2026-12-30 20:41"), THROUGH]], b: [["d", utc("2026-12-09 12:11") + 5_000, utc("2026-12-09 12:11") + 43_000]] } });
  const on = (i: number, day: string): string => {
    const index = report.days.indexOf(day);
    return outageTimes(daySegments(report, checks[i], index)[0], report, index);
  };
  assert.equal(on(0, "2026-12-30"), "30 Nov, 20:41 to 30 Dec, 20:41, at least 30 days");
  assert.equal(on(1, "2026-12-09"), "12:11:05 to 12:11:43, under 1 min");
  const short = look({ spans: { b: [["d", utc("2026-12-09 12:11") + 5_000, utc("2026-12-09 12:11") + 43_000]] } });
  assert.equal(outageUntil(short.row("b").outages[0], short.report), "Down until 12:11:43");
  assert.equal(jointTimeline(short.m.events[0], new Map(), short.report).lanes[0].when, "12:11:05 to 12:11:43");
});

test("lengths read naturally and stay true", () => {
  assert.equal(atLeast(30 * DAY - 3_000), "at least 30 days");
  assert.equal(atLeast(30 * DAY - 5 * MIN), "at least 29 days 23 h");
  assert.equal(atLeast(10 * MIN - 1_000), "at least 9 min");
  assert.equal(formatExact(2 * DAY + 3 * MIN), "2 days 3 min");
  assert.equal(formatExact(DAY + 2 * HOUR), "1 day 2 h");
  assert.equal(atLeast(2 * DAY + 33 * MIN, formatExact), "at least 2 days 33 min");
  const long = look({ spans: { a: [down("2026-12-05 08:00", "2026-12-09 08:00")] } });
  assert.equal(long.headline, "Acme was down for about 4 days from 5 Dec.");
  assert.equal(long.row("a").attention[0].text, "Down about 4 days from 5 Dec");
});

test("a monitor that is switched off is called that", () => {
  const off: AbsoluteSpan = ["n", utc("2026-12-10"), THROUGH];
  assert.match(look({ spans: { a: [off], b: [] }, more: { a: { disabled: true } } }).sub, /1 site is switched off and could not be measured all the time\.$/);
  assert.match(look({ spans: { a: [off] }, more: { a: { disabled: true } } }).sub, /It is switched off now\.$/);
  assert.match(look({ spans: { a: [off], b: [] } }).sub, /1 site could not be measured all the time\.$/);
});

test("the copied text names those without an uptime", () => {
  const { m, report } = look({ spans: { a: [], b: [] }, more: { b: { type: "dns" } } });
  assert.match(reportSummary(m, report, { days: 30 }), /\* No uptime for Shop\n/);
});
