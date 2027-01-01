// Reading one monitor's spans. A span is [state, start, end) in ms after the start of the history.

import type { AccountReport, SpanState } from "../../api/account-report";
import type { Website } from "../../types";
import type { Outage } from "./model-types";

export const MINUTE = 60_000;
export const DAY = 86_400_000;

export const overlap = (a: number, b: number, c: number, d: number): number => Math.max(0, Math.min(b, d) - Math.max(a, c));

export const lengthOf = (o: { startMs: number; endMs: number }): number => o.endMs - o.startMs;

export const totalMs = (list: readonly { startMs: number; endMs: number }[]): number => list.reduce((sum, o) => sum + lengthOf(o), 0);

export const startedIn = (o: { startMs: number }, p: { fromMs: number; toMs: number }): boolean => o.startMs >= p.fromMs && o.startMs < p.toMs;

/**
 * True for a span that ends where a past range was cut off, so its real end is
 * later or unknown: its length is a lower limit. The server cuts every span at
 * the end of the last day it returns. A range that runs up to now is never cut,
 * there the outage is `ongoing`.
 */
export function isCutShort(report: AccountReport, endMs: number): boolean {
  return endMs === report.dayStartsMs[report.dayStartsMs.length - 1] && endMs < report.dataThroughMs;
}

/** The name to show. A monitor without one goes by its address. */
export const nameOf = (check: Website): string => check.name?.trim() || check.url;

/**
 * When the monitor began. Something measured before `createdAt` is proof of an
 * earlier start, so down time is never lost to a wrong date.
 */
export function bornMs(report: AccountReport, check: Website): number {
  const first = report.checks[check.id]?.spans.find((s) => s[0] !== "n");
  return Math.min(check.createdAt ?? 0, first ? report.historyStartMs + first[1] : Infinity);
}

/** Time in the given states between two moments. A monitor the report does not know has no data at all. */
export function timeIn(report: AccountReport, checkId: string, states: readonly SpanState[], fromMs: number, toMs: number): number {
  if (toMs <= fromMs) return 0;
  const data = report.checks[checkId];
  if (!data) return states.includes("n") ? toMs - fromMs : 0;
  let sum = 0;
  for (const [state, a, b] of data.spans) {
    if (states.includes(state)) sum += overlap(a + report.historyStartMs, b + report.historyStartMs, fromMs, toMs);
  }
  return sum;
}

/**
 * Time up divided by time measured, 0 to 1: the definition of check_sla_daily
 * and the client reports (aggregateCheck in functions/src/sla-math.ts).
 * Maintenance, blocked time and missing data are in neither. Only time between
 * the two moments counts, so an outage that runs over the edge counts in part.
 */
export function uptimeIn(report: AccountReport, checkId: string, fromMs: number, toMs: number): number | null {
  const downMs = timeIn(report, checkId, ["d"], fromMs, toMs);
  const measuredMs = Math.max(0, toMs - fromMs) - timeIn(report, checkId, ["m", "b", "n"], fromMs, toMs);
  return measuredMs > 0 ? (measuredMs - downMs) / measuredMs : null;
}

/**
 * Every loaded outage that we saw begin, oldest first. One that is already
 * running when the history begins was cut there, so its start and length are
 * unknown: it colours the days, but is never counted.
 */
export function outagesOf(report: AccountReport, checkId: string): Outage[] {
  const data = report.checks[checkId];
  if (!data) return [];
  const out: Outage[] = [];
  for (const [state, from, to] of data.spans) {
    if (state !== "d" || from <= 0) continue;
    const startMs = report.historyStartMs + from;
    const endMs = report.historyStartMs + to;
    const facts = data.outages?.find((f) => f.start === from);
    out.push({ id: `${checkId}:${startMs}`, checkId, startMs, endMs, ongoing: endMs === report.dataThroughMs, ...(facts ? { facts } : {}) });
  }
  return out;
}

/** When the outage that was already running at `fromMs` ended. Null when there was none. */
export function ranInUntil(report: AccountReport, checkId: string, fromMs: number): number | null {
  const at = fromMs - report.historyStartMs;
  const span = report.checks[checkId]?.spans.find(([state, from, to]) => state === "d" && to > at && (from < at || (from === 0 && at === 0)));
  return span ? report.historyStartMs + span[2] : null;
}
