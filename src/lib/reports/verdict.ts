// The sentence at the top of the page, and the line under it. The first case that fits wins.

import { formatAbout, formatCount, formatDate, formatDuration, formatNumber, joinNames } from "./format.ts";
import type { MonitorRow, OutageEvent, Period, VerdictPart } from "./model-types";
import { DAY, nameOf } from "./spans.ts";
import {
  allOf, atLeast, canCompare, compared, daysBefore, good, goodAfterNone, inDaysBefore, inThese, joinSentences, openSheet, roughly, someOf, theseMonitors, upTo, type Noun, type Sentence,
} from "./words.ts";

const MAX_NAMES = 3;
/** A joint event leads when its longest outage is at least this share of the worst monitor's down time. */
const JOINT_SHARE = 0.6;

/** A row, plus what the verdict needs to know and the cards do not. */
export interface VerdictRow {
  row: MonitorRow;
  bornMs: number;
  /** One of its counted outages was cut short by the end of the loaded days, so its down time is a lower limit. */
  cut: boolean;
  downNow: boolean;
  paused: boolean;
  blocksNow: boolean;
  /** Time the monitor existed in the period, and how much of it we could not measure. */
  livedMs: number;
  blockedMs: number;
  noDataMs: number;
  /** When an outage from before the period ended. */
  ranInUntilMs: number | null;
  /**
   * It was also down in the days before in a way the comparison leaves out:
   * later in the day than the cut, or from an outage that began even earlier.
   * "No outage in the 30 days before" would then not be true.
   */
  downBeforeUncounted: boolean;
}

export interface VerdictInput {
  rows: readonly VerdictRow[];
  noun: Noun;
  period: Period;
  previous: Period | null;
  /** The period runs up to now. */
  live: boolean;
  /** As in the model: sorted, filtered. */
  events: readonly OutageEvent[];
  timeZone: string;
  /** Monitors in the filter that only watch when a domain expires. */
  domainOnly?: number;
}
export interface Verdict { headline: VerdictPart[]; sub: VerdictPart[] }

const measuredMs = (r: VerdictRow): number => r.livedMs - r.blockedMs - r.noDataMs;
const barelyMeasured = (r: VerdictRow): boolean => (r.blockedMs + r.noDataMs) * 10 > r.livedMs;
const nothingMeasured = (r: VerdictRow): boolean => r.row.status !== "down" && r.row.measuredDays === 0;
const plain = (text: string): Sentence => [{ text }];

export function buildVerdict(i: VerdictInput): Verdict {
  if (!i.rows.length) return { headline: plain(emptyText(i.domainOnly ?? 0)), sub: [] };
  if (i.rows.every(nothingMeasured)) return nothing(i);
  const { headline, sub } = i.rows.length === 1 ? one(i, i.rows[0]) : many(i);
  return { headline: joinSentences(headline), sub: joinSentences(sub) };
}

function emptyText(domainOnly: number): string {
  if (!domainOnly) return "There are no monitors here.";
  return `We only watch when ${domainOnly === 1 ? "this domain expires" : "these domains expire"}, so there is no down time to report.`;
}

// ---------------------------------------------------------------- no measured day

function nothing({ rows, noun, period, live }: VerdictInput): Verdict {
  const { n } = period;
  const solo = rows.length === 1;
  const who = solo ? nameOf(rows[0].row.check) : allOf(rows.length, noun);
  const them = solo ? who : theseMonitors(rows.length, noun);
  const say = (text: string, sub = ""): Verdict => ({ headline: plain(text), sub: sub ? plain(sub) : [] });

  if (rows.every((r) => r.livedMs <= 0)) {
    return say(live ? `${who} ${solo ? "is" : "are"} new, so there is nothing to report yet.` : `We were not watching ${them} yet at that time.`);
  }
  if (rows.every((r) => r.blockedMs > 0 && r.blockedMs >= r.noDataMs)) {
    const block = rows.every((r) => r.blocksNow) ? (solo ? "blocks" : "block") : "blocked";
    return say(`${who} ${block} our checks, so we cannot say if ${solo ? "it was" : "they were"} up.`);
  }
  if (rows.every((r) => measuredMs(r) <= 0)) {
    if (rows.every((r) => r.paused)) return say(`${who} ${solo ? "is" : "are"} paused, so there is nothing to report.`);
    return say(`We have no data for ${them} ${inThese(n)}.`);
  }
  return say(`We could measure ${them} only part of the time ${inThese(n)}.`, "We saw no outage in that time.");
}

// ---------------------------------------------------------------- one monitor

interface Lines { headline: Sentence[]; sub: Sentence[] }

function one(i: VerdictInput, r: VerdictRow): Lines {
  const { period: { n, toMs }, timeZone } = i;
  const { row } = r;
  const name = nameOf(row.check);
  const total: VerdictPart = { text: roughly(row.downMs, r.cut), action: { type: "goto", card: "outages" } };
  const before = row.previousDownMs;
  const comparison = (): Sentence[] => {
    if (before === null || (before === 0 && r.downBeforeUncounted)) return [];
    if (before === 0) return [plain(`There was no outage ${inDaysBefore(n)}.`)];
    return canCompare(row.downMs, before, r.cut) ? [[{ text: "That is " }, ...compared(row.downMs, before, n, r.cut), { text: "." }]] : [];
  };
  const earlier = r.ranInUntilMs !== null && r.ranInUntilMs < toMs
    ? plain(`An outage that began earlier and ended on ${formatDate(r.ranInUntilMs, timeZone)} is not counted here.`) : [];
  const gaps = barelyMeasured(r) ? plain("We could not measure it all the time.") : [];

  if (r.downNow) {
    const headline = [plain(`${name} is down right now.`)];
    if (row.outages.length) {
      const counted: Sentence = [
        { text: `Down time counted so far ${inThese(n)} is ` }, total,
        { text: row.outages.length > 1 ? `, in ${formatCount(row.outages.length, "outage")}.` : "." },
      ];
      return { headline, sub: [counted, ...comparison(), earlier, gaps] };
    }
    return { headline, sub: r.ranInUntilMs === null ? [plain(`We saw no other outage ${inThese(n)}.`), gaps] : [] };
  }

  if (row.outages.length) {
    return {
      headline: [[
        { text: `${name} was down for ` }, total,
        { text: row.outages.length > 1 ? `, in ${formatCount(row.outages.length, "outage")}.` : ` on ${formatDate(row.outages[0].startMs, timeZone)}.` },
      ]],
      sub: [...comparison(), earlier, gaps],
    };
  }

  if (r.ranInUntilMs !== null) {
    if (r.ranInUntilMs >= toMs) return { headline: [plain(`${name} was down for all of ${n === 1 ? "this day" : `these ${n} days`}, in an outage that began earlier.`)], sub: [] };
    return { headline: [plain(`${name} had no new outage ${inThese(n)}.`), plain(`One that began earlier ended on ${formatDate(r.ranInUntilMs, timeZone)}.`)], sub: [gaps] };
  }

  if (row.status === "unmeasured") {
    const missed = n - row.measuredDays;
    const blocks = r.blocksNow ? plain("It blocks our checks. Once it lets our addresses through, we can measure it again.") : [];
    const headline: Sentence = missed > 0
      ? [{ text: `We could not measure ${name} on ` }, { text: `${missed} of ${n} days`, action: { type: "goto", card: "record" } }, { text: "." }]
      : plain(`We could measure ${name} only part of the time ${inThese(n)}.`);
    return { headline: [headline], sub: [plain(`We saw no outage in ${missed > 0 ? "the rest of the time" : "that time"}.`), blocks] };
  }

  const clean = openSheet("clean");
  if (r.bornMs > i.period.fromMs) {
    const age = Math.floor((toMs - r.bornMs) / DAY);
    const has = i.live ? "has had" : "had";
    const since = i.live && age >= 2 ? ` in the ${age} days we have watched it.` : ` ${i.live ? "since" : "after"} we started watching it on ${formatDate(r.bornMs, timeZone)}.`;
    return { headline: [[{ text: `${name} ${has} ` }, { text: "no outage", action: clean }, { text: since }]], sub: [gaps] };
  }
  const sub: Sentence[] = before === null || r.downBeforeUncounted ? []
    : before === 0 ? [plain(`Not one outage, same as ${daysBefore(n)}.`)]
      : [plain("Not one outage."), [
        { text: `${capital(daysBefore(n))} had ` }, { text: formatAbout(before), action: openSheet("compare") }, { text: " of down time." },
      ]];
  return { headline: [[{ text: `${name} ` }, { text: good(n), action: clean }, { text: "." }]], sub };
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// ---------------------------------------------------------------- several monitors

function many(i: VerdictInput): Lines {
  const { rows, noun } = i;
  const down = rows.filter((r) => r.row.outages.length).sort((a, b) => b.row.downMs - a.row.downMs);
  const downNow = rows.filter((r) => r.downNow);
  const sub: Sentence[] = [];
  const headline: Sentence[] = [];
  if (downNow.length) {
    headline.push(downNow.length === 1
      ? [{ text: nameOf(downNow[0].row.check), action: { type: "scope", scope: { kind: "check", id: downNow[0].row.check.id } } }, { text: " is down right now." }]
      : [{ text: someOf(downNow.length, rows.length, noun), action: { type: "goto", card: "record" } }, { text: " are down right now." }]);
    sub.push(cleanLine(i));
  } else {
    headline.push(cleanLine(i));
    if (down.length) headline.push(jointLine(i, down[0]) ?? worstLine(i, down));
  }
  sub.push(...totals(i, down, downNow.length > 0), ...footnotes(i));
  return { headline, sub };
}

/** "47 of 50 sites had a clean month." */
function cleanLine({ rows, noun, period: { n } }: VerdictInput): Sentence {
  const clean = rows.filter((r) => r.row.status === "clean").length;
  const action = openSheet("clean");
  if (clean) return [{ text: someOf(clean, rows.length, noun), action }, { text: ` ${good(n)}.` }];
  if (rows.some((r) => r.row.status === "down")) return [{ text: someOf(0, rows.length, noun), action }, { text: ` ${goodAfterNone(n)}.` }];
  // Nobody went down. "None had a clean month" would sound as if they did.
  if (rows.every((r) => r.row.status === "new")) {
    return plain(`${allOf(rows.length, noun)} are new. ${rows.length === 2 ? "Neither" : "None"} of them has had an outage so far.`);
  }
  return plain(`We saw no outage ${inThese(n)}, but we have too little data to call ${rows.length === 2 ? "either" : "any"} of ${theseMonitors(rows.length, noun)} clean.`);
}

/** "A, B and C went down together on 11 Dec, for up to 1 h 35 min." Says nothing about why. */
function jointLine(i: VerdictInput, worst: VerdictRow): Sentence | null {
  const event = i.events.find((e) => e.outages.length > 1);
  if (!event || event.longestMs < worst.row.downMs * JOINT_SHARE) return null;
  const nameById = new Map(i.rows.map((r) => [r.row.check.id, nameOf(r.row.check)]));
  const cut = event.outages.some((o) => i.rows.some((r) => r.cut && r.row.check.id === o.checkId && r.row.outages[r.row.outages.length - 1].id === o.id));
  const names = event.outages.map((o) => nameById.get(o.checkId) ?? "");
  return [
    { text: `${joinNames(names, MAX_NAMES)} went down together on ${formatDate(event.startMs, i.timeZone)}, for ` },
    { text: cut ? atLeast(event.longestMs) : upTo(event.longestMs), action: { type: "event", id: event.id } }, { text: "." },
  ];
}

/** "Shop was down longest, about 48 min." `down` is sorted, most first. */
function worstLine({ noun }: VerdictInput, down: readonly VerdictRow[]): Sentence {
  const worst = down[0].row;
  const time = formatDuration(worst.downMs);
  const anyCut = down.some((r) => r.cut);
  const tied = anyCut ? [down[0]] : down.filter((r) => formatDuration(r.row.downMs) === time);
  // Somebody else may have been down longer than we can see.
  const longest = down.length > 1 && (!anyCut || down[0].cut && down.filter((r) => r.cut).length === 1);
  if (tied.length === 1) {
    return [
      { text: `${nameOf(worst.check)} was down ${longest ? "longest, " : "for "}` },
      { text: roughly(worst.downMs, down[0].cut), action: { type: "scope", scope: { kind: "check", id: worst.check.id } } }, { text: "." },
    ];
  }
  const names = joinNames(tied.map((r) => nameOf(r.row.check)), MAX_NAMES);
  const about: VerdictPart = { text: formatAbout(worst.downMs), action: { type: "goto", card: "outages" } };
  if (tied.length < down.length) return [{ text: `${names} were down longest, ` }, about, { text: " each." }];
  const who = tied.length > MAX_NAMES ? `${formatNumber(tied.length)} ${noun}s` : names;
  return [{ text: `${who} were each down for ` }, about, { text: "." }];
}

function totals({ rows, period: { n }, previous }: VerdictInput, down: readonly VerdictRow[], downNow: boolean): Sentence[] {
  const now = down.reduce((sum, r) => sum + r.row.downMs, 0);
  const before = previous ? rows.reduce((sum, r) => sum + (r.row.previousDownMs ?? 0), 0) : null;
  const compare = openSheet("compare");
  const cut = down.some((r) => r.cut);
  const uncounted = rows.some((r) => r.downBeforeUncounted);
  if (!down.length) {
    if (before === null || uncounted || rows.some((r) => r.row.status === "down")) return [];
    return before === 0 ? [plain(`There was no outage ${inDaysBefore(n)} either.`)]
      : [[{ text: `${capital(daysBefore(n))} had ` }, { text: formatAbout(before), action: compare }, { text: " of down time." }]];
  }
  const noneBefore = before === 0 && !uncounted ? [plain(`There was no outage ${inDaysBefore(n)}.`)] : [];
  // The headline has named the only one already, with its time.
  const comparison = before && canCompare(now, before, cut) ? compared(now, before, n, cut) : null;
  if (down.length === 1 && !downNow) return comparison ? [[{ text: "In all, that is " }, ...comparison, { text: "." }]] : noneBefore;
  const sum: Sentence = [{ text: "All down time added up is " }, { text: roughly(now, cut), action: compare }];
  return [[...sum, ...(comparison ? [{ text: ", " }, ...comparison] : []), { text: "." }], ...noneBefore];
}

/** What the count of clean monitors leaves open. */
function footnotes({ rows, noun, period, timeZone }: VerdictInput): Sentence[] {
  const out: Sentence[] = [];
  const clean = openSheet("clean");
  const ranIn = rows.filter((r) => r.ranInUntilMs !== null && !r.row.outages.length && !r.downNow);
  if (ranIn.length) {
    out.push(plain(ranIn.length === 1
      ? `${nameOf(ranIn[0].row.check)} was still down on ${formatDate(period.fromMs, timeZone)}, from an outage that began earlier.`
      : `${formatCount(ranIn.length, noun)} were still down on ${formatDate(period.fromMs, timeZone)}, from outages that began earlier.`));
  }
  const unmeasured = rows.filter((r) => r.row.status === "unmeasured").length;
  if (unmeasured) out.push([{ text: formatCount(unmeasured, noun), action: clean }, { text: " could not be measured fully." }]);
  const fresh = rows.filter((r) => r.row.status === "new").length;
  if (fresh && fresh < rows.length) out.push([{ text: formatCount(fresh, noun), action: clean }, { text: ` ${fresh === 1 ? "is" : "are"} less than a day old, too new to judge.` }]);
  const young = rows.filter((r) => r.row.status === "clean" && r.row.cells[0]?.fresh).length;
  if (young) out.push([{ text: formatCount(young, noun), action: clean }, { text: young === 1 ? " was added in that time and counts from then." : " were added in that time and count from then." }]);
  return out;
}
