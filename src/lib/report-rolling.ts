// One monitor from the older callable getCheckReportMetrics: what to ask for,
// and the last hour or 24 hours in words. Pure. The counting is the server's
// (functions/src/report-policy.ts).

import type { CheckReport } from "../api/types";
import { formatCount, formatDate, formatDateTime, formatDuration, formatTime } from "./reports/format.ts";
import { formatUptimePercent } from "./uptime-format.ts";
import { addDays } from "./report-url.ts";

export type MetricsPeriod = { hours: 1 | 24 } | { from: string; to: string };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CACHE_SLOT_MS = 5 * MINUTE;
/** From this age on an answer no longer says what is going on now. */
const NOW_MS = 5 * MINUTE;

/** Hours end now. Days are the reader's own and count whole, also when the clocks change. */
export function metricsRange(period: MetricsPeriod, nowMs: number): { start: number; end: number } {
  if ("hours" in period) return { start: nowMs - period.hours * HOUR, end: nowMs };
  return { start: localMidnight(period.from), end: localMidnight(addDays(period.to, 1)) };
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

/** The answer for the last hour or 24 hours. Time we could not measure is always said. `switchedOff`: it is off now. */
export function rollingWords(name: string, hours: 1 | 24, report: CheckReport, nowMs: number, switchedOff = false): RollingWords {
  const { totals, outages, startMs, endMs, dataStartMs, timeZone } = report;
  const last = hours === 1 ? "the last hour" : "the last 24 hours";
  // Added within these hours. What came before that is not missing, it never was.
  const addedMs = report.limitedBy === "created" ? dataStartMs : null;
  const during = addedMs === null ? `in ${last}` : `since we started watching it ${atMoment(addedMs, endMs, timeZone)}`;
  const measured = totals.upMs + totals.downMs;
  const away = totals.noDataMs + totals.blockedMs - (addedMs === null ? 0 : addedMs - startMs);
  if (measured <= 0) {
    if (switchedOff && totals.noDataMs >= Math.max(totals.blockedMs, totals.maintenanceMs)) {
      return { headline: `${name} is switched off, so we did not check it in ${last}.`, sub: "" };
    }
    const why = totals.maintenanceMs > away ? "It was in maintenance." : totals.blockedMs > totals.noDataMs ? "Our checks were blocked." : "No checks came in.";
    return { headline: `We cannot say if ${name} was up in ${last}.`, sub: why };
  }
  const partly = [
    away >= MINUTE && `We could measure ${formatDuration(measured)} of ${addedMs === null ? last : "that time"}.`,
    switchedOff && "It is switched off now.",
  ].filter(Boolean).join(" ");
  if (!outages.length) {
    const whole = away < MINUTE && totals.maintenanceMs < MINUTE;
    const up = !whole ? `was up whenever we measured it ${during}` : addedMs === null ? `was up for all of ${last}` : `has been up ${during}`;
    return { headline: `${name} ${up}.`, sub: partly };
  }
  const earlier = addedMs === null && outages[0].startMs <= startMs;
  const count = outages.length === 1
    ? `in 1 outage${earlier ? ", which began earlier" : ""}`
    : `in ${formatCount(outages.length, "outage")}${earlier ? ", the first of which began earlier" : ""}`;
  const down = `down for about ${formatDuration(totals.downMs)} ${during}, ${count}`;
  if (!outages[outages.length - 1].ongoing) return { headline: `${name} was ${down}.`, sub: partly };
  const state = switchedOff || nowMs - endMs > NOW_MS ? `was down ${atMoment(endMs, nowMs, timeZone)}` : "is down right now";
  return { headline: `${name} ${state}.`, sub: [`It was ${down}.`, partly].filter(Boolean).join(" ") };
}

/** "at 14:10", with the date when that is another day than `nearMs`. */
function atMoment(ms: number, nearMs: number, timeZone: string): string {
  const day = formatDate(ms, timeZone);
  return `${day === formatDate(nearMs, timeZone) ? "" : `on ${day} `}at ${formatTime(ms, timeZone)}`;
}

/** "1 Jan, 14:10 to 2 Jan, 14:10" */
export const rollingDates = ({ startMs, endMs, timeZone }: CheckReport): string =>
  `${formatDateTime(startMs, timeZone)} to ${formatDate(startMs, timeZone) === formatDate(endMs, timeZone) ? formatDateTime(endMs, timeZone).split(", ")[1] : formatDateTime(endMs, timeZone)}`;

/** "Copy summary" for the last hour or 24 hours. */
export function rollingSummary(words: RollingWords, report: CheckReport): string {
  const uptime = formatUptimePercent(report.uptimePercentage);
  return [words.headline, words.sub, uptime && `Uptime: ${uptime}`, rollingDates(report)].filter(Boolean).join("\n");
}
