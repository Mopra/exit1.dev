// What the Reports page shows, as it stands in the address: ?check= or ?folder=,
// and ?days= or ?from=&to=. Pure: today is passed in.

import type { PeriodChoice, Scope } from "./reports/model-types";

export interface ReportChoice {
  scope: Scope;
  period: PeriodChoice;
}

/** Longest range of own dates, both ends included. */
export const MAX_REPORT_DAYS = 90;
const DEFAULT_DAYS = 30;
const KEYS = ["check", "folder", "days", "from", "to"];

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

function readPeriod(params: URLSearchParams, today: string): PeriodChoice {
  const from = params.get("from");
  const wantedTo = params.get("to");
  if (isDay(from) && isDay(wantedTo)) {
    const to = wantedTo > today ? today : wantedTo;
    if (from <= to && countDays(from, to) <= MAX_REPORT_DAYS) return { from, to };
  }
  const days = Number(params.get("days"));
  return { days: days === 7 || days === 90 ? days : DEFAULT_DAYS };
}

/** Anything unknown or impossible falls back to all monitors and 30 days. */
export function readReportChoice(params: URLSearchParams, today: string): ReportChoice {
  const check = params.get("check");
  const folder = params.get("folder");
  const scope: Scope = check ? { kind: "check", id: check } : folder ? { kind: "folder", path: folder } : { kind: "all" };
  return { scope, period: readPeriod(params, today) };
}

/** The address for a choice. Keys that are not ours stay, and the defaults are left out. */
export function writeReportChoice(current: URLSearchParams, { scope, period }: ReportChoice): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of KEYS) next.delete(key);
  if (scope.kind === "check") next.set("check", scope.id);
  if (scope.kind === "folder") next.set("folder", scope.path);
  if ("from" in period) {
    next.set("from", period.from);
    next.set("to", period.to);
  } else if (period.days !== DEFAULT_DAYS) {
    next.set("days", String(period.days));
  }
  return next;
}
