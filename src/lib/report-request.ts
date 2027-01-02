// What the Reports page asks the server for, and what it does with the answers.
// Pure: no Firebase, no React, no clock.

import type { AccountReport, AccountReportRequest } from "../api/account-report";
import type { PeriodChoice } from "./reports/model-types";
import { getErrorMessage, serverReason, type CallableError } from "./callable-error.ts";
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

/**
 * One monitor gets its whole run without an outage, when the plan keeps that much.
 * `solo` and `planDays` are null while unknown. The answer is null when it depends on
 * them: wait, because a short call now could mean a long one right after it.
 */
export function wantedHistory(period: PeriodChoice, today: string, solo: boolean | null, planDays: number | null): ReportNeed | null {
  const need = historyFor(period, today);
  if (need.endDay || need.history === "long" || solo === false || (planDays !== null && planDays <= SHORT_DAYS)) return need;
  return solo === null || planDays === null ? null : { history: "long" };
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
  /** When the answer came. */
  atMs: number;
  /** Too old: still shown, until a new answer takes its place. */
  stale?: boolean;
}

/** An open tab shows its answer this long before it asks again. */
const FRESH_MS = 30 * 60_000;

/**
 * Whether an open tab asks again. A failed try also waits its half hour. Days
 * that ended before the newest numbers do not change, so they stay as they are.
 */
export function shouldUpdate({ loaded, visible, updating, lastTryMs, nowMs }: {
  loaded: Pick<LoadedReport, "need" | "atMs"> | null; visible: boolean; updating: boolean; lastTryMs: number; nowMs: number;
}): boolean {
  if (!loaded || loaded.need.endDay || !visible || updating) return false;
  return nowMs - Math.max(loaded.atMs, lastTryMs) > FRESH_MS;
}

export interface ReportFailure {
  /** The server's own reason for turning the call away, or null when it just failed. */
  reason: string | null;
}

/** A used up limit says when to come back. Asking again before that only fails again. */
export function failureOf(error: unknown): ReportFailure {
  const e = error as CallableError | null;
  const limited = e?.code === "functions/resource-exhausted" && (!!e.details?.retryAfterSeconds || serverReason(e) !== null);
  return { reason: limited ? getErrorMessage(e, "", "server") : null };
}

export interface ReportState {
  /** One answer that ends today, and one that ends on an earlier day. */
  loaded: LoadedReport[];
  /** The newest call still on its way. */
  pending: number | null;
  /** The server said to wait this long, and the page asks again by itself. */
  waitSeconds: number | null;
  error: ReportFailure | null;
}

export type ReportEvent =
  | { type: "ask"; id: number }
  | { type: "wait"; id: number; seconds: number }
  | { type: "answer"; id: number; loaded: LoadedReport }
  | { type: "fail"; id: number; error: ReportFailure }
  | { type: "settle" }
  | { type: "stale" };

export const NO_REPORT: ReportState = { loaded: [], pending: null, waitSeconds: null, error: null };

/**
 * An answer to anything but the newest call is ignored. "settle": what is loaded
 * is enough, so a call still on its way no longer matters.
 */
export function reportReducer(state: ReportState, event: ReportEvent): ReportState {
  if (event.type === "ask") return { ...state, pending: event.id, waitSeconds: null, error: null };
  if (event.type === "settle") return { ...state, pending: null, waitSeconds: null, error: null };
  if (event.type === "stale") return { ...state, loaded: state.loaded.map((l) => ({ ...l, stale: true })) };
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

/** True when what is loaded answers the question and is not too old. */
export function isCovered(state: ReportState, need: ReportNeed): boolean {
  const loaded = findLoaded(state, need);
  return loaded !== null && !loaded.stale;
}
