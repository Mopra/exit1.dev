// The state of each local day.

import type { AccountReport } from "../../api/account-report";
import type { DayCell } from "./model-types";
import { overlap } from "./spans.ts";

/**
 * One cell per loaded day. Only the part of a day that has passed, and in which
 * the monitor existed, decides. Any down time wins, then blocked and no data
 * from half of that part, then maintenance.
 */
export function dayCells(report: AccountReport, checkId: string, bornMs: number): DayCell[] {
  const { days, dayStartsMs, dataThroughMs, historyStartMs } = report;
  const data = report.checks[checkId];
  const spans = data?.spans ?? [];
  let next = 0; // the first span that does not end before the day
  return days.map((day, index): DayCell => {
    const end = dayStartsMs[index + 1];
    const partial = end > dataThroughMs;
    const from = Math.max(dayStartsMs[index], bornMs);
    const to = Math.min(end, dataThroughMs);
    const length = to - from;
    if (length <= 0) return { index, day, state: "o", downMs: 0, fresh: bornMs >= to, partial };
    const time = { d: 0, m: 0, b: 0, n: data ? 0 : length };
    while (next < spans.length && spans[next][2] + historyStartMs <= from) next++;
    for (let i = next; i < spans.length && spans[i][1] + historyStartMs < to; i++) {
      time[spans[i][0]] += overlap(spans[i][1] + historyStartMs, spans[i][2] + historyStartMs, from, to);
    }
    const state = time.d > 0 ? "x" : time.b * 2 >= length ? "b" : time.n * 2 >= length ? "o" : time.m > 0 ? "m" : "c";
    return { index, day, state, downMs: time.d, fresh: false, partial };
  });
}

export const isMeasured = (cell: DayCell): boolean => cell.state !== "b" && cell.state !== "o";
