// Which days the page covers, and whether the days before can be compared with them.

import type { AccountReport } from "../../api/account-report";
import { formatTime } from "./format.ts";
import type { Period, PeriodChoice } from "./model-types";
import { MINUTE } from "./spans.ts";

/** The last n local days, or the chosen ones, as far as they are loaded. Starts no earlier than the oldest monitor. */
export function choosePeriod(report: AccountReport, choice: PeriodChoice, births: readonly number[]): Period {
  const { days, dayStartsMs, dataThroughMs } = report;
  const last = days.length - 1;
  if (last < 0) return { n: 0, from: 0, to: 0, fromMs: dataThroughMs, toMs: dataThroughMs };
  let from: number;
  let to: number;
  if ("days" in choice) {
    to = days.length;
    from = Math.max(0, to - choice.days);
  } else {
    const [first, final] = choice.from <= choice.to ? [choice.from, choice.to] : [choice.to, choice.from];
    const begin = days.findIndex((d) => d >= first);
    from = begin < 0 ? last : begin;
    to = Math.max(from + 1, days.filter((d) => d <= final).length);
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
  /** It has an outage in the period itself. */
  hasOutage: boolean;
  /** Measured at all, in this period or the one before. */
  measured: boolean;
  /** Blocked time plus time without data in the period before. */
  beforeGoneMs: number;
}

/**
 * Whether both periods saw about the same monitors, and the first one was really
 * measured. A monitor we measured in neither, such as a paused one, adds nothing
 * to either side and has no say.
 */
export function isComparable(before: Period, all: readonly ComparableMonitor[]): boolean {
  const monitors = all.filter((m) => m.measured);
  const existed = monitors.filter((m) => m.bornMs <= before.fromMs).length;
  if (!monitors.length || existed * 10 < monitors.length * 9) return false;
  if (monitors.some((m) => m.hasOutage && m.bornMs > before.fromMs)) return false;
  const lived = monitors.reduce((sum, m) => sum + Math.max(0, before.toMs - Math.max(before.fromMs, m.bornMs)), 0);
  const gone = monitors.reduce((sum, m) => sum + m.beforeGoneMs, 0);
  return gone * 10 <= lived;
}
