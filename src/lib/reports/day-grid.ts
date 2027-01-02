// The "Day by day" grid of one monitor: which size a square stands for, where a
// day sits in its week, and the hours of a day. Pure: the report and every
// width are passed in. The hours come from the spans the page already has.

import type { AccountReport } from "../../api/account-report";
import type { Website } from "../../types";
import { daySegments, weekdayLead } from "../reports-ribbon.ts";
import { dayCells } from "./days.ts";
import { formatAbout, formatDayLong, formatTime } from "./format.ts";
import type { DayCell } from "./model-types";
import { bornMs } from "./spans.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const DAY_MS = 24 * HOUR;

/** The hour view shows this many days, when the loaded history and the plan reach that far. */
export const GRID_DAYS = 90;
/** The day view always draws this many week columns: half a year, which is all the page loads for one monitor. */
export const DAY_COLUMNS = 26;
/** Up to this many chosen days the grid opens on hours. */
export const HOUR_DAYS = 14;
/** Where the reader's own choice of resolution is kept, beside the other Reports settings. */
export const GRID_UNIT_KEY = "reports-grid-unit-v1";
/** The summary beside the grid and the space before it, in px (daygrid.css). */
export const SUMMARY_WIDTH = 320;
export const SUMMARY_GAP = 48;
/** Sizes in px. `min`: smaller than this, fewer columns are shown. `label`: the names before the first column. */
export const DAY_FIT = { min: 12, cap: 32, gap: 3, label: 39 };
/** `beside`: the smallest hour square that still leaves room for the summary beside it. */
export const HOUR_FIT = { min: 5, beside: 8, cap: 14, gap: 2, label: 30 };

export type GridUnit = "day" | "hour";

/** What a square stands for before the reader chose: hours for a short period, days for a long one. */
export function defaultUnit(periodDays: number): GridUnit {
  return periodDays >= 1 && periodDays <= HOUR_DAYS ? "hour" : "day";
}

/** The reader's stored choice, or the default for the period. Anything else in the store is ignored. */
export function chosenUnit(stored: unknown, periodDays: number): GridUnit {
  return stored === "day" || stored === "hour" ? stored : defaultUnit(periodDays);
}

export interface GridFit {
  /** The summary stands beside the grid. Otherwise under it. */
  beside: boolean;
  /** Week columns in the day view, day columns in the hour view. */
  columns: number;
  /** Side of one square in px. */
  square: number;
}

const squareIn = (room: number, columns: number, fit: { gap: number; label: number }): number => Math.floor((room - fit.label) / columns) - fit.gap;

/**
 * The day view in a card of `width` px: all 26 weeks with the summary beside
 * them when the squares stay 12px, else the summary goes under the grid, and on
 * a phone only the newest weeks that fit. 0 is "not measured yet" and reads as wide.
 */
export function dayFit(width: number): GridFit {
  const { min, cap, gap } = DAY_FIT;
  if (width <= 0) return { beside: true, columns: DAY_COLUMNS, square: cap };
  const beside = squareIn(width - SUMMARY_WIDTH - SUMMARY_GAP, DAY_COLUMNS, DAY_FIT);
  if (beside >= min) return { beside: true, columns: DAY_COLUMNS, square: Math.min(cap, beside) };
  const columns = Math.max(1, Math.min(DAY_COLUMNS, Math.floor((width - DAY_FIT.label) / (min + gap))));
  return { beside: false, columns, square: Math.max(4, Math.min(cap, squareIn(width, columns, DAY_FIT))) };
}

/** The hour view of `days` days: the summary beside it while a square stays 8px, and on a phone the newest days that fit. */
export function hourFit(days: number, width: number): GridFit {
  const { min, cap, gap } = HOUR_FIT;
  if (width <= 0 || days <= 0) return { beside: true, columns: Math.max(0, days), square: cap };
  const beside = squareIn(width - SUMMARY_WIDTH - SUMMARY_GAP, days, HOUR_FIT);
  if (beside >= HOUR_FIT.beside) return { beside: true, columns: days, square: Math.min(cap, beside) };
  const columns = Math.max(1, Math.min(days, Math.floor((width - HOUR_FIT.label) / (min + gap))));
  return { beside: false, columns, square: Math.max(3, Math.min(cap, squareIn(width, columns, HOUR_FIT))) };
}

/** Days in `columns` week columns that end with the week of `lastDay`. That week stops at the day itself. */
export function frameDays(lastDay: string, columns: number): number {
  return (columns - 1) * 7 + weekdayLead(lastDay) + 1;
}

/**
 * The days the grid shows, as day indexes (`to` exclusive): the last `reach`
 * loaded days, no more than the plan keeps and not from before the monitor.
 * A chosen period that lies earlier moves the window back, so it is always inside.
 */
export function gridSpan(
  report: Pick<AccountReport, "days" | "dayStartsMs" | "planDays">, period: { n: number; from: number; to: number }, bornMs: number, reach = GRID_DAYS,
): { from: number; to: number } {
  const total = report.days.length;
  const most = Math.max(1, Math.min(reach, report.planDays));
  let to = total;
  let from = Math.max(0, to - most);
  if (period.n > 0 && period.from < from) {
    from = period.from;
    to = Math.max(period.to, Math.min(total, from + most));
  }
  const floor = period.n > 0 ? period.from : to - 1;
  while (from < floor && report.dayStartsMs[from + 1] <= bornMs) from++;
  return { from, to: Math.max(to, from) };
}

/** Why a square of the day view before the first day with data is empty. Null: it is only not loaded yet. */
export type GapReason = "young" | "plan" | null;

/**
 * The empty squares that fill the day view up to `frame` days, oldest first,
 * each with its reason: the monitor did not exist yet, or the plan does not keep
 * that far back. `shownFrom`: index of the first day the grid shows with data.
 */
export function gridGaps(
  report: Pick<AccountReport, "dayStartsMs" | "historyStartMs" | "planDays">, shownFrom: number, shown: number, bornMs: number, frame: number,
): GapReason[] {
  const gaps: GapReason[] = [];
  for (let back = frame - shown; back >= 1; back--) {
    const index = shownFrom - back;
    // A day before the loaded history ends about that many days before it starts.
    const endMs = index >= 0 ? report.dayStartsMs[index + 1] : report.historyStartMs + (index + 1) * DAY_MS;
    gaps.push(endMs <= bornMs ? "young" : report.planDays < frame ? "plan" : null);
  }
  return gaps;
}

/** The days of the grid for one monitor, cut from the history the page has loaded. Nothing is asked of the server. */
export function gridCells(report: AccountReport, check: Website, period: { n: number; from: number; to: number }, reach = GRID_DAYS): DayCell[] {
  const born = bornMs(report, check);
  const { from, to } = gridSpan(report, period, born, reach);
  return dayCells(report, check.id, born).slice(from, to);
}

/** The days of the day view: all 26 weeks, as far as they are loaded. The hour view shows the newest of these. */
export function dayViewCells(report: AccountReport, check: Website, period: { n: number; from: number; to: number }): DayCell[] {
  const last = report.days[report.days.length - 1];
  return gridCells(report, check, period, last ? frameDays(last, DAY_COLUMNS) : GRID_DAYS);
}

/** The states a legend has to explain: those of the days, or of the hours when those are shown. */
export function gridStates(cells: readonly DayCell[], hours: readonly (readonly HourCell[])[] | null): Set<DayCell["state"]> {
  const seen = new Set<DayCell["state"]>(["c"]);
  if (!hours) for (const cell of cells) seen.add(cell.state);
  else for (const day of hours) for (const hour of day) if (hour.state !== "later") seen.add(hour.state === "fresh" ? "o" : hour.state);
  return seen;
}

/** How strong the red of a square is: short, middle or long. An hour is full after half of it. */
export function downStep(ms: number, unit: "hour" | "day"): 1 | 2 | 3 {
  const [some, much] = unit === "hour" ? [5 * MINUTE, 30 * MINUTE] : [10 * MINUTE, HOUR];
  return ms < some ? 1 : ms < much ? 2 : 3;
}

/** The `count` days before `day`, oldest first: "2026-12-30", "2026-12-31" before "2027-01-01". */
export function daysBefore(day: string, count: number): string[] {
  const at = Date.parse(`${day}T00:00:00Z`);
  return Array.from({ length: Math.max(0, count) }, (_, i) => new Date(at - (count - i) * DAY_MS).toISOString().slice(0, 10));
}

/** Column and row of each day, in weeks that start on Monday. Both count from 0. */
export function weekPlaces(days: readonly string[]): { weeks: number; places: { column: number; row: number }[] } {
  if (!days.length) return { weeks: 0, places: [] };
  const lead = weekdayLead(days[0]);
  const places = days.map((_, i) => ({ column: Math.floor((lead + i) / 7), row: (lead + i) % 7 }));
  return { weeks: places[places.length - 1].column + 1, places };
}

/**
 * The columns that get a month above them: where a month starts, and the first one if it has room before the next.
 * `room`: how many columns a label needs. 3 for week columns, more for the narrow day columns of the hour view.
 */
export function monthMarks(days: readonly string[], places: readonly { column: number }[], room = 3): { column: number; day: string }[] {
  const marks: { column: number; day: string }[] = [];
  days.forEach((day, i) => {
    if (i > 0 && !day.endsWith("-01")) return;
    const last = marks[marks.length - 1];
    // A month that starts two columns after the first label would run into it.
    if (last && places[i].column - last.column < room) marks.pop();
    marks.push({ column: places[i].column, day });
  });
  return marks;
}

export interface HourCell {
  startMs: number;
  endMs: number;
  /** As a day: clean, down, maintenance, blocked, no data. "fresh": not monitored yet. "later": not counted yet. */
  state: "c" | "x" | "m" | "b" | "o" | "fresh" | "later";
  downMs: number;
  /** Share of the hour that is counted, 0 to 1. Below 1 for the hour that is running. */
  share: number;
}

/** The hours of one local day. 23 or 25 of them when the clocks change. */
export function hourCells(report: AccountReport, check: Website, index: number): HourCell[] {
  const dayEnd = report.dayStartsMs[index + 1];
  const segments = daySegments(report, check, index);
  const cells: HourCell[] = [];
  for (let startMs = report.dayStartsMs[index]; startMs < dayEnd; startMs += HOUR) {
    const endMs = Math.min(startMs + HOUR, dayEnd);
    const ms = { d: 0, m: 0, b: 0, n: 0, fresh: 0, later: 0 };
    for (const s of segments) ms[s.state] += Math.max(0, Math.min(s.endMs, endMs) - Math.max(s.startMs, startMs));
    const length = endMs - startMs;
    const up = length - ms.d - ms.m - ms.b - ms.n - ms.fresh - ms.later;
    const share = (length - ms.later) / length;
    let state: HourCell["state"];
    if (ms.d > 0) state = "x";
    else if (ms.later >= length) state = "later";
    else if (up >= Math.max(ms.m, ms.b, ms.n, ms.fresh)) state = "c";
    else if (ms.m >= Math.max(ms.b, ms.n, ms.fresh)) state = "m";
    else if (ms.b >= Math.max(ms.n, ms.fresh)) state = "b";
    else state = ms.fresh > ms.n ? "fresh" : "o";
    cells.push({ startMs, endMs, state, downMs: ms.d, share });
  }
  return cells;
}

/** The same words a day has. */
export function hourWords(cell: HourCell): string {
  switch (cell.state) {
    case "x": return `Down for ${formatAbout(cell.downMs)}`;
    case "b": return "Blocked, not measured";
    case "o": return "No data";
    case "m": return "Maintenance, no outage";
    case "fresh": return "Not monitored yet";
    case "later": return "Not counted yet";
    case "c": return cell.share < 1 ? "No outage so far" : "No outage";
  }
}

/** "Thursday 17 December, 14:00 to 15:00". Midnight at the end reads 24:00. */
export function hourTitle(cell: HourCell, day: string, dayEndMs: number, timeZone: string): string {
  return `${formatDayLong(day)}, ${formatTime(cell.startMs, timeZone)} to ${cell.endMs === dayEndMs ? "24:00" : formatTime(cell.endMs, timeZone)}`;
}
