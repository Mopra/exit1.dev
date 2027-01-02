// The Reports page's answer as plain text: the dates and "Copy summary". Pure.

import type { AccountReport } from "../api/account-report";
import type { MonitorRow, PeriodChoice, ReportModel, VerdictPart } from "./reports/model-types";
import { formatDateTime, formatDay, formatNumber, formatTime, dayKeyAt, joinNames } from "./reports/format.ts";
import { dataStartsText } from "./report-notes.ts";
import { addDays } from "./report-url.ts";
import { nameOf } from "./reports/spans.ts";
import { uptimeText } from "./reports-ribbon.ts";

/** "2 Dec to 31 Dec 2026". The first year only when it is another one. */
export function formatDayRange(from: string, to: string): string {
  const year = (day: string) => day.slice(0, 4);
  if (from === to) return `${formatDay(to)} ${year(to)}`;
  const first = year(from) === year(to) ? formatDay(from) : `${formatDay(from)} ${year(from)}`;
  return `${first} to ${formatDay(to)} ${year(to)}`;
}

/** The days asked for, also when the monitors are younger. `dataStartsText` says that part. */
export function periodDates({ period }: ReportModel, report: AccountReport, asked: PeriodChoice): string {
  if ("from" in asked) return formatDayRange(asked.from, asked.to);
  if (!period.n) return ""; // nothing is counted yet
  const last = report.days[period.to - 1];
  return formatDayRange(addDays(last, 1 - asked.days), last);
}

const plain = (parts: readonly VerdictPart[]): string => parts.map((p) => p.text).join("").trim();

/** Up to this many monitors are named one by one. */
const NAMED = 20;

/** Uptime per monitor, never one number for all. A long list names the ones with down time, lowest first, and counts the rest. */
export function uptimeLines({ rows, noun, period, solo }: ReportModel): string[] {
  const known = rows.filter((r) => r.uptime !== null);
  if (!known.length) return [];
  const say = (r: MonitorRow): string => `${uptimeText(r)}${r.status === "unmeasured" ? `, ${r.measuredDays} of ${period.n} days measured` : ""}`;
  if (solo) return [`Uptime: ${say(known[0])}`];
  const long = known.length > NAMED;
  const below = known.filter((r) => r.uptime! < 1).sort((a, b) => a.uptime! - b.uptime!);
  const named = long ? below.slice(0, NAMED) : known;
  const more = long ? below.length - named.length : 0;
  const partly = long ? known.filter((r) => r.uptime === 1 && r.status === "unmeasured").length : 0;
  const whole = long ? known.length - below.length - partly : 0;
  const without = rows.filter((r) => r.uptime === null).map((r) => nameOf(r.check));
  return [
    `Uptime per ${noun}:`,
    ...named.map((r) => `* ${nameOf(r.check)}: ${say(r)}`),
    more ? `* ${formatNumber(more)} more below 100%` : "",
    whole ? `* ${formatNumber(whole)} ${whole === 1 ? `${noun} has` : `${noun}s have`} 100%` : "",
    partly ? `* ${formatNumber(partly)} only partly measured, with no outage seen` : "",
    without.length ? `* No uptime for ${joinNames(without, 3)}` : "",
  ].filter(Boolean);
}

export function reportSummary(model: ReportModel, report: AccountReport, asked: PeriodChoice): string {
  const starts = dataStartsText(model, report, asked);
  return [
    plain(model.headline),
    plain(model.sub),
    ...model.worthKnowing.map((w) => `* ${w.text}`),
    ...uptimeLines(model),
    [periodDates(model, report, asked), starts].filter(Boolean).join(". "),
  ].filter(Boolean).join("\n");
}

/** "14:10 today", or "30 Dec, 20:10" when the numbers end on an earlier day. */
export function countedUpTo(ms: number, nowMs: number, timeZone: string): string {
  return dayKeyAt(ms, timeZone) === dayKeyAt(nowMs, timeZone) ? `${formatTime(ms, timeZone)} today` : formatDateTime(ms, timeZone);
}
