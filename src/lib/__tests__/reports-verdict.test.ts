import test from "node:test";
import assert from "node:assert/strict";
import type { CauseCode } from "../../api/account-report";
import type { Website } from "../../types";
import { buildReportModel } from "../reports/model.ts";
import { atLeast, compared } from "../reports/words.ts";
import { type AbsoluteSpan, DAY, HOUR, makeCheck, makeReport, MIN, model, text, utc } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:10");
const START = utc("2026-12-02");
const BEFORE = utc("2026-11-12 02:10");
const FIREWALL = "Blocked by Cloudflare firewall (HTTP 403)";
const COUNTS = [1, 2, 6, 50, 1000];

interface Setup { spans: AbsoluteSpan[] | null; more?: Partial<Website> }
const NAMES = ["Acme", "Shop", "Blog", "Docs", "Mail", "Wiki"];
const nameOf = (i: number): string => NAMES[i] ?? `Site ${i + 1}`;

/** `setup` for each monitor by its place. Without a comparison only the period itself is loaded. */
function verdict(count: number, withBefore: boolean, setup: (i: number) => Setup | null, days: 7 | 30 | 90 = 30) {
  const spans: Record<string, AbsoluteSpan[] | null> = {};
  const more: Record<string, Partial<Website>> = {};
  for (let i = 0; i < count; i++) {
    const s = setup(i) ?? { spans: [] };
    const id = `m${i}`;
    spans[id] = s.spans;
    more[id] = { name: nameOf(i), ...s.more };
  }
  const m = model({ through: THROUGH, loaded: withBefore ? 2 * days : days, spans, more, period: { days } });
  return { m, headline: text(m.headline), sub: text(m.sub) };
}

const down = (at: string | number, minutes: number): AbsoluteSpan => {
  const start = typeof at === "number" ? at : utc(at);
  return ["d", start, start + minutes * MIN];
};
const n = (count: number): string => count.toLocaleString("en-US");
const all = (count: number): string => (count === 2 ? "Both sites" : `All ${n(count)} sites`);
const some = (some: number, count: number): string => (some === count ? all(count) : some === 0 ? (count === 2 ? "Neither site" : `None of ${n(count)} sites`) : `${n(some)} of ${n(count)} sites`);

/** What no sentence may ever hold. */
function readAloud(line: string, where: string): void {
  if (!line) return;
  assert.match(line, /^[A-Z0-9]/, where);
  assert.match(line, /\.$/, where);
  for (const bad of [/\b0 of\b/, /undefined|null|NaN|Infinity/, / {2}/, /\.\./, / \./, /\u2013|\u2014|--/, /\b[Aa]ll [12] /, /\b1 (sites|monitors|outages|days|times)\b/, /\b([02-9]|\d\d+) (site|monitor|outage|day)\b/,
    /up to under/, /about under/, /None of 2\b/, /had no outage .*None|None of .* had no outage/, /because|due to|caused/i, /\bwoken\b/]) assert.doesNotMatch(line, bad, where);
}

/** Every count, with and without a comparison. `sub` gets the words that differ. */
function grid(name: string, setup: (i: number, count: number) => Setup | null, expected: (count: number, before: boolean) => [headline: string, sub: string], days: 7 | 30 | 90 = 30, counts = COUNTS): void {
  test(name, () => {
    for (const count of counts) for (const before of [true, false]) {
      const where = `${name}, ${count}, ${before ? "with" : "without"} a comparison`;
      const { headline, sub } = verdict(count, before, (i) => setup(i, count), days);
      readAloud(headline, where);
      readAloud(sub, where);
      assert.deepEqual([headline, sub], expected(count, before), where);
    }
  });
}

// ------------------------------------------------------------------ nothing measured

grid("all blocked", () => ({ spans: [["b", 0, THROUGH]], more: { status: "offline", lastError: FIREWALL } }),
  (c) => [c === 1 ? "Acme blocks our checks, so we cannot say if it was up." : `${all(c)} block our checks, so we cannot say if they were up.`, ""]);

grid("all paused", () => ({ spans: null, more: { disabled: true, status: "unknown" } }),
  (c) => [c === 1 ? "Acme is switched off, so there is nothing to report." : `${all(c)} are switched off, so there is nothing to report.`, ""]);

grid("no data", (i) => ({ spans: null, more: i === 0 ? {} : { disabled: true } }),
  (c) => [`We have no data for ${c === 1 ? "Acme" : `these ${n(c)} sites`} in these 30 days.`, ""]);

grid("no day measured well enough, but some hours", () => ({ spans: Array.from({ length: 62 }, (_, d): AbsoluteSpan => ["n", utc("2026-11-01") + d * DAY, utc("2026-11-01") + d * DAY + 13 * HOUR]) }),
  (c) => [`We could measure ${c === 1 ? "Acme" : `these ${n(c)} sites`} only part of the time in these 30 days.`, "We saw no outage in that time."]);

grid("added after the last count", () => ({ spans: null, more: { createdAt: THROUGH + MIN } }),
  (c) => [`${c === 1 ? "Acme is" : `${all(c)} are`} new, so there is nothing to report yet.`, ""]);

// ------------------------------------------------------------------ down now

grid("one down now, since the last count", (i) => (i === 0 ? { spans: [], more: { status: "offline" } } : null),
  (c) => ["Acme is down right now.", c === 1 ? "We saw no other outage in these 30 days." : `${some(c - 1, c)} had a clean month.`]);

grid("one down now, and counted", (i) => (i === 0 ? { spans: [down(BEFORE, 75), down("2026-12-08 09:31", 6), down("2026-12-31 13:32", 99)], more: { status: "offline" } } : null),
  (c) => ["Acme is down right now.", c === 1 // it may be more or less than before, so no comparison
    ? `Down time counted so far in these 30 days is at least 44 min, in 2 outages.`
    : `${some(c - 1, c)} had a clean month. All down time added up is at least 44 min.`]);

grid("three down now", (i) => (i < 3 ? { spans: [], more: { status: "offline" } } : null),
  (c) => [c === 1 ? "Acme is down right now." : `${some(Math.min(3, c), c)} are down right now.`,
    c === 1 ? "We saw no other outage in these 30 days." : `${some(Math.max(0, c - 3), c)} had a clean month.`]);

// ------------------------------------------------------------------ outages

grid("a joint event", (i) => (i < 5 ? { spans: [down(BEFORE + i * HOUR, 10), down(utc("2026-12-11 02:14") + i * MIN, 95 - i * 2)] } : null),
  (c, before) => {
    const k = Math.min(5, c);
    const sum = ["", "1 h 35 min", "3 h 8 min", "", "", "7 h 35 min"][k];
    const more = ["", "1 h 25 min", "2 h 48 min", "", "", "6 h 45 min"][k];
    if (c === 1) return ["Acme was down for about 1 h 35 min on 11 Dec.", before ? `That is ${more} more than in the 30 days before.` : ""];
    return [`${some(c - k, c)} had a clean month. ${c === 2 ? "Acme and Shop" : "Acme, Shop, Blog and 2 more"} went down together on 11 Dec, for up to 1 h 35 min.`,
      `All down time added up is about ${sum}${before ? `, ${more} more than in the 30 days before` : ""}.`];
  });

grid("two with outages of their own", (i) => (i === 0 ? { spans: [down("2026-12-08 09:31", 6), down("2026-12-17 14:02", 42)] } : i === 1 ? { spans: [down("2026-12-20 08:00", 9)] } : null),
  (c, before) => (c === 1
    ? ["Acme was down for about 48 min, in 2 outages.", before ? "There was no outage in the 30 days before." : ""]
    : [`${some(c - 2, c)} had a clean month. Acme was down longest, about 48 min.`, `All down time added up is about 57 min.${before ? " There was no outage in the 30 days before." : ""}`]));

grid("one outage", (i) => (i === 0 ? { spans: [down(BEFORE, 16), down("2026-12-18 06:40", 15)] } : null),
  (c, before) => (c === 1
    ? ["Acme was down for about 15 min on 18 Dec.", before ? "That is about the same as in the 30 days before." : ""]
    : [`${some(c - 1, c)} had a clean month. Acme was down for about 15 min.`, before ? "In all, that is about the same as in the 30 days before." : ""]));

grid("an outage of seconds", (i) => (i === 0 ? { spans: [down("2026-12-18 06:40", 0.5)] } : null),
  (c, before) => [c === 1 ? "Acme was down for under 1 min on 18 Dec." : `${some(c - 1, c)} had a clean month. Acme was down for under 1 min.`, before ? "There was no outage in the 30 days before." : ""]);

grid("everybody down, equally long, at other times", (i) => ({ spans: [down(START + HOUR + i * 20 * MIN, 5)] }),
  (c, before) => {
    const none = before ? "There was no outage in the 30 days before." : "";
    if (c === 1) return ["Acme was down for about 5 min on 2 Dec.", none];
    const sum: Record<number, string> = { 2: "10 min", 6: "30 min", 50: "4 h 10 min", 1000: "3 days 11 h" };
    return [`${some(0, c)} had a clean month. ${c === 2 ? "Acme and Shop" : `${n(c)} sites`} were each down for about 5 min.`, `All down time added up is about ${sum[c]}.${none ? ` ${none}` : ""}`];
  });

grid("an outage that began before the period", (i) => (i === 0 ? { spans: [["d", START - HOUR, START + 3 * HOUR]] } : null),
  (c, before) => [c === 1 ? `Acme was down for about 3 h, in an outage that began ${before ? "on 1 Dec" : "earlier"}.` : `${some(c - 1, c)} had a clean month. Acme was down for about 3 h.`,
    c === 1 ? "It ended on 2 Dec." : `Acme was already down when these 30 days began${before ? ", since 1 Dec" : ""}.`]);

// ------------------------------------------------------------------ no outage

grid("one not measured fully", (i) => (i === 0 ? { spans: [["n", utc("2026-12-05"), utc("2026-12-14")]] } : null),
  (c, before) => [c === 1 ? "We could not measure Acme on 9 of 30 days." : `${some(c - 1, c)} had a clean month.`,
    c === 1 ? "We saw no outage in the rest of the time." : `${before && c > 2 ? "There was no outage in the 30 days before either. " : ""}1 site could not be measured all the time.`]);

grid("nobody measured fully", () => ({ spans: [["n", utc("2026-12-05"), utc("2026-12-14")]] }),
  (c) => (c === 1 ? ["We could not measure Acme on 9 of 30 days.", "We saw no outage in the rest of the time."]
    : [`We saw no outage in these 30 days, but we have too little data to call ${c === 2 ? "either" : "any"} of these ${n(c)} sites clean.`,
      `${n(c)} sites could not be measured all the time.`]));

const BORN = utc("2026-12-26 10:00");
grid("everything added five days ago", () => ({ spans: [["n", 0, BORN]], more: { createdAt: BORN } }),
  (c) => [c === 1 ? "Acme has had no outage in the 5 days we have watched it." : `${all(c)} had no outage in 6 days.`, ""]);

const TODAY = utc("2026-12-31 09:00");
grid("everything added today", () => ({ spans: [["n", 0, TODAY]], more: { createdAt: TODAY } }),
  (c) => [c === 1 ? "Acme has had no outage since we started watching it on 31 Dec." : `${all(c)} are new. ${c === 2 ? "Neither" : "None"} of them has had an outage so far.`, ""]);

grid("all clean, after a month with an outage", (i) => (i === 0 ? { spans: [down(BEFORE, 75)] } : null),
  (c, before) => [c === 1 ? "Acme had a clean month." : `${all(c)} had a clean month.`, before ? `${c === 1 ? "Not one outage. " : ""}The 30 days before had about 1 h 15 min of down time.` : ""]);

grid("all clean, twice", () => null,
  (c, before) => [`${c === 1 ? "Acme" : all(c)} had a clean month.`, before ? (c === 1 ? "Not one outage, same as the 30 days before." : "There was no outage in the 30 days before either.") : ""]);

grid("a clean week", () => null,
  (c, before) => [`${c === 1 ? "Acme" : all(c)} had a clean week.`, before ? (c === 1 ? "Not one outage, same as the 7 days before." : "There was no outage in the 7 days before either.") : ""], 7);

grid("90 days", (i, c) => (i < c - 1 ? { spans: [down(START + HOUR + i * 20 * MIN, 6 + i)] } : null),
  (c, before) => {
    const none = before ? "There was no outage in the 90 days before." : "";
    if (c === 1) return ["Acme had no outage in 90 days.", before ? "Not one outage, same as the 90 days before." : ""];
    if (c === 2) return ["1 of 2 sites had no outage in 90 days. Acme was down for about 6 min.", none];
    return ["1 of 6 sites had no outage in 90 days. Mail was down longest, about 10 min.", `All down time added up is about 40 min.${none ? ` ${none}` : ""}`];
  }, 90, [1, 2, 6]);

// ------------------------------------------------------------------ single sentences

const headlineOf = (...args: Parameters<typeof verdict>): string => verdict(...args).headline;

test("none, when 'no outage' would say the opposite", () => {
  assert.match(headlineOf(6, false, (i) => ({ spans: [down(START + HOUR + i * 20 * MIN, 6 + i)] }), 90), /^None of 6 sites had 90 clean days\. Wiki was down longest/);
  assert.match(headlineOf(2, false, (i) => ({ spans: [down(START + HOUR + i * 20 * MIN, 6 + i)] }), 90), /^Neither site had 90 clean days\./);
});

test("the joint event leads from 60% of the worst monitor's down time", () => {
  const at = "2026-12-11 02:14";
  const own = (minutes: number) => (i: number): Setup | null => (i < 2 ? { spans: [down(at, 60)] } : i === 2 ? { spans: [down("2026-12-20 08:00", minutes)] } : null);
  assert.match(headlineOf(6, false, own(100)), /Acme and Shop went down together/);
  assert.match(headlineOf(6, false, own(101)), /Blog was down longest, about 1 h 41 min/);
});

test("equal times share the line, up to three by name", () => {
  const tie = (k: number) => (i: number): Setup | null => (i < k ? { spans: [down(START + HOUR + i * 20 * MIN, 5)] } : i === 5 ? { spans: [down(START + 300 * MIN, 1)] } : null);
  assert.match(headlineOf(50, false, tie(2)), /Acme and Shop were down longest, about 5 min each\.$/);
  const exact = (i: number): Setup | null => (i < 3 ? { spans: [down(START + HOUR + i * 20 * MIN, 5)] } : null);
  assert.match(headlineOf(50, false, exact), /Acme, Blog and Shop were each down for about 5 min\.$/);
});

test("no word about the days before when they had an outage we left out", () => {
  const evening: AbsoluteSpan = down("2026-12-01 20:00", 30); // after the cut at 14:10
  const now = down("2026-12-18 06:40", 15);
  const sub = (count: number, ...spans: AbsoluteSpan[]) => verdict(count, true, (i) => (i === 0 ? { spans } : null)).sub;
  for (const count of [1, 6]) {
    assert.equal(sub(count, evening), "");
    assert.equal(sub(count, evening, now), "");
    assert.match(sub(count, evening, now, down(BEFORE, 75)), /1 h less than in the 30 days before\.$/);
  }
});

test("a joint event of seconds", () => {
  assert.match(headlineOf(6, false, (i) => (i < 2 ? { spans: [down("2026-12-11 02:14", 0.5)] } : null)), /went down together on 11 Dec, for under 1 min\.$/);
});

test("young and new monitors are named as such", () => {
  const ages = [THROUGH - 10 * DAY, THROUGH - 9 * DAY, THROUGH - 5 * HOUR];
  const born = (k: number) => (i: number): Setup | null => (i < k ? { spans: [["n", 0, ages[i]]], more: { createdAt: ages[i] } } : null);
  const three = verdict(50, false, born(3));
  assert.equal(three.headline, "49 of 50 sites had a clean month.");
  assert.equal(three.sub, "1 site is less than a day old, too new to judge. 2 sites were added in that time and count from then.");
  assert.equal(verdict(50, false, born(1)).sub, "1 site was added in that time and counts from then.");
});

test("one monitor: gaps, blocks and earlier outages are told", () => {
  const sub = (spans: AbsoluteSpan[], more: Partial<Website> = {}) => verdict(1, false, () => ({ spans, more }));
  assert.equal(sub([["b", utc("2026-12-22"), THROUGH]], { status: "offline", lastError: FIREWALL }).sub,
    "We saw no outage in the rest of the time. It blocks our checks. Once it lets our addresses through, we can measure it again.");
  assert.equal(sub([["n", utc("2026-12-05"), utc("2026-12-14")], down("2026-12-20", 15)]).sub, "We could not measure it all the time.");
  assert.equal(sub([["d", START - HOUR, START + HOUR], down("2026-12-20", 15)]).headline, "Acme was down for about 1 h 15 min, in 2 outages.");
  assert.equal(sub([["d", 0, THROUGH]]).headline, "Acme was down for all of these 30 days, in an outage that began earlier.");
  const nights = Array.from({ length: 30 }, (_, d): AbsoluteSpan => ["n", START + d * DAY, START + d * DAY + 6 * HOUR]);
  assert.equal(sub(nights).headline, "We could measure Acme only part of the time in these 30 days.");
  assert.equal(sub(nights).sub, "We saw no outage in that time.");
});

test("chosen dates in the past", () => {
  const past = (more: Partial<Website>, spans: AbsoluteSpan[] | null, to = "2026-12-10", from = "2026-12-10") =>
    text(model({ through: THROUGH, spans: { a: spans }, more: { a: { name: "Acme", ...more } }, period: { from, to } }).headline);
  assert.equal(past({}, []), "Acme had a clean day.");
  assert.equal(past({ createdAt: utc("2026-12-20") }, null), "We were not watching Acme yet at that time.");
  assert.equal(past({}, [["b", utc("2026-12-09"), utc("2026-12-12")]]), "Acme blocked our checks, so we cannot say if it was up.");
  assert.equal(past({}, [["n", utc("2026-12-09"), utc("2026-12-12")]]), "We have no data for Acme in this period.");
  assert.equal(past({ createdAt: utc("2026-12-10 12:00") }, [["n", 0, utc("2026-12-10 12:00")]]), "Acme had no outage after we started watching it on 10 Dec.");
  assert.equal(past({ status: "offline" }, [], "2026-12-14", "2026-12-01"), "Acme had no outage in 14 days.");
});

test("an outage cut by the end of a past range is 'at least', never a final length", () => {
  const past = (spans: Record<string, AbsoluteSpan[]>, endDay: string | null = "2026-09-10") => {
    const m = model({ through: THROUGH, loaded: endDay ? 62 : 181, endDay: endDay ?? undefined, spans, period: { from: "2026-09-04", to: "2026-09-10" } });
    readAloud(text(m.headline), "cut");
    readAloud(text(m.sub), "cut");
    return { m, line: [text(m.headline), text(m.sub)] };
  };
  const long = down("2026-09-10 20:00", 600);
  const before = (minutes: number) => down("2026-08-30 08:00", minutes);
  assert.deepEqual(past({ Acme: [long] }).line, ["Acme was down for at least 4 h on 10 Sep.", "It was still down when these days ended. There was no outage in the 7 days before."]);
  assert.equal(past({ Acme: [long] }).m.rows[0].attention[0].text, "Down at least 4 h on 10 Sep");
  assert.equal(past({ Acme: [long] }).m.rows[0].outages[0].ongoing, false, "we do not know that it is still down");
  assert.equal(past({ Acme: [long, before(60)] }).line[1], "It was still down when these days ended. That is at least 3 h more than in the 7 days before.");
  assert.equal(past({ Acme: [long, before(300)] }).line[1], "It was still down when these days ended.", "it may be more or less");
  assert.equal(past({ Acme: [long] }, null).line[0], "Acme was down for at least 4 h on 10 Sep.", "the same answer when the days after it are loaded");

  const two = past({ Acme: [long], Shop: [down("2026-09-06 08:00", 30)], Blog: [] }).line;
  assert.deepEqual(two, ["1 of 3 sites had a clean week. Acme was down longest, at least 4 h.", "All down time added up is at least 4 h 30 min. There was no outage in the 7 days before."]);
  assert.match(past({ Acme: [long], Shop: [down("2026-09-06 08:00", 300)], Blog: [] }).line[0], /Shop was down for about 5 h\.$/, "Acme may have been down longer");
  assert.match(past({ Acme: [long], Shop: [down("2026-09-10 20:02", 600)], Blog: [] }).line[0], /Acme and Shop went down together on 10 Sep, for at least 4 h\.$/);
  assert.match(past({ Acme: [down("2026-09-05 20:00", 90), down("2026-09-10 23:00", 90)], Shop: [down("2026-09-05 20:02", 30)], Blog: [] }).line[0], /for up to 1 h 30 min\.$/, "another outage was cut, not this one");
});

test("at least never rounds up", () => {
  assert.equal(atLeast(10 * MIN + 59_000), "at least 10 min");
  assert.equal(atLeast(71 * HOUR + 50 * MIN), "at least 2 days 23 h");
  assert.equal(atLeast(20_000), "an unknown time");
});

test("noun, missing names, and nothing to show", () => {
  const two = (more: Partial<Website>) => text(model({ through: THROUGH, loaded: 30, spans: { a: [], b: [] }, more: { a: more } }).headline);
  assert.equal(two({ type: undefined }), "Both sites had a clean month.");
  assert.equal(two({ type: "ping" }), "Both monitors had a clean month.");
  assert.equal(text(model({ through: THROUGH, spans: { a: [] }, more: { a: { name: " " } } }).headline), "https://a.example had a clean month.");
  assert.equal(text(model({ through: THROUGH, spans: {} }).headline), "There are no monitors here.");
  const dom = { type: "domain" } as const;
  assert.equal(text(model({ through: THROUGH, spans: { a: null }, more: { a: dom } }).headline), "We only watch when this domain expires, so there is no down time to report.");
});

test("a difference under 2 minutes is no difference", () => {
  const say = (now: number, was: number) => text(compared(now, was, 30));
  const sec = 1000;
  assert.equal(say(119 * sec, 0), "about the same as in the 30 days before");
  assert.equal(say(0, 119 * sec), "about the same as in the 30 days before");
  assert.equal(say(120 * sec, 0), "2 min more than in the 30 days before");
  assert.equal(say(0, 120 * sec), "2 min less than in the 30 days before");
  assert.equal(text(compared(HOUR, 0, 1)), "1 h more than the day before");
});

test("links never swallow a space", () => {
  const { m } = verdict(50, true, (i) => (i < 3 ? { spans: [down(START + i * HOUR, 6 + i)] } : i === 4 ? { spans: null } : null));
  for (const p of [...m.headline, ...m.sub]) if (p.action) assert.equal(p.text, p.text.trim());
});

test("down time that came from our side counts, and is not called an outage of the monitor", () => {
  const from = utc("2026-12-05");
  const to = utc("2026-12-07");
  const late = utc("2026-12-20");
  const build = (causes: Record<string, CauseCode[]>) => {
    const spans = Object.fromEntries(Object.entries(causes).map(([id, list]) => [id, list.map((_, i): AbsoluteSpan => (i ? ["d", late, late + 10 * MIN] : ["d", from, to]))]));
    const through = utc("2026-12-31 14:10");
    const report = { ...makeReport({ through, spans }), factsThroughMs: through };
    for (const [id, list] of Object.entries(causes)) {
      report.checks[id].outages = list.map((cause, i) => ({
        start: report.checks[id].spans[i][1], firstFailure: null, cause, statusCode: null, region: "vps-eu-1", peer: null, alertSent: null, ips: [], org: null, cdn: null,
      }));
    }
    const m = buildReportModel({ report, checks: Object.keys(causes).map((id) => makeCheck(id, { name: id })), period: { days: 30 }, scope: { kind: "all" }, nowMs: through + 15 * MIN });
    return { m, line: `${text(m.headline)} ${text(m.sub)}` };
  };
  const why = "Such an address is not on the public internet, or it is one of our own servers.";
  const ping = build({ Ping: ["target_not_allowed"] });
  assert.match(ping.line, /^Ping counts as down for about (2 days|48 h) /);
  assert.ok(ping.line.includes(`We do not check Ping. ${why}`), ping.line);
  assert.equal(ping.m.rows[0].downMs, 2 * DAY, "the number stays");
  assert.match(ping.m.rows[0].attention[0].text, /^Counts as down .*: we do not check this address$/);
  assert.ok(build({ Ping: ["our_error"] }).line.includes("The outage of Ping began with an error in our monitoring."));
  assert.ok(build({ Ping: ["our_error", "timeout"] }).line.includes("Most of the down time of Ping is from outages that began with an error in our monitoring."));
  assert.ok(build({ Ping: ["target_not_allowed", "timeout"] }).line.includes(`Most of the down time of Ping is from outages that began at an address we do not check. ${why}`));
  for (const cause of ["timeout", "other", "from_the_future"] as CauseCode[]) {
    const { line } = build({ Ping: [cause] });
    assert.match(line, /^Ping was down for /);
    assert.doesNotMatch(line, /our monitoring|We do not check/);
  }
  const two = build({ Ping: ["target_not_allowed", "target_not_allowed"], Shop: ["timeout"] });
  assert.doesNotMatch(two.line, /Ping was down|Ping and Shop were/);
  assert.ok(two.line.includes(`We do not check Ping. ${why}`));
  assert.ok(build({ Ping: ["our_error", "our_error"] }).line.includes("All outages of Ping began with an error in our monitoring."));
  assert.match(build({ Ping: ["target_resolves_private"] }).line, /^Ping was down for /);
  const both = build({ Ping: ["our_error"], Shop: ["our_error"] });
  assert.match(both.line, /Ping and Shop count as down together on 5 Dec/);
  assert.ok(both.line.includes("The outages of Ping and Shop began with an error in our monitoring."));
});

test("right now and still look only at the outage that is running", () => {
  const through = utc("2026-12-31 14:10");
  const early: AbsoluteSpan = ["d", utc("2026-12-10"), utc("2026-12-10 05:00")];
  const running: AbsoluteSpan = ["d", through - HOUR, through];
  interface Monitor { causes: CauseCode[]; spans?: AbsoluteSpan[]; changed?: number; status?: "online" }
  const build = (all: Record<string, Monitor>) => {
    const report = { ...makeReport({ through, spans: Object.fromEntries(Object.entries(all).map(([id, m]) => [id, m.spans ?? [early, running]])) }), factsThroughMs: through };
    for (const [id, { causes }] of Object.entries(all)) {
      report.checks[id].outages = causes.map((cause, i) => ({
        start: report.checks[id].spans[i][1], firstFailure: null, cause, statusCode: null, region: null, peer: null, alertSent: null, ips: [], org: null, cdn: null,
      }));
    }
    const checks = Object.entries(all).map(([id, m]) => makeCheck(id, { name: id, status: m.status ?? "offline", lastStatusChange: m.changed ?? through - HOUR }));
    const built = buildReportModel({ report, checks, period: { days: 30 }, scope: { kind: "all" }, nowMs: through + 15 * MIN });
    return { head: text(built.headline), sub: text(built.sub), look: built.rows[0].attention.map((a) => a.text) };
  };
  const real = build({ A: { causes: ["our_error", "timeout"] } });
  assert.equal(real.head, "A is down right now.");
  assert.match(real.look[0], /^Down now, since /);
  const ours = build({ A: { causes: ["timeout", "our_error"] } });
  assert.equal(ours.head, "A counts as down right now.");
  assert.match(ours.look[0], /^Counts as down now, since /);
  assert.equal(build({ A: { causes: ["our_error"], spans: [early], changed: through + MIN } }).head, "A is down right now.", "not counted yet");
  assert.equal(build({ A: { causes: ["our_error", "our_error"], changed: through + MIN } }).head, "A is down right now.", "a new one since the last count");
  assert.match(build({ A: { causes: ["our_error", "timeout"], status: "online" } }).sub, /It was still down at /);
  assert.match(build({ A: { causes: ["timeout", "our_error"], status: "online" } }).sub, /It still counted as down at /);

  const pair = (a: CauseCode, b: CauseCode): string => build({ A: { causes: ["timeout", a] }, B: { causes: ["timeout", b] } }).head;
  assert.equal(pair("our_error", "our_error"), "Both sites count as down right now.");
  assert.equal(pair("our_error", "timeout"), "Both sites are down right now.", "one of them is really down");
});

test("monitors that were down equally long only count as down when all of them are ours", () => {
  const say = (a: CauseCode, b: CauseCode): string => {
    const through = utc("2026-12-31 14:10");
    const report = { ...makeReport({ through, spans: { A: [["d", utc("2026-12-05"), utc("2026-12-05 02:00")]], B: [["d", utc("2026-12-09"), utc("2026-12-09 02:00")]] } }), factsThroughMs: through };
    for (const [id, cause] of [["A", a], ["B", b]] as const) {
      report.checks[id].outages = [{ start: report.checks[id].spans[0][1], firstFailure: null, cause, statusCode: null, region: null, peer: null, alertSent: null, ips: [], org: null, cdn: null }];
    }
    return text(buildReportModel({ report, checks: [makeCheck("A"), makeCheck("B")], period: { days: 30 }, scope: { kind: "all" }, nowMs: through }).headline);
  };
  assert.match(say("our_error", "our_error"), /A and B each count as down for about 2 h\.$/);
  assert.match(say("our_error", "timeout"), /A and B were each down for about 2 h\.$/);
});
