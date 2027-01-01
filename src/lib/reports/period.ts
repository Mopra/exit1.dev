// Which days the page covers, and whether the days before can be compared with them.

import type { AccountReport } from "../../api/account-report";
import { formatTime } from "./format.ts";
import type { Period, PeriodChoice } from "./model-types";
import { MINUTE } from "./spans.ts";

/**
 * The last n local days, or the chosen ones, as far as they are loaded. Starts no
 * earlier than the oldest monitor. Chosen days of which nothing is loaded give an
 * empty period (n is 0), never a neighbour that was not asked for.
 */
export function choosePeriod(report: AccountReport, choice: PeriodChoice, births: readonly number[]): Period {
  const { days, dayStartsMs, dataThroughMs } = report;
  if (!days.length) return { n: 0, from: 0, to: 0, fromMs: dataThroughMs, toMs: dataThroughMs };
  let from: number;
  let to: number;
  if ("days" in choice) {
    to = days.length;
    from = Math.max(0, to - choice.days);
  } else {
    const [first, final] = choice.from <= choice.to ? [choice.from, choice.to] : [choice.to, choice.from];
    const begin = days.findIndex((d) => d >= first);
    from = begin < 0 ? days.length : begin;
    to = days.filter((d) => d <= final).length;
    // Today, just after midnight: the last count was yesterday.
    if (from >= to || dayStartsMs[from] >= dataThroughMs) {
      const atMs = final < days[0] ? dayStartsMs[0] : dataThroughMs;
      return { n: 0, from, to: from, fromMs: atMs, toMs: atMs };
    }
  }
  const oldest = births.reduce((min, ms) => Math.min(min, ms), Infinity);
  if (births.length) while (from < to - 1 && dayStartsMs[from + 1] <= oldest) from++;
  return { n: to - from, from, to, fromMs: dayStartsMs[from], toMs: Math.min(dayStartsMs[to], dataThroughMs) };
}

/** The moment of day `index` at which the clock shows the same time as at `likeMs`. */
function sameClock(report: AccountReport, index: number, likeMs: number, likeIndex: number): number {
  const start = report.dayStartsMs[index];
  const minutes = (ms: number): number => {
    const [h, m] = formatTime(ms, report.timeZone).split(":").map(Number);
    return h * 60 + m;
  };
  const guess = start + likeMs - report.dayStartsMs[likeIndex];
  // The clock moved on one of the two days when these differ. Never by more than half a day.
  const off = ((minutes(likeMs) - minutes(guess) + 720 + 1440) % 1440) - 720;
  return Math.max(start, Math.min(report.dayStartsMs[index + 1], guess + off * MINUTE));
}

/** The n days before, cut at the same time of day as a period that is still running. Null when they are not all loaded. */
export function periodBefore(report: AccountReport, period: Period): Period | null {
  const { n, from, to } = period;
  if (n === 0 || from - n < 0) return null;
  const running = period.toMs < report.dayStartsMs[to];
  return {
    n, from: from - n, to: from, fromMs: report.dayStartsMs[from - n],
    toMs: running ? sameClock(report, from - 1, period.toMs, to - 1) : report.dayStartsMs[from],
  };
}

export interface ComparableMonitor {
  bornMs: number;
  /** How much of each period we could not measure, and the down time in it. */
  now: { goneMs: number; downMs: number };
  before: { goneMs: number; downMs: number };
}

/** Nine tenths of the time it existed in the period was measured. */
const wellMeasured = (goneMs: number, livedMs: number): boolean => goneMs * 10 <= livedMs;

/**
 * Whether both periods saw about the same monitors, and both were really
 * measured. A monitor with down time in one of them must be measured in the
 * other too, or "less" could mean "we did not look". One we measured in neither,
 * such as a paused one, adds nothing to either side and has no say.
 */
export function isComparable(before: Period, now: Period, all: readonly ComparableMonitor[]): boolean {
  const lived = (m: ComparableMonitor, p: Period): number => Math.max(0, p.toMs - Math.max(p.fromMs, m.bornMs));
  const monitors = all.filter((m) => lived(m, before) > m.before.goneMs || lived(m, now) > m.now.goneMs);
  const existed = monitors.filter((m) => m.bornMs <= before.fromMs).length;
  if (!monitors.length || existed * 10 < monitors.length * 9) return false;
  for (const m of monitors) {
    if (m.now.downMs && (m.bornMs > before.fromMs || !wellMeasured(m.before.goneMs, lived(m, before)))) return false;
    if (m.before.downMs && !wellMeasured(m.now.goneMs, lived(m, now))) return false;
  }
  const sum = (of: (m: ComparableMonitor) => number): number => monitors.reduce((total, m) => total + of(m), 0);
  return wellMeasured(sum((m) => m.before.goneMs), sum((m) => lived(m, before))) && wellMeasured(sum((m) => m.now.goneMs), sum((m) => lived(m, now)));
}
