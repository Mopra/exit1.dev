// What the Reports page asks the server for, and what it does with the answers.
// Pure: no Firebase, no React, no clock.

import type { AccountReport, AccountReportRequest } from "../api/account-report";
import type { PeriodChoice } from "./reports/model-types";
import { addDays, countDays } from "./report-url.ts";

export type ReportNeed = Pick<AccountReportRequest, "history" | "endDay">;

/** Local days in an answer, today included. Mirrors HISTORY_DAYS in functions/src/account-report-policy.ts. */
const SHORT_DAYS = 62;
const LONG_DAYS = 181;

/**
 * The period cut to what the plan keeps. `limited` says the reader asked for more.
 * `planDays` is null while it is unknown, and then nothing is cut.
 */
export function fitToPlan(period: PeriodChoice, planDays: number | null, today: string): { period: PeriodChoice; limited: boolean } {
  if (planDays === null) return { period, limited: false };
  if ("days" in period) return period.days > planDays ? { period: { days: 30 }, limited: true } : { period, limited: false };
  const firstKept = addDays(today, 1 - planDays);
  if (period.to < firstKept) return { period: { days: 30 }, limited: true };
  return period.from < firstKept ? { period: { from: firstKept, to: period.to }, limited: true } : { period, limited: false };
}

/** The least history that shows the period and the one before it. */
export function historyFor(period: PeriodChoice, today: string): ReportNeed {
  if ("days" in period) return { history: period.days > 31 ? "long" : "short" };
  const length = countDays(period.from, period.to);
  const history = length > 31 ? "long" : "short";
  const reach = countDays(period.from, today) + length;
  if (reach <= SHORT_DAYS) return { history };
  if (reach <= LONG_DAYS) return { history: "long" };
  return { history, endDay: period.to };
}

/** One monitor gets its whole run without an outage, when the plan keeps that much. */
export function wantedHistory(period: PeriodChoice, today: string, solo: boolean, planDays: number | null): ReportNeed {
  const need = historyFor(period, today);
  return solo && !need.endDay && planDays !== null && planDays > SHORT_DAYS ? { history: "long" } : need;
}

export function satisfies(have: ReportNeed, need: ReportNeed): boolean {
  return (have.endDay ?? null) === (need.endDay ?? null) && (have.history === "long" || need.history === "short");
}

/** The longest wait the page sits out. The server's window is a minute. */
const MAX_WAIT_SECONDS = 60;

/** Seconds before asking once more, or null to show the error. One over, so the window has passed. */
export function retryWaitSeconds(retryAfterSeconds: number | undefined, retried: boolean): number | null {
  if (retried || !retryAfterSeconds || retryAfterSeconds < 0 || retryAfterSeconds > MAX_WAIT_SECONDS) return null;
  return retryAfterSeconds + 1;
}

export interface LoadedReport {
  need: ReportNeed;
  report: AccountReport;
  /** When the answer came. The page is a picture of that moment. */
  atMs: number;
}

export interface ReportState {
  /** One answer that ends today, and one that ends on an earlier day. */
  loaded: LoadedReport[];
  /** The newest call still on its way. */
  pending: number | null;
  /** The server said to wait this long, and the page asks again by itself. */
  waitSeconds: number | null;
  error: string | null;
}

export type ReportEvent =
  | { type: "ask"; id: number }
  | { type: "wait"; id: number; seconds: number }
  | { type: "answer"; id: number; loaded: LoadedReport }
  | { type: "fail"; id: number; error: string }
  | { type: "settle" };

export const NO_REPORT: ReportState = { loaded: [], pending: null, waitSeconds: null, error: null };

/**
 * An answer to anything but the newest call is ignored. "settle": what is loaded
 * is enough, so a call still on its way no longer matters.
 */
export function reportReducer(state: ReportState, event: ReportEvent): ReportState {
  if (event.type === "ask") return { ...state, pending: event.id, waitSeconds: null, error: null };
  if (event.type === "settle") return { ...state, pending: null, waitSeconds: null, error: null };
  if (event.id !== state.pending) return state;
  if (event.type === "wait") return { ...state, waitSeconds: event.seconds };
  if (event.type === "fail") return { ...state, pending: null, waitSeconds: null, error: event.error };
  const past = event.loaded.need.endDay !== undefined;
  const others = state.loaded.filter((l) => (l.need.endDay !== undefined) !== past);
  return { loaded: [...others, event.loaded], pending: null, waitSeconds: null, error: null };
}

export function findLoaded(state: ReportState, need: ReportNeed): LoadedReport | null {
  return state.loaded.find((l) => satisfies(l.need, need)) ?? null;
}
