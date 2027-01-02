// One monitor from the older callable getCheckReportMetrics: what to ask for,
// and the last hour or 24 hours in words. Pure. The counting is the server's
// (functions/src/report-policy.ts).

import type { CheckReport } from "../api/types";
import { formatCount, formatDate, formatDateTime, formatDuration } from "./reports/format.ts";
import { formatUptimePercent } from "./uptime-format.ts";
import { addDays, type ReportPeriod } from "./report-url.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CACHE_SLOT_MS = 5 * MINUTE;

/** Hours end now. Days are the reader's own and count whole, also when the clocks change. */
export function metricsRange(period: ReportPeriod, today: string, nowMs: number): { start: number; end: number } {
  if ("hours" in period) return { start: nowMs - period.hours * HOUR, end: nowMs };
  const [from, to] = "from" in period ? [period.from, period.to] : [addDays(today, 1 - period.days), today];
  return { start: localMidnight(from), end: localMidnight(addDays(to, 1)) };
}

const localMidnight = (day: string): number => new Date(`${day}T00:00:00`).getTime();

/**
 * Cache key of a range. A range that ends now moves on every five minutes, not
 * every millisecond. The request itself still asks for the exact range.
 */
export const reportCacheKey = (start: number, end: number, timeZone: string): string =>
  [Math.floor(start / CACHE_SLOT_MS), Math.floor(end / CACHE_SLOT_MS), timeZone].join("_");

export interface RollingWords {
  headline: string;
  sub: string;
}

/** The answer for the last hour or 24 hours. Time we could not measure is always said. */
export function rollingWords(name: string, hours: 1 | 24, report: CheckReport): RollingWords {
  const last = hours === 1 ? "hour" : "24 hours";
  const { totals, outages, startMs } = report;
  const measured = totals.upMs + totals.downMs;
  const away = totals.noDataMs + totals.blockedMs;
  if (measured <= 0) {
    const why = totals.maintenanceMs > away ? "It was in maintenance." : totals.blockedMs > totals.noDataMs ? "Our checks were blocked." : "No checks came in.";
    return { headline: `We cannot say if ${name} was up in the last ${last}.`, sub: why };
  }
  const partly = away >= MINUTE ? `We could measure ${formatDuration(measured)} of the last ${last}.` : "";
  if (!outages.length) {
    const whole = away < MINUTE && totals.maintenanceMs < MINUTE;
    return { headline: whole ? `${name} was up for all of the last ${last}.` : `${name} was up whenever we measured it in the last ${last}.`, sub: partly };
  }
  const earlier = outages[0].startMs <= startMs;
  const count = outages.length === 1
    ? (earlier ? "in 1 outage, which began earlier" : "in 1 outage")
    : `in ${formatCount(outages.length, "outage")}${earlier ? ", the first of which began earlier" : ""}`;
  const down = `down for about ${formatDuration(totals.downMs)} in the last ${last}, ${count}`;
  return outages[outages.length - 1].ongoing
    ? { headline: `${name} is down right now.`, sub: [`It was ${down}.`, partly].filter(Boolean).join(" ") }
    : { headline: `${name} was ${down}.`, sub: partly };
}

/** "1 Jan, 14:10 to 2 Jan, 14:10" */
export const rollingDates = ({ startMs, endMs, timeZone }: CheckReport): string =>
  `${formatDateTime(startMs, timeZone)} to ${formatDate(startMs, timeZone) === formatDate(endMs, timeZone) ? formatDateTime(endMs, timeZone).split(", ")[1] : formatDateTime(endMs, timeZone)}`;

/** "Copy summary" for the last hour or 24 hours. */
export function rollingSummary(words: RollingWords, report: CheckReport): string {
  const uptime = formatUptimePercent(report.uptimePercentage);
  return [words.headline, words.sub, uptime && `Uptime: ${uptime}`, rollingDates(report)].filter(Boolean).join("\n");
}
