// The sentence at the top of the page, and the line under it. The first case that fits wins.

import { allOurs, ourCause, type OurCause, type OurShare } from "./cause-words.ts";
import { formatAbout, formatCount, formatDate, formatDuration, formatNumber, joinNames } from "./format.ts";
import type { MonitorRow, OutageEvent, Period, VerdictPart } from "./model-types";
import { DAY, nameOf } from "./spans.ts";
import {
  allOf, atLeast, began, canCompare, compared, daysBefore, good, goodAfterNone, inDaysBefore, inThese, joinSentences, openSheet, roughly, someOf, theseMonitors, upTo, type Noun, type Sentence,
} from "./words.ts";

const MAX_NAMES = 3;
/** A joint event leads when its longest outage is at least this share of the worst monitor's down time. */
const JOINT_SHARE = 0.6;

/** A row, plus what the verdict needs to know and the cards do not. */
export interface VerdictRow {
  row: MonitorRow;
  bornMs: number;
  downNow: boolean;
  paused: boolean;
  blocksNow: boolean;
  /** Time the monitor existed in the period, and how much of it we could not measure. */
  livedMs: number;
  blockedMs: number;
  noDataMs: number;
  /** Down from the first to the last moment of it. */
  wholePeriod: boolean;
  /** Down at the last moment of the period. */
  onAtEnd: boolean;
  /** Most of its down time was a failure on our side. It counts, but it does not say that it was down. */
  ours?: OurShare | null;
  /** The outage that is running now, or at the end of the period, began with a failure on our side. */
  nowOurs?: boolean;
  endOurs?: boolean;
}

export interface VerdictInput {
  rows: readonly VerdictRow[];
  noun: Noun;
  period: Period;
  previous: Period | null;
  /** The period runs up to now. */
  live: boolean;
  /** When we last counted: "14:10". */
  countedTo: string;
  /** Monitors left out because they were added after the period. */
  addedLater?: number;
  /** We did not see this outage begin or end. */
  isLowerLimit: (outage: OutageEvent["outages"][number]) => boolean;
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
/** Some of it is missing, more than a check or two. */
const notAll = (r: VerdictRow): boolean => r.row.measuredDays < r.row.cells.length || (r.blockedMs + r.noDataMs) * 100 > r.livedMs;
const plain = (text: string): Sentence => [{ text }];
/** "was down", or "counts as down" when the failure was on our side. */
const wasDown = (r: VerdictRow): string => (r.ours ? "counts as down" : "was down");
interface Lines { headline: Sentence[]; sub: Sentence[] }

export function buildVerdict(i: VerdictInput): Verdict {
  if (!i.rows.length) return { headline: plain(emptyText(i.domainOnly ?? 0)), sub: [] };
  if (i.period.n === 0) return noDays(i);
  const later = laterNote(i);
  const { headline, sub } = i.rows.every(nothingMeasured) ? withFailed(nothing(i), i) : i.rows.length === 1 ? one(i, i.rows[0]) : many(i);
  return { headline: joinSentences(headline), sub: joinSentences([...sub, later]) };
}

/** Nothing of the chosen days is counted: today just after midnight, or days from before the history. */
function noDays({ rows, live, countedTo }: VerdictInput): Verdict {
  if (!live) return { headline: plain("We have no history for these days."), sub: [] };
  const now = rows.filter((r) => r.downNow);
  const sub = now.length ? plain(`${now.length === 1 ? `${nameOf(now[0].row.check)} is` : `${formatNumber(now.length)} monitors are`} down right now.`) : [];
  return { headline: plain("Nothing is counted for this day yet."), sub: joinSentences([plain(`We have counted up to ${countedTo}.`), sub]) };
}

/** "Our checks of Acme failed after 14:10, not counted yet." It does not say why: an outage and a block look the same here. */
function failedNote({ rows, noun, countedTo }: VerdictInput): Sentence {
  const failed = rows.filter((r) => r.row.uncounted === "failed");
  if (!failed.length) return [];
  const whose = rows.length === 1 ? "" : ` of ${failed.length === 1 ? nameOf(failed[0].row.check) : formatCount(failed.length, noun)}`;
  return plain(`Our checks${whose} ${rows.length === 1 && rows[0].row.downMs ? "also " : ""}failed after ${countedTo}, not counted yet.`);
}

const withFailed = ({ headline, sub }: Lines, i: VerdictInput): Lines => ({ headline, sub: [...sub, failedNote(i)] });

/** " up to 14:10" when our checks failed after that, so "clean" claims nothing about later. */
const upToCount = (rows: readonly VerdictRow[], countedTo: string): string => (rows.some((r) => r.row.uncounted === "failed") ? ` up to ${countedTo}` : "");

const laterNote = ({ addedLater = 0, noun }: VerdictInput): Sentence =>
  addedLater ? plain(`${formatCount(addedLater, `other ${noun}`)} ${addedLater === 1 ? "was" : "were"} added later.`) : [];

function emptyText(domainOnly: number): string {
  if (!domainOnly) return "There are no monitors here.";
  return `We only watch when ${domainOnly === 1 ? "this domain expires" : "these domains expire"}, so there is no down time to report.`;
}

/** What the down time of these is worth when it began with us. We only know how an outage began, not why it went on. One line per kind, for every monitor it is true for. */
function oursNotes(rows: readonly VerdictRow[]): Sentence[] {
  return (["target_not_allowed", "our_error"] as const).flatMap((cause) => [true, false].flatMap((all) => {
    const own = rows.filter((r) => r.ours?.cause === cause && r.ours.all === all);
    return own.length ? [plain(oursNote(cause, all, own))] : [];
  }));
}

function oursNote(cause: OurCause, all: boolean, rows: readonly VerdictRow[]): string {
  const who = joinNames(rows.map((r) => nameOf(r.row.check)), MAX_NAMES);
  const most = `Most of the down time of ${who} is from outages that began`;
  if (cause === "our_error") {
    const which = rows.length > 1 ? "The outages" : rows[0].row.outages.length > 1 ? "All outages" : "The outage";
    return `${all ? `${which} of ${who} began` : most} with an error in our monitoring.`;
  }
  return `${all ? `We do not check ${who}` : `${most} at an address we do not check`}. Such an address is not on the public internet, or it is one of our own servers.`;
}

// ---------------------------------------------------------------- no measured day

function nothing({ rows, noun, period, live }: VerdictInput): Lines {
  const { n } = period;
  const solo = rows.length === 1;
  const who = solo ? nameOf(rows[0].row.check) : allOf(rows.length, noun);
  const them = solo ? who : theseMonitors(rows.length, noun);
  const say = (text: string, sub = ""): Lines => ({ headline: [plain(text)], sub: sub ? [plain(sub)] : [] });

  if (rows.every((r) => r.livedMs <= 0)) {
    return say(live ? `${who} ${solo ? "is" : "are"} new, so there is nothing to report yet.` : `We were not watching ${them} yet at that time.`);
  }
  if (rows.every((r) => r.blockedMs > 0 && r.blockedMs >= r.noDataMs)) {
    const block = rows.every((r) => r.blocksNow) ? (solo ? "blocks" : "block") : "blocked";
    return say(`${who} ${block} our checks, so we cannot say if ${solo ? "it was" : "they were"} up.`);
  }
  if (rows.every((r) => measuredMs(r) <= 0)) {
    if (rows.every((r) => r.paused)) return say(`${who} ${solo ? "is" : "are"} switched off, so there is nothing to report.`);
    return say(`We have no data for ${them} ${inThese(n)}.`);
  }
  return say(`We could measure ${them} only part of the time ${inThese(n)}.`, "We saw no outage in that time.");
}

// ---------------------------------------------------------------- one monitor

/** ", in 2 outages.", " on 13 Dec.", " from 5 Dec." */
function inOutages({ outages, carried, downMs }: MonitorRow, timeZone: string): string {
  if (outages.length > 1) return `, in ${formatCount(outages.length, "outage")}.`;
  if (carried) return `, in an outage that ${began(carried.sinceMs, timeZone)}.`;
  return ` ${downMs > DAY ? "from" : "on"} ${formatDate(outages[0].startMs, timeZone)}.`;
}

/** One of several that began before these days. A single one is named with its time. */
const earlyNote = ({ carried, outages }: MonitorRow, { period: { n }, timeZone }: VerdictInput): Sentence =>
  carried && outages.length > 1 ? plain(`The first of them ${carried.sinceMs === null ? "began" : `${began(carried.sinceMs, timeZone)},`} before ${n === 1 ? "this day" : "these days"}.`) : [];

/** How the last outage ended, when that leaves something open. */
function endNote(i: VerdictInput, r: VerdictRow): Sentence {
  const { row } = r;
  const still = r.endOurs ? "still counted as down" : "was still down";
  if (r.onAtEnd) return plain(i.live ? `It ${still} at ${i.countedTo}, when we last counted.` : `It ${still} when ${i.period.n === 1 ? "this day" : "these days"} ended.`);
  if (row.downAtLeast) return plain("We did not see all of it, so it may have been longer.");
  return row.carried?.untilMs && row.outages.length === 1 ? plain(`It ended on ${formatDate(row.carried.untilMs, i.timeZone)}.`) : [];
}

function one(i: VerdictInput, r: VerdictRow): Lines {
  const { period: { n, toMs }, timeZone } = i;
  const { row } = r;
  const name = nameOf(row.check);
  const total: VerdictPart = { text: roughly(row.downMs, row.downAtLeast), action: { type: "goto", card: "outages" } };
  const before = row.previousDownMs;
  const comparison = (): Sentence[] => {
    if (before === null || row.noOutageBefore === null) return [];
    if (row.noOutageBefore) return [plain(`There was no outage ${inDaysBefore(n)}.`)];
    if (!before || !canCompare(row.downMs, before, row.downAtLeast, row.previousAtLeast)) return [];
    return [[{ text: "That is " }, ...compared(row.downMs, before, n, row.downAtLeast || row.previousAtLeast), { text: "." }]];
  };
  const gaps = barelyMeasured(r) ? plain("We could not measure it all the time.") : [];
  const ours = oursNotes([r]);
  const again = failedNote(i);
  const until = upToCount([r], i.countedTo);

  if (r.downNow) {
    const headline = [plain(`${name} ${r.nowOurs ? "counts as down" : "is down"} right now.`)];
    if (r.wholePeriod) return { headline, sub: [...ours, plain(`It ${wasDown(r)} for all of ${n === 1 ? "this day" : `these ${n} days`}.`)] };
    if (row.downMs) {
      const counted: Sentence = [{ text: `Down time counted so far ${inThese(n)} is ` }, total, { text: row.carried || row.outages.length > 1 ? inOutages(row, timeZone) : "." }];
      return { headline, sub: [...ours, counted, earlyNote(row, i), ...comparison(), gaps] };
    }
    return { headline, sub: [plain(`We saw no other outage ${inThese(n)}.`), gaps] };
  }

  if (r.wholePeriod) {
    const since = row.carried ? `, in an outage that ${began(row.carried.sinceMs, timeZone)}` : "";
    return { headline: [plain(`${name} ${wasDown(r)} for all of ${n === 1 ? "this day" : `these ${n} days`}${since}.`)], sub: [...ours, endNote(i, r), again] };
  }
  if (row.downMs) {
    return { headline: [[{ text: `${name} ${wasDown(r)} for ` }, total, { text: inOutages(row, timeZone) }]], sub: [...ours, earlyNote(row, i), endNote(i, r), again, ...comparison(), gaps] };
  }

  if (row.status === "unmeasured") {
    const missed = n - row.measuredDays;
    const blocks = r.blocksNow ? plain("It blocks our checks. Once it lets our addresses through, we can measure it again.") : r.paused ? plain("It is switched off now.") : [];
    const headline: Sentence = missed > 0
      ? [{ text: `We could not measure ${name} on ` }, { text: `${missed} of ${n} days`, action: { type: "goto", card: "record" } }, { text: "." }]
      : plain(`We could measure ${name} only part of the time ${inThese(n)}.`);
    return { headline: [headline], sub: [plain(`We saw no outage in ${missed > 0 ? "the rest of the time" : "that time"}.`), again, blocks] };
  }

  const clean = openSheet("clean");
  if (r.bornMs > i.period.fromMs) {
    const age = Math.floor((toMs - r.bornMs) / DAY);
    const has = i.live ? "has had" : "had";
    const since = i.live && age >= 2 ? ` in the ${age} days we have watched it.` : ` ${i.live ? "since" : "after"} we started watching it on ${formatDate(r.bornMs, timeZone)}.`;
    return { headline: [[{ text: `${name} ${has} ` }, { text: "no outage", action: clean }, { text: `${until}${since}` }]], sub: [again, gaps] };
  }
  return { headline: [[{ text: `${name} ` }, { text: good(n), action: clean }, { text: `${until}.` }]], sub: [...(until ? [again] : sameBefore(r, n)), ...howMuch(r, n)] };
}

/** "Not one outage" is only for a monitor we watched all the time. */
function sameBefore(r: VerdictRow, n: number): Sentence[] {
  const { previousDownMs: before, previousAtLeast, noOutageBefore } = r.row;
  const none = notAll(r) ? "We saw no outage" : "Not one outage";
  if (noOutageBefore) return [plain(`${none}, same as ${notAll(r) ? inDaysBefore(n) : daysBefore(n)}.`)];
  const had: Sentence = [{ text: `${capital(daysBefore(n))} had ` }, { text: roughly(before ?? 0, previousAtLeast), action: openSheet("compare") }, { text: " of down time." }];
  return before ? [plain(`${none}.`), had] : notAll(r) ? [plain(`${none}.`)] : [];
}

/** "28 of 30 days were measured." */
function howMuch(r: VerdictRow, n: number): Sentence[] {
  if (r.row.measuredDays < n) return [plain(`${r.row.measuredDays} of ${n} days ${r.row.measuredDays === 1 ? "was" : "were"} measured.`)];
  return notAll(r) ? [plain("We could not measure it all the time.")] : [];
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// ---------------------------------------------------------------- several monitors

function many(i: VerdictInput): Lines {
  const { rows, noun } = i;
  const down = rows.filter((r) => r.row.downMs).sort((a, b) => b.row.downMs - a.row.downMs);
  const downNow = rows.filter((r) => r.downNow);
  const sub: Sentence[] = [];
  const headline: Sentence[] = [];
  if (downNow.length) {
    headline.push(downNow.length === 1
      ? [{ text: nameOf(downNow[0].row.check), action: { type: "scope", scope: { kind: "check", id: downNow[0].row.check.id } } }, { text: ` ${downNow[0].nowOurs ? "counts as" : "is"} down right now.` }]
      : [{ text: someOf(downNow.length, rows.length, noun), action: { type: "goto", card: "record" } }, { text: ` ${downNow.every((r) => r.nowOurs) ? "count as" : "are"} down right now.` }]);
    sub.push(cleanLine(i));
  } else {
    headline.push(cleanLine(i));
    if (down.length) headline.push(jointLine(i, down[0]) ?? worstLine(i, down));
  }
  sub.push(...oursNotes(down), ...totals(i, down, downNow.length > 0), ...footnotes(i));
  return { headline, sub };
}

/** "47 of 50 sites had a clean month." */
function cleanLine({ rows, noun, period: { n }, countedTo }: VerdictInput): Sentence {
  const cleanRows = rows.filter((r) => r.row.status === "clean");
  const clean = cleanRows.length;
  const action = openSheet("clean");
  if (clean) return [{ text: someOf(clean, rows.length, noun), action }, { text: ` ${good(n)}${upToCount(cleanRows, countedTo)}.` }];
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
  if (!event) return null;
  const early = event.startMs < i.period.fromMs;
  // Only the part inside these days, like every other time in these lines.
  const { fromMs, toMs } = i.period;
  const longestMs = Math.max(...event.outages.map((o) => Math.min(o.endMs, toMs) - Math.max(o.startMs, fromMs)));
  if (longestMs < worst.row.downMs * JOINT_SHARE) return null;
  const nameById = new Map(i.rows.map((r) => [r.row.check.id, nameOf(r.row.check)]));
  const cut = event.outages.some((o) => o.endMs > toMs || i.isLowerLimit(o));
  const names = event.outages.map((o) => nameById.get(o.checkId) ?? "");
  const ours = allOurs(event.outages);
  return [
    { text: `${joinNames(names, MAX_NAMES)} ${ours ? "count as" : "went"} down together on ${formatDate(event.startMs, i.timeZone)}, ${early ? `before ${i.period.n === 1 ? "this day" : "these days"}, and ${ours ? "count as" : "were"} down ${i.period.n === 1 ? "on it" : "in them"} ` : ""}for ` },
    { text: cut ? atLeast(longestMs) : upTo(longestMs), action: { type: "event", id: event.id } }, { text: "." },
  ];
}

/** "Shop was down longest, about 48 min." `down` is sorted, most first. */
function worstLine({ noun, rows }: VerdictInput, down: readonly VerdictRow[]): Sentence {
  const worst = down[0].row;
  const time = formatDuration(worst.downMs);
  const anyCut = down.some((r) => r.row.downAtLeast);
  const tied = anyCut ? [down[0]] : down.filter((r) => formatDuration(r.row.downMs) === time);
  // Somebody else may have been down longer than we can see.
  const longest = down.length > 1 && !rows.some((r) => r !== down[0] && (r.row.downAtLeast || r.row.uncounted === "down"));
  if (tied.length === 1) {
    return [
      { text: `${nameOf(worst.check)} ${wasDown(tied[0])} ${longest ? "longest, " : "for "}` },
      { text: roughly(worst.downMs, worst.downAtLeast), action: { type: "scope", scope: { kind: "check", id: worst.check.id } } }, { text: "." },
    ];
  }
  const were = tied.every((r) => r.ours) ? "count as" : "were";
  const names = joinNames(tied.map((r) => nameOf(r.row.check)), MAX_NAMES);
  const about: VerdictPart = { text: formatAbout(worst.downMs), action: { type: "goto", card: "outages" } };
  if (tied.length < down.length) return [{ text: `${names} ${were} down longest, ` }, about, { text: " each." }];
  const who = tied.length > MAX_NAMES ? `${formatNumber(tied.length)} ${noun}s` : names;
  return [{ text: were === "were" ? `${who} were each down for ` : `${who} each count as down for ` }, about, { text: "." }];
}

function totals({ rows, period: { n }, previous, countedTo }: VerdictInput, down: readonly VerdictRow[], downNow: boolean): Sentence[] {
  const now = down.reduce((sum, r) => sum + r.row.downMs, 0);
  const before = previous ? rows.reduce((sum, r) => sum + (r.row.previousDownMs ?? 0), 0) : null;
  const compare = openSheet("compare");
  const cut = rows.some((r) => r.row.downAtLeast || r.row.uncounted === "down");
  const beforeCut = rows.some((r) => r.row.previousAtLeast);
  const noneBefore = before !== null && rows.every((r) => r.row.noOutageBefore);
  if (!down.length) {
    if (before === null || rows.some((r) => r.row.status === "down")) return [];
    if (noneBefore) return [plain(`There was no outage ${inDaysBefore(n)}${upToCount(rows, countedTo) ? "" : " either"}.`)];
    return before ? [[{ text: `${capital(daysBefore(n))} had ` }, { text: roughly(before, beforeCut), action: compare }, { text: " of down time." }]] : [];
  }
  const none = noneBefore ? [plain(`There was no outage ${inDaysBefore(n)}.`)] : [];
  const comparison = before && canCompare(now, before, cut, beforeCut) ? compared(now, before, n, cut || beforeCut) : null;
  // The headline has named the only one already, with its time.
  if (down.length === 1 && !downNow) return comparison ? [[{ text: "In all, that is " }, ...comparison, { text: "." }]] : none;
  const sum: Sentence = [{ text: "All down time added up is " }, { text: roughly(now, cut), action: compare }];
  return [[...sum, ...(comparison ? [{ text: ", " }, ...comparison] : []), { text: "." }], ...none];
}

/** What the count of clean monitors leaves open. */
function footnotes(i: VerdictInput): Sentence[] {
  const { rows, noun, period, timeZone } = i;
  const out: Sentence[] = [failedNote(i)];
  const clean = openSheet("clean");
  const ranIn = rows.filter((r) => r.row.carried && !r.downNow);
  if (ranIn.length) {
    const { sinceMs } = ranIn[0].row.carried!;
    const when = `already ${ranIn.every((r) => ourCause(r.row.outages[0]?.facts)) ? "counted as " : ""}down when ${period.n === 1 ? "this day" : `these ${period.n} days`} began`;
    out.push(plain(ranIn.length === 1
      ? `${nameOf(ranIn[0].row.check)} was ${when}${sinceMs === null ? "" : `, since ${formatDate(sinceMs, timeZone)}`}.`
      : `${formatCount(ranIn.length, noun)} were ${when}.`));
  }
  const unmeasured = rows.filter((r) => r.row.status === "unmeasured");
  const off = unmeasured.filter((r) => r.paused && r.noDataMs >= r.blockedMs).length;
  const partly = unmeasured.length - off;
  if (off) out.push([{ text: formatCount(off, noun), action: clean }, { text: ` ${off === 1 ? "is" : "are"} switched off and could not be measured all the time.` }]);
  if (partly) out.push([{ text: formatCount(partly, noun), action: clean }, { text: " could not be measured all the time." }]);
  const fresh = rows.filter((r) => r.row.status === "new").length;
  if (fresh && fresh < rows.length) out.push([{ text: formatCount(fresh, noun), action: clean }, { text: ` ${fresh === 1 ? "is" : "are"} less than a day old, too new to judge.` }]);
  const young = rows.filter((r) => r.row.status === "clean" && r.row.cells[0]?.fresh).length;
  if (young) out.push([{ text: formatCount(young, noun), action: clean }, { text: young === 1 ? " was added in that time and counts from then." : " were added in that time and count from then." }]);
  return out;
}
