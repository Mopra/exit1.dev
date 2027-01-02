// Reading one monitor's spans. A span is [state, start, end) in ms after the start of the history.

import type { AccountReport, ReportSpan, SpanState } from "../../api/account-report";
import type { Website } from "../../types";
import type { Outage } from "./model-types";

export const MINUTE = 60_000;
export const DAY = 86_400_000;

export const overlap = (a: number, b: number, c: number, d: number): number => Math.max(0, Math.min(b, d) - Math.max(a, c));

export const lengthOf = (o: { startMs: number; endMs: number }): number => o.endMs - o.startMs;

export const totalMs = (list: readonly { startMs: number; endMs: number }[]): number => list.reduce((sum, o) => sum + lengthOf(o), 0);

/** Down at some moment of the period. The one rule for which outages count in it, also in the client reports: where it began does not matter. */
export const runsIn = (o: { startMs: number; endMs: number }, p: { fromMs: number; toMs: number }): boolean => o.startMs < p.toMs && o.endMs > p.fromMs;

export const startedIn = (o: { startMs: number }, p: { fromMs: number; toMs: number }): boolean => o.startMs >= p.fromMs && o.startMs < p.toMs;

/**
 * True for a span that ends where a past range was cut off, so its real end is
 * later or unknown. The server cuts every span at the end of the last day it
 * returns. A range that runs up to now is never cut, there the outage is `ongoing`.
 */
export function isCutShort(report: AccountReport, endMs: number): boolean {
  return endMs === report.dayStartsMs[report.dayStartsMs.length - 1] && endMs < report.dataThroughMs;
}

export type OutageStart = "seen" | "maintenance" | "unknown";
/** "ongoing": still down at the last count, which says nothing about now. */
export type OutageEnd = "up" | "ongoing" | "cut" | "maintenance" | "blocked" | "unmeasured";

/** What a down span touches. Next to time we did not measure, its real start or end is unknown. */
function touching(report: AccountReport, checkId: string, [, from, to]: ReportSpan, before?: ReportSpan, after?: ReportSpan): { start: OutageStart; end: OutageEnd } {
  const b = before && before[2] === from ? before[0] : null;
  const a = after && after[1] === to ? after[0] : null;
  const endMs = report.historyStartMs + to;
  return {
    start: from <= (report.checks[checkId]?.truncatedBefore ?? 0) || b === "n" || b === "b" ? "unknown" : b === "m" ? "maintenance" : "seen",
    end: endMs >= report.dataThroughMs ? "ongoing" : isCutShort(report, endMs) ? "cut" : a === "m" ? "maintenance" : a === "b" ? "blocked" : a === "n" ? "unmeasured" : "up",
  };
}

const endUnknown = (end: OutageEnd): boolean => end !== "up" && end !== "maintenance";

/** How an outage began and ended, as far as we saw. */
export function edgesOf(report: AccountReport, { checkId, startMs, endMs }: Pick<Outage, "checkId" | "startMs" | "endMs">): { start: OutageStart; end: OutageEnd } {
  const from = startMs - report.historyStartMs;
  const to = endMs - report.historyStartMs;
  const spans = report.checks[checkId]?.spans ?? [];
  return touching(report, checkId, ["d", from, to], spans.find((s) => s[2] === from), spans.find((s) => s[1] === to));
}

/**
 * The one test for "at least": we did not see it begin, or did not see it end.
 * The headline, the rows and the replay all ask this.
 */
export function isLowerLimit(report: AccountReport, outage: Pick<Outage, "checkId" | "startMs" | "endMs">): boolean {
  const { start, end } = edgesOf(report, outage);
  return start === "unknown" || endUnknown(end);
}

export interface DownTime {
  ms: number;
  /** Part of an outage in it was not seen, so the real time may be longer. */
  atLeast: boolean;
  /** An outage from before these days ran in. Null inside: we did not see it begin, or did not see it end in these days. */
  carried: { sinceMs: number | null; untilMs: number | null } | null;
}

/**
 * Down time inside a period. Everything the page adds up comes from here, so the
 * days, the rows, the total and the uptime always agree. `openEnd`: an outage
 * that runs out of the period may last longer than what we count of it. The
 * period before has no open end: what lies after it is counted after it.
 */
export function downIn(report: AccountReport, checkId: string, p: { fromMs: number; toMs: number }, openEnd: boolean, skip?: (startMs: number) => boolean): DownTime {
  const out: DownTime = { ms: 0, atLeast: false, carried: null };
  const spans = report.checks[checkId]?.spans ?? [];
  spans.forEach((span, i) => {
    if (span[0] !== "d" || skip?.(span[1] + report.historyStartMs)) return;
    const part = partIn(report, checkId, span, spans[i - 1], spans[i + 1], p, openEnd);
    if (!part.ms) return;
    out.ms += part.ms;
    out.atLeast ||= part.atLeast;
    out.carried ??= part.carried;
  });
  return out;
}

function partIn(report: AccountReport, checkId: string, span: ReportSpan, before: ReportSpan | undefined, after: ReportSpan | undefined, p: { fromMs: number; toMs: number }, openEnd: boolean): DownTime {
  const startMs = span[1] + report.historyStartMs;
  const endMs = span[2] + report.historyStartMs;
  const { start, end } = touching(report, checkId, span, before, after);
  const early = startMs < p.fromMs || span[1] === 0;
  return {
    ms: overlap(startMs, endMs, p.fromMs, p.toMs),
    atLeast: (!early && start === "unknown") || (endMs >= p.toMs ? openEnd : endUnknown(end)),
    carried: early ? { sinceMs: start === "unknown" ? null : startMs, untilMs: endUnknown(end) || endMs >= p.toMs ? null : endMs } : null,
  };
}

/** What one outage adds to a period. */
export function insideOf(report: AccountReport, { checkId, startMs }: Pick<Outage, "checkId" | "startMs">, p: { fromMs: number; toMs: number }): DownTime {
  const spans = report.checks[checkId]?.spans ?? [];
  const i = spans.findIndex((s) => s[0] === "d" && s[1] + report.historyStartMs === startMs);
  return i < 0 ? { ms: 0, atLeast: false, carried: null } : partIn(report, checkId, spans[i], spans[i - 1], spans[i + 1], p, true);
}

/** The start of a heartbeat's url. What follows is its secret ping token. */
const TOKEN_ADDRESS = /^heartbeat:\/\//i;

/**
 * The name to show. A monitor without one goes by its address, except a
 * heartbeat: its address is a secret, and it can have been saved as its name.
 */
export function nameOf(check: Website): string {
  const name = check.name?.trim();
  if (check.type !== "heartbeat") return name || check.url;
  const token = check.heartbeatToken || (TOKEN_ADDRESS.test(check.url) ? check.url.replace(TOKEN_ADDRESS, "") : "");
  return !name || TOKEN_ADDRESS.test(name) || name === check.url || (!!token && name.includes(token)) ? "Heartbeat" : name;
}

/** The address to show under a name. Null for a heartbeat: its address is a secret. */
export const addressOf = (check: Website): string | null =>
  check.type === "heartbeat" ? null : check.url.replace(/^https?:\/\//, "").replace(/\/$/, "");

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

/** Every loaded outage, oldest first. One that was already running when the history begins starts there, and its real start is unknown. */
export function outagesOf(report: AccountReport, checkId: string): Outage[] {
  const data = report.checks[checkId];
  if (!data) return [];
  const out: Outage[] = [];
  for (const [state, from, to] of data.spans) {
    if (state !== "d") continue;
    const startMs = report.historyStartMs + from;
    const endMs = report.historyStartMs + to;
    const facts = data.outages?.find((f) => f.start === from);
    out.push({ id: `${checkId}:${startMs}`, checkId, startMs, endMs, ongoing: endMs === report.dataThroughMs, ...(facts ? { facts } : {}) });
  }
  return out;
}
