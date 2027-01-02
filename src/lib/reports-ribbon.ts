// How a row of days is drawn and read out. Pure: the cells and every clock are passed in.

import type { AccountReport, SpanState } from "../api/account-report";
import type { Website } from "../types";
import type { DayCell, MonitorRow, Period, Streak } from "./reports/model-types";
import { dayKeyAt, formatAbout, formatCount, formatDate, formatDay, formatDuration, formatNumber, formatTime, formatTimeNear } from "./reports/format.ts";
import { bornMs, edgesOf, isLowerLimit, lengthOf, nameOf, outagesOf } from "./reports/spans.ts";
import { atLeast, began, roughly } from "./reports/words.ts";
import { formatClientPercent } from "./sla.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;

/** Days that join into one unbroken run. */
export const flows = (cell: DayCell | undefined): boolean => cell?.state === "c" || cell?.state === "m";

/** True when the day before the first one shown was part of the run, so the run's left end stays open. */
export function runsInFromBefore(row: MonitorRow, period: Period, report: AccountReport): boolean {
  const before = period.from - 1;
  if (before < 0) return false;
  const length = report.dayStartsMs[period.from] - report.dayStartsMs[before];
  let unmeasured = 0;
  for (const s of daySegments(report, row.check, before)) {
    if (s.state === "d") return false;
    if (s.state !== "m") unmeasured += s.endMs - s.startMs;
  }
  return unmeasured < length / 2;
}

/** How tall a day with down time stands: short, middle or full. */
export function downHeight(ms: number): 1 | 2 | 3 {
  return ms < 10 * MINUTE ? 1 : ms < HOUR ? 2 : 3;
}

/** Days per line on a phone. Lines are as even as they can be, so 31 days never leave one alone. */
export function daysPerLine(n: number): number {
  return Math.ceil(n / Math.ceil(n / 31));
}

/** Which days get a date above the ribbon: at most `max`, and none so late that its text runs out to the right. */
export function axisTicks(n: number, max: number): number[] {
  const step = [1, 2, 3, 5, 7, 10, 14, 15, 20, 30].find((s) => n / s <= max) ?? Math.ceil(n / max);
  const ticks: number[] = [];
  for (let i = 0; i < n && i / n < 0.9; i += step) ticks.push(i);
  return ticks;
}

/**
 * Where "24 days" stands on the longest run, as grid lines. Null when the run is
 * short, or is broken over two lines and would say its number on half of itself.
 */
export function runLabel(best: Streak, from: number, n: number, perLine: number): { line: number; start: number; end: number } | null {
  if (best.days < 4) return null;
  const first = best.fromIndex - from;
  if (first < 0 || first >= n) return null;
  const line = Math.floor(first / perLine);
  const end = Math.min(first + best.days, n, (line + 1) * perLine);
  if (end - first < perLine * 0.2) return null;
  return { line: line + 1, start: first - line * perLine + 1, end: end - line * perLine + 1 };
}

/** The day an arrow, Home or End leads to. Null when the key is not ours. `row` is 7 in a calendar, 0 in a ribbon. */
export function nextDay(key: string, index: number, count: number, row: number): number | null {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -row, ArrowDown: row }[key];
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (!step) return null;
  const to = index + step;
  return to < 0 || to >= count ? index : to;
}

/** How much of a day has been counted, 0 to 1. */
export function countedShare(report: AccountReport, index: number): number {
  const from = report.dayStartsMs[index];
  const length = report.dayStartsMs[index + 1] - from;
  return Math.min(1, Math.max(0, (report.dataThroughMs - from) / length));
}

/** One block per calendar month. A period of at most 31 days stays one block. */
export function monthBlocks(cells: DayCell[]): DayCell[][] {
  if (cells.length <= 31) return [cells];
  const blocks: DayCell[][] = [];
  for (const cell of cells) {
    const last = blocks[blocks.length - 1];
    if (last && last[0].day.slice(0, 7) === cell.day.slice(0, 7)) last.push(cell);
    else blocks.push([cell]);
  }
  return blocks;
}

/** Empty places before a day in a week that starts on Monday. */
export function weekdayLead(day: string): number {
  return (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function dayWords(cell: DayCell): string {
  if (cell.fresh) return "Not monitored yet";
  switch (cell.state) {
    case "x": return `Down for ${formatAbout(cell.downMs)}`;
    case "b": return "Blocked, not measured";
    case "o": return "No data";
    case "m": return "Maintenance, no outage";
    case "c": return cell.partial ? "No outage so far" : "No outage";
  }
}

/** What the last column says: the down time inside the period, the same that the days add up to. */
export function downTimeWords(row: MonitorRow): { text: string; quiet: boolean } {
  if (row.downMs > 0) return { text: roughly(row.downMs, row.downAtLeast), quiet: false };
  if (row.uncounted === "down") return { text: "Not counted yet", quiet: true };
  if (row.status === "later") return { text: "Added later", quiet: true };
  // Blocked right now: the line under the name says we cannot tell, so this one may not say "None".
  if (row.status === "unmeasured" || row.attention.some((a) => a.rank === 2)) return { text: row.measuredDays ? "Partly measured" : "Not measured", quiet: true };
  return { text: row.uncounted ? "None counted" : "None", quiet: true };
}

/** "2 outages". With a time zone also "3 outages, the first began on 30 Nov" when that was before the period. Null when there is none. */
export function outageWords({ outages, carried }: MonitorRow, timeZone?: string): string | null {
  if (!outages.length) return null;
  const count = formatCount(outages.length, "outage");
  return carried && timeZone ? `${count}, ${outages.length > 1 ? "the first " : ""}${began(carried.sinceMs, timeZone)}` : count;
}

/** "99.98%", cut as in the client reports, so "100%" is only said when there was no down time. Null when there is nothing to say. */
export const uptimeText = (row: MonitorRow): string | null => (row.uptime === null ? null : formatClientPercent(row.uptime));

/** One line for a screen reader, so nobody has to walk through 30 days to learn that nothing happened. */
export function ribbonSummary(row: MonitorRow): string {
  const count = (state: DayCell["state"]): number => row.cells.filter((c) => c.state === state && !c.fresh).length;
  const parts = [
    row.downMs ? `${outageWords(row)}, down ${roughly(row.downMs, row.downAtLeast)}` : row.uncounted === "down" ? "an outage that is not counted yet" : row.uncounted ? "no outage counted" : "no outage",
    count("b") ? `blocked on ${formatCount(count("b"), "day")}` : "",
    count("o") ? `no data on ${formatCount(count("o"), "day")}` : "",
  ].filter(Boolean);
  return `${nameOf(row.check)}, ${formatCount(row.cells.length, "day")}: ${parts.join(", ")}. Arrow keys move between the days.`;
}

/** Short enough for a calendar day on a phone: "42 min", "1.6 h", "24 h". */
export function shortDown(ms: number): string {
  if (ms < MINUTE) return "<1 min";
  if (ms < HOUR - MINUTE / 2) return formatDuration(ms);
  const hours = ms / HOUR;
  return `${hours < 10 ? Number(hours.toFixed(1)) : Math.round(hours)} h`;
}

const THIN_HEIGHT = 12;
/** Top and height of the bars that draw one state in a thin ribbon. Each state has a shape of its own. */
const THIN_BARS: Record<DayCell["state"], [top: number, height: number][]> = {
  c: [[0, 12]],
  m: [[0, 3], [9, 3]],
  x: [[0, 12]],
  b: [[2, 3], [7, 3]],
  o: [[5, 2]],
};

/** One SVG path per state, in a box one unit wide per day. Much cheaper than an element per day. */
export function thinPaths(cells: DayCell[], lastShare: number): { state: DayCell["state"]; d: string }[] {
  const paths = new Map<DayCell["state"], string>();
  const add = (state: DayCell["state"], from: number, to: number): void => {
    const gap = state === "c" || state === "m" ? 0 : state === "o" ? 0.3 : 0.12;
    let d = paths.get(state) ?? "";
    // Days of a run are one bar. The others keep a gap, so they can be counted.
    for (let i = gap ? from : to - 1; i < to; i++) {
      const left = gap ? i + gap : from;
      const right = i + 1 - gap;
      for (const [top, height] of THIN_BARS[state]) d += `M${round(left)} ${top}H${round(right)}v${height}H${round(left)}z`;
    }
    paths.set(state, d);
  };
  let from = 0;
  for (let i = 1; i <= cells.length; i++) {
    if (i < cells.length && cells[i].state === cells[from].state) continue;
    const ends = i === cells.length && flows(cells[i - 1]) ? i - 1 + lastShare : i;
    add(cells[from].state, from, ends);
    from = i;
  }
  return [...paths].map(([state, d]) => ({ state, d }));
}
export const THIN_BOX_HEIGHT = THIN_HEIGHT;
const round = (n: number): number => Math.round(n * 100) / 100;

/** Folders in name order, monitors without one last. `limit` counts monitors over all groups; `total` is the whole folder. */
export function groupByFolder(rows: MonitorRow[], limit: number): { folder: string | null; total: number; rows: MonitorRow[] }[] {
  const groups = new Map<string | null, MonitorRow[]>();
  for (const row of rows) {
    const folder = row.check.folder?.trim() || null;
    const group = groups.get(folder);
    if (group) group.push(row);
    else groups.set(folder, [row]);
  }
  let left = limit;
  return [...groups]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b, "en", { numeric: true })))
    .flatMap(([folder, all]) => {
      const shown = all.slice(0, Math.max(0, left));
      left -= shown.length;
      return shown.length ? [{ folder, total: all.length, rows: shown }] : [];
    });
}

// --------------------------------------------------------------- one day

export interface DaySegment {
  checkId: string;
  /** "fresh": not monitored yet. "later": the part of today that is not counted yet. */
  state: SpanState | "fresh" | "later";
  /** Cut to the day. */
  startMs: number;
  endMs: number;
  /** The whole span, which may run over midnight. */
  spanStartMs: number;
  spanEndMs: number;
}

/** What one monitor's day is made of, in order. Time in no segment was up. */
export function daySegments(report: AccountReport, check: Website, index: number): DaySegment[] {
  const dayStart = report.dayStartsMs[index];
  const dayEnd = report.dayStartsMs[index + 1];
  const counted = Math.min(dayEnd, report.dataThroughMs);
  const born = Math.min(Math.max(bornMs(report, check), dayStart), counted);
  const out: DaySegment[] = [];
  const add = (state: DaySegment["state"], from: number, to: number, lo: number, hi: number): void => {
    const startMs = Math.max(from, lo);
    const endMs = Math.min(to, hi);
    if (endMs > startMs) out.push({ checkId: check.id, state, startMs, endMs, spanStartMs: from, spanEndMs: to });
  };
  add("fresh", dayStart, born, dayStart, counted);
  const data = report.checks[check.id];
  if (!data) add("n", born, counted, born, counted);
  for (const [state, from, to] of data?.spans ?? []) {
    add(state, report.historyStartMs + from, report.historyStartMs + to, state === "n" ? born : dayStart, counted);
  }
  add("later", counted, dayEnd, dayStart, dayEnd);
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** "09:00 to 11:30", "All day", "All day so far". Midnight at the end reads 24:00. */
export function partOfDay(s: DaySegment, report: AccountReport, index: number): string {
  const dayEnd = report.dayStartsMs[index + 1];
  const whole = s.startMs === report.dayStartsMs[index];
  if (whole && s.endMs === dayEnd) return "All day";
  if (whole && s.endMs === report.dataThroughMs) return "All day so far";
  const say = (ms: number): string => formatTimeNear(ms, report.timeZone, s.endMs - s.startMs);
  return `${say(s.startMs)} to ${s.endMs === dayEnd ? "24:00" : say(s.endMs)}`;
}

/** An outage seen from one day. The dates are only said when it was not all on that day, and then for both ends that are shown. */
export function outageTimes(s: DaySegment, report: AccountReport, index: number): string {
  const tz = report.timeZone;
  const length = s.spanEndMs - s.spanStartMs;
  const { start, end } = edgesOf(report, { checkId: s.checkId, startMs: s.spanStartMs, endMs: s.spanEndMs });
  const allToday = (end === "cut" ? [s.spanStartMs] : [s.spanStartMs, s.spanEndMs]).every((ms) => dayKeyAt(ms, tz) === report.days[index]);
  const say = (ms: number): string => `${allToday ? "" : `${formatDate(ms, tz)}, `}${formatTimeNear(ms, tz, length)}`;
  const open = end === "ongoing" || end === "cut";
  // Begun before the first day we have: say what is known, not a length.
  if (s.spanStartMs === report.historyStartMs) return open ? "Since before the first day we have" : `Until ${say(s.spanEndMs)}. It began before the first day we have`;
  if (open) return `Since ${say(s.spanStartMs)}, ${atLeast(length)}${end === "ongoing" ? `. Still down at ${say(s.spanEndMs)}` : ""}`;
  return `${say(s.spanStartMs)} to ${say(s.spanEndMs)}, ${roughly(length, start === "unknown" || end === "blocked" || end === "unmeasured")}`;
}

/** 00:00, 06:00, 12:00, 18:00 and 24:00 as shares of the day. On a day the clocks change they are not a quarter apart. */
export function hourMarks(startMs: number, endMs: number, timeZone: string): { label: string; share: number }[] {
  const inner = [6, 12, 18].map((hour) => {
    const guess = startMs + hour * HOUR;
    const [h, m] = formatTime(guess, timeZone).split(":").map(Number);
    return { label: `${String(hour).padStart(2, "0")}:00`, share: (guess + (hour * 60 - h * 60 - m) * MINUTE - startMs) / (endMs - startMs) };
  });
  return [{ label: "00:00", share: 0 }, ...inner, { label: "24:00", share: 1 }];
}

/** The newest outage up to the end of the period, also from before it. Always says how far it looked. */
export function lastOutage(row: MonitorRow, period: Period, report: AccountReport): { startMs: number | null; label: string; text: string } {
  const tz = report.timeZone;
  const live = period.toMs === report.dataThroughMs;
  const label = live ? (row.uncounted === "failed" ? `Last outage up to ${formatTime(period.toMs, tz)}` : "Last outage") : `Last outage up to ${formatDate(period.toMs - 1, tz)}`;
  if (row.uncounted === "down") return { startMs: null, label, text: "Down now, not counted yet" };
  const last = outagesOf(report, row.check.id).filter((o) => o.startMs < period.toMs).pop();
  // One from before the history has no start, so the page cannot open it.
  if (last && last.startMs === report.historyStartMs) return { startMs: null, label, text: `Began before ${formatDate(report.historyStartMs, tz)}` };
  if (last) return { startMs: last.startMs, label, text: `${formatDate(last.startMs, tz)}, ${roughly(lengthOf(last), isLowerLimit(report, last))}` };
  const since = Math.max(bornMs(report, row.check), report.historyStartMs);
  const seen = report.days.filter((_, i) => i < period.to && report.dayStartsMs[i + 1] > since).length;
  return { startMs: null, label, text: live ? `None seen in the last ${formatCount(seen, "day")}` : `None seen since ${formatDate(since, tz)}` };
}

/** The long run without an outage beside the calendar. "Still running" only when it reaches now. Null when there is no whole day. */
export function streakWords(row: MonitorRow, period: Period, report: AccountReport): { days: string; label: string; text: string } | null {
  const running = row.current.days > 0;
  const streak = running ? row.current : row.best;
  if (!streak.days) return null;
  const began = formatDay(report.days[streak.fromIndex]);
  const these = period.n === 1 ? "this day" : `these ${period.n} days`;
  const fromBefore = streak.fromIndex === period.from && runsInFromBefore(row, period, report);
  return {
    days: `${formatNumber(streak.days)}${streak.open ? "+" : ""}`,
    label: `${streak.days === 1 ? "whole day" : "days"} without an outage`,
    text: running
      ? `Still running. It began ${streak.open ? `before ${began}, the first day we have` : `on ${began}`}.`
      : `The longest run in ${these}. It began ${streak.open || fromBefore ? "before them" : `on ${began}`}.`.replace("this day. It began before them", "this day. It began before it"),
  };
}
