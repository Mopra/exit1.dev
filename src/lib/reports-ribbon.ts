// How a row of days is drawn and read out. Pure: the cells and every clock are passed in.

import type { AccountReport, SpanState } from "../api/account-report";
import type { Website } from "../types";
import type { DayCell, MonitorRow, Period, Streak } from "./reports/model-types";
import { dayKeyAt, formatAbout, formatCount, formatDate, formatDuration, formatTime } from "./reports/format.ts";
import { bornMs, isCutShort, outagesOf, ranInUntil } from "./reports/spans.ts";
import { atLeast, roughly } from "./reports/words.ts";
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

/** True when a chosen range ends in the middle of one of the outages: the down time is then a lower limit. */
export const isLowerLimit = (row: MonitorRow, report: AccountReport): boolean => row.outages.some((o) => isCutShort(report, o.endMs));

/** What the last column says. An outage from before the period colours the days but is not counted in it. */
export function downTimeWords(row: MonitorRow, report: AccountReport): { text: string; quiet: boolean } {
  if (row.downMs > 0) return { text: roughly(row.downMs, isLowerLimit(row, report)), quiet: false };
  // Blocked right now: the line under the name says we cannot tell, so this one may not say "None".
  if (row.status === "unmeasured" || row.attention.some((a) => a.rank === 2)) return { text: row.measuredDays ? "Partly measured" : "Not measured", quiet: true };
  if (row.cells.some((c) => c.state === "x")) return { text: "Counted before", quiet: true };
  if (row.status === "down") return { text: "Not counted yet", quiet: true }; // went down after the last count
  return { text: "None", quiet: true };
}

/** "99.98%", cut as in the client reports, so "100%" is only said when there was no down time. Null when there is nothing to say. */
export const uptimeText = (row: MonitorRow): string | null => (row.uptime === null ? null : formatClientPercent(row.uptime));

/** One line for a screen reader, so nobody has to walk through 30 days to learn that nothing happened. */
export function ribbonSummary(row: MonitorRow, report: AccountReport): string {
  const count = (state: DayCell["state"]): number => row.cells.filter((c) => c.state === state && !c.fresh).length;
  const parts = [
    row.outages.length ? `${formatCount(row.outages.length, "outage")}, down ${roughly(row.downMs, isLowerLimit(row, report))}` : count("x") ? "an outage from before ran in" : "no outage",
    count("b") ? `blocked on ${formatCount(count("b"), "day")}` : "",
    count("o") ? `no data on ${formatCount(count("o"), "day")}` : "",
  ].filter(Boolean);
  return `${row.check.name}, ${formatCount(row.cells.length, "day")}: ${parts.join(", ")}. Arrow keys move between the days.`;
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
    if (endMs > startMs) out.push({ state, startMs, endMs, spanStartMs: from, spanEndMs: to });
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
  return `${formatTime(s.startMs, report.timeZone)} to ${s.endMs === dayEnd ? "24:00" : formatTime(s.endMs, report.timeZone)}`;
}

/** An outage seen from one day: the date is only said when it is another day. */
export function outageTimes(s: DaySegment, report: AccountReport, index: number): string {
  const tz = report.timeZone;
  const say = (ms: number): string => (dayKeyAt(ms, tz) === report.days[index] ? formatTime(ms, tz) : `${formatDate(ms, tz)}, ${formatTime(ms, tz)}`);
  // Cut by the first or the last day we have: say what is known, not a length.
  if (s.spanStartMs === report.historyStartMs) return s.spanEndMs === report.dataThroughMs ? "Since before the first day we have" : `Until ${say(s.spanEndMs)}. It began before the first day we have`;
  if (isCutShort(report, s.spanEndMs)) return `Since ${say(s.spanStartMs)}, ${atLeast(s.spanEndMs - s.spanStartMs)}`;
  const length = formatAbout(s.spanEndMs - s.spanStartMs);
  if (s.spanEndMs === report.dataThroughMs) return `Since ${say(s.spanStartMs)}, ${length} so far`;
  return `${say(s.spanStartMs)} to ${say(s.spanEndMs)}, ${length}`;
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

/** The newest outage in everything loaded, also from before the period. Null when there was none. */
export function lastOutage(report: AccountReport, checkId: string): { startMs: number | null; text: string } | null {
  const tz = report.timeZone;
  const last = outagesOf(report, checkId).pop();
  if (last) return { startMs: last.startMs, text: `${formatDate(last.startMs, tz)}, ${roughly(last.endMs - last.startMs, isCutShort(report, last.endMs))}` };
  const until = ranInUntil(report, checkId, report.historyStartMs);
  return until === null ? null : { startMs: null, text: `Until ${formatDate(until, tz)}` };
}
