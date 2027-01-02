// What the Reports page shows, as it stands in the address: ?check= or ?folder=
// (?check=all for every monitor), and ?hours=, ?days= or ?from=&to=. What the
// address leaves out comes from the last choice. Pure: today is passed in.

import type { PeriodChoice, Scope } from "./reports/model-types";

/** The hours end now and need one monitor. The days are the reader's own. */
export type ReportPeriod = PeriodChoice | { hours: 1 | 24 };

export interface ReportChoice {
  scope: Scope;
  period: ReportPeriod;
}

/** Longest range of own dates, both ends included. */
export const MAX_REPORT_DAYS = 90;
const PRESET_DAYS = [7, 30, 60, 90] as const;
const ALL = "all";
const KEYS = ["check", "folder", "hours", "days", "from", "to"];

/** "2026-12-31" and 1 give "2027-01-01". */
export function addDays(day: string, n: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

/** Days from `from` to `to`, both included. */
export function countDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

function isDay(text: string | null): text is string {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text;
}

function readPeriod(params: URLSearchParams, today: string): ReportPeriod | null {
  const from = params.get("from");
  const wantedTo = params.get("to");
  if (isDay(from) && isDay(wantedTo)) {
    const to = wantedTo > today ? today : wantedTo;
    if (from <= to && countDays(from, to) <= MAX_REPORT_DAYS) return { from, to };
  }
  const hours = params.get("hours");
  if (hours === "1" || hours === "24") return { hours: hours === "1" ? 1 : 24 };
  const days = PRESET_DAYS.find((n) => String(n) === params.get("days"));
  return days ? { days } : null;
}

/** True when the address says everything itself. */
export const isFullAddress = (params: URLSearchParams, today: string): boolean => hasScope(params) && readPeriod(params, today) !== null;
export const hasScope = (params: URLSearchParams): boolean => !!params.get("check") || !!params.get("folder");

/** The address wins over the last choice, and without either it is all monitors and 30 days. */
export function readReportChoice(params: URLSearchParams, today: string, last: { scope: Scope | null; period: ReportPeriod | null }): ReportChoice {
  const check = params.get("check");
  const folder = params.get("folder");
  const scope: Scope = check === ALL ? { kind: "all" } : check ? { kind: "check", id: check }
    : folder ? { kind: "folder", path: folder } : last.scope ?? { kind: "all" };
  return { scope, period: readPeriod(params, today) ?? last.period ?? { days: 30 } };
}

/** The address for a choice, in full, so Back returns to exactly that. Keys that are not ours stay. */
export function writeReportChoice(current: URLSearchParams, { scope, period }: ReportChoice): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of KEYS) next.delete(key);
  if (scope.kind === "folder") next.set("folder", scope.path);
  else next.set("check", scope.kind === "check" ? scope.id : ALL);
  for (const [key, value] of Object.entries(period)) next.set(key, String(value));
  return next;
}
